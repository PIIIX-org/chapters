import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { LabContext } from '../../lab/lib/context.ts'
import type { RestSession } from '../../lab/lib/rest.ts'
import { copyIntoLocalRepo, settleRepo } from '../../lab/lib/fixlab.ts'
import { lit, poll } from '../../lab/lib/portability.ts'
import { serializeNote } from '../../server/src/notes/okf.ts'
import { canonicalJson } from './obligation-accounting.ts'
import { ObligationClient } from './obligation-transport.ts'
import type { DefinitionFact, ExpectedCase, FullNoteIdentity, PublicCase, QuestionScope, ReferenceFact, SchemaPrefix } from './obligation-types.ts'

export const OBLIGATION_MANIFEST_SHA256 = '353b44b5741d6de79398e0e69adf8c22a699cc4c1625da965563180f1ecb3836'
export const OBLIGATION_MANIFEST_APPROVAL = 'https://github.com/PIIIX-org/chapters/issues/675#issuecomment-7365018866'
const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
interface Seed { key: string; path: string; frontmatter: { type: 'docs' }; body: string; canonicalUtf8: string; canonicalSha256: string; canonicalLines: number; seq: string; format: 'okf-render-v1' }
interface StaticDefinition { name: string; kind: string; path: string; startLine: number; endLine: number }
interface StaticReference { callee: string; path: string; line: number; kind: 'call' | 'test'; sourceSha256: string }
interface StaticCase extends PublicCase {
  gold: { definitions?: StaticDefinition[]; callers?: StaticReference[]; tests?: StaticReference[];
    codeCitingNotes?: Array<{ seedNote: string; canonicalLine: number; storedBodyLine: number; targetCodePath: string }>;
    targetSeed?: string; targetCanonicalSpan?: [number, number];
    inboundNotes?: Array<{ seedNote: string; targetSeed: string; storedBodyLine: number; canonicalLine: number }> }
}
export interface ObligationManifest {
  corpus: { repo: { url: string; commit: string; name: string }; notes: Seed[]; provenanceSourceHashes: Record<string, string> }
  cases: StaticCase[]
}
export interface ObligationApproval {
  manifestSha256: string
  sourceCommit: string
  collectorFingerprint: string
  appPR: number
  appMerge: string
  collectorPR: number
  collectorMerge: string
  approvalURL: string
}
export function readObligationManifest(path: string): ObligationManifest {
  const bytes = readFileSync(path)
  if (digest(bytes) !== OBLIGATION_MANIFEST_SHA256) throw new Error('Manifest bytes differ from the independently frozen V3 manifest')
  return JSON.parse(bytes.toString('utf8')) as ObligationManifest
}
export function obligationCollectorFingerprint(harness: string) {
  const require = createRequire(join(process.cwd(), 'server/package.json'))
  const yaml = JSON.parse(readFileSync(require.resolve('yaml/package.json'), 'utf8')) as { version: string }
  return digest(canonicalJson({ harness, mcpTransportSourceSha256: digest(readFileSync('lab/lib/mcp.ts')), okfRenderSourceSha256: digest(readFileSync('server/src/notes/okf.ts')), yamlVersion: yaml.version }))
}
export function assertObligationAdmission(approval: ObligationApproval, fingerprint: string, environment: NodeJS.ProcessEnv) {
  if (environment.GITHUB_ACTIONS !== 'true' || environment.RUNNER_ENVIRONMENT !== 'github-hosted' || environment.GITHUB_REPOSITORY !== 'PIIIX-org/chapters') throw new Error('Collection requires the existing official isolated github-hosted lab; never native/production')
  if (approval.manifestSha256 !== OBLIGATION_MANIFEST_SHA256 || approval.collectorFingerprint !== fingerprint) throw new Error('Approval does not bind the exact frozen manifest and collector fingerprint')
  for (const value of [approval.sourceCommit, approval.appMerge, approval.collectorMerge]) if (!/^[a-f0-9]{40}$/.test(value)) throw new Error('Approval requires exact immutable source/merge commits')
  for (const value of [approval.appPR, approval.collectorPR]) if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Approval requires the actual app and collector pull requests')
  if (approval.appPR === approval.collectorPR || !/^https:\/\/github\.com\/PIIIX-org\/chapters\/(?:issues|pull)\/\d+#(?:issuecomment|pullrequestreview)-\d+$/.test(approval.approvalURL)) throw new Error('Separate merged app/collector PRs and an explicit approval permalink are required')
  if (environment.GITHUB_SHA !== approval.sourceCommit) throw new Error('Hosted event source differs from the approved source commit')
}
async function checkedGit(ctx: LabContext, args: string[]) {
  const result = await ctx.docker.exec(['git', ...args])
  if (result.code !== 0) throw new Error(`Source ancestry check failed: git ${args.join(' ')} (${result.code})`)
  return result.stdout.trim()
}
export async function verifyObligationSource(ctx: LabContext, approval: ObligationApproval) {
  if (await checkedGit(ctx, ['rev-parse', 'HEAD']) !== approval.sourceCommit) throw new Error('Actual collector checkout differs from the approved source')
  for (const [number, merge] of [[approval.appPR, approval.appMerge], [approval.collectorPR, approval.collectorMerge]] as const) {
    const response = await fetch(`https://api.github.com/repos/PIIIX-org/chapters/pulls/${number}`, { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15_000) })
    if (!response.ok) throw new Error(`Merged-source public metadata unavailable: PR${number} HTTP${response.status}`)
    const pr = await response.json() as { merged: boolean; merge_commit_sha: string | null; base: { repo: { full_name: string } } }
    if (!pr.merged || pr.merge_commit_sha !== merge || pr.base.repo.full_name !== 'PIIIX-org/chapters') throw new Error(`PR${number} is not the approved actual merged source`)
    await checkedGit(ctx, ['merge-base', '--is-ancestor', merge, approval.sourceCommit])
  }
  const health = await fetch(`${ctx.baseUrl}/health`, { signal: AbortSignal.timeout(5_000) })
  if (!health.ok || (await health.json() as { version: string }).version !== approval.sourceCommit) throw new Error('Actual isolated app source differs from the approved collector/event source')
}

export function validateStaticSources(manifest: ObligationManifest, root: string) {
  const sources = new Map<string, string>()
  for (const [path, sha256] of Object.entries(manifest.corpus.provenanceSourceHashes)) {
    const bytes = readFileSync(join(root, path))
    if (digest(bytes) !== sha256) throw new Error(`Frozen provenance source mismatch: ${path}`)
    sources.set(path, bytes.toString('utf8'))
  }
  for (const seed of manifest.corpus.notes) {
    const canonical = serializeNote({ frontmatter: seed.frontmatter, body: seed.body })
    if (canonical !== seed.canonicalUtf8 || digest(canonical) !== seed.canonicalSha256 || canonical.split('\n').length - Number(canonical.endsWith('\n')) !== seed.canonicalLines) throw new Error(`Frozen canonical seed mismatch: ${seed.key}`)
  }
  return sources
}
/** Columns are derived from the preregistered immutable source line, never from API/index results. */
export function annotatedColumn(reference: StaticReference, sources: ReadonlyMap<string, string>) {
  const text = sources.get(reference.path)
  if (text === undefined || digest(text) !== reference.sourceSha256) throw new Error(`Missing immutable annotation source: ${reference.path}`)
  const line = text.split('\n')[reference.line - 1]
  if (line === undefined) throw new Error(`Annotation past EOF: ${reference.path}:${reference.line}`)
  const escaped = reference.callee.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matches = [...line.matchAll(new RegExp(`(?<![\\w$])${escaped}(?=\\s*\\()`, 'g'))]
  if (matches.length !== 1) throw new Error(`Annotation must identify one call token: ${reference.path}:${reference.line}`)
  return Buffer.byteLength(line.slice(0, matches[0]!.index), 'utf8') + 1
}
export function bindExpectedCases(manifest: ObligationManifest, scope: QuestionScope, sources: ReadonlyMap<string, string>, notes: ReadonlyMap<string, FullNoteIdentity>): ExpectedCase[] {
  const codeSource = (path: string) => ({ repositoryId: scope.repositoryId, path, sha256: manifest.corpus.provenanceSourceHashes[path]!, tree: scope.indexedTree })
  const note = (key: string) => { const found = notes.get(key); if (!found) throw new Error(`Missing actual seed identity: ${key}`); return found }
  return manifest.cases.map((task) => {
    const facts: ExpectedCase['facts'] = { definitions: [], references: [], citations: [], noteTargets: [] }
    facts.definitions = (task.gold.definitions ?? []).map((d) => ({ ...d, source: codeSource(d.path) }))
    for (const [role, rows] of [['callers', task.gold.callers ?? []], ['tests', task.gold.tests ?? []]] as const) {
      for (const r of rows) facts.references.push({ role, callee: r.callee, path: r.path, line: r.line, column: annotatedColumn(r, sources), source: codeSource(r.path) })
    }
    for (const citing of task.gold.codeCitingNotes ?? []) {
      const source = note(citing.seedNote)
      facts.citations.push({ sourcePath: source.path, targetKind: 'code', targetPath: citing.targetCodePath, canonicalLine: citing.canonicalLine, source })
    }
    if (task.gold.targetSeed) {
      const source = note(task.gold.targetSeed), span = task.gold.targetCanonicalSpan!
      facts.noteTargets.push({ path: source.path, startLine: span[0], endLine: span[1], source })
    }
    for (const inbound of task.gold.inboundNotes ?? []) {
      const source = note(inbound.seedNote)
      facts.citations.push({ sourcePath: source.path, targetKind: 'note', targetPath: note(inbound.targetSeed).path, canonicalLine: inbound.canonicalLine, source })
    }
    return { id: task.id, facts }
  })
}
interface NoteRow { id: string; path: string; seq: string; frontmatter: { type: 'docs' }; body: string }
export interface OwnedObligationResources { session?: RestSession; connections: string[]; localDirectory?: string }
export async function cleanupObligationConnections(owned: OwnedObligationResources) {
  if (owned.session) for (const id of owned.connections) await owned.session.must('DELETE', `/api/mcp-connections/${id}`)
}
async function noteRows(ctx: LabContext, vaultId: string) {
  return ctx.docker.psqlRows<NoteRow>(`select id::text,path,seq::text,frontmatter,body from notes where vault_id=${lit(vaultId)} and deleted_at is null order by path`)
}
export async function obligationSnapshot(ctx: LabContext, repositoryId: string, vaultId: string) {
  const [repository] = await ctx.docker.psqlRows<{ tree: string | null; commit: string | null; status: string; lastSyncError: string | null }>(`select tree_hash as tree,last_synced_commit as commit,sync_status as status,last_sync_error as "lastSyncError" from repositories where id=${lit(repositoryId)}`)
  if (!repository || repository.status === 'syncing' || repository.status === 'error' || repository.lastSyncError || !repository.tree) throw new Error('Controlled repository has no settled error-free indexed tree')
  const notes = await noteRows(ctx, vaultId)
  return { repositoryId, vaultId, repository, notes: notes.map((n) => ({ id: n.id, path: n.path, seq: n.seq, canonicalSha256: digest(serializeNote({ frontmatter: n.frontmatter, body: n.body })) })) }
}
async function settleNoteFixture(ctx: LabContext, vaultId: string, expectedCount: number) {
  const ready = await poll(async () => {
    const [row] = await ctx.docker.psqlRows<{ ready: boolean }>(`select count(*)=${expectedCount} and bool_and(
      exists(select 1 from blocks b where b.owner_type='note' and b.owner_id=n.id and b.owner_version=n.seq::text and b.embedding is not null)
      and exists(select 1 from jobs j where j.kind='embed_note' and j.payload->>'noteId'=n.id::text and j.payload->>'seq'=n.seq::text and j.done_at is not null and j.last_error is null)
      and not exists(select 1 from jobs j join notes related on related.vault_id=n.vault_id
        and ((j.kind='embed_note' and j.payload->>'noteId'=related.id::text) or (j.kind='semantic_edges' and j.payload->>'nodeType'='note' and j.payload->>'nodeId'=related.id::text))
        where j.done_at is null or j.last_error is not null)) as ready from notes n where n.vault_id=${lit(vaultId)} and n.deleted_at is null`)
    return row?.ready ? true : undefined
  }, 300_000, 1_000)
  if (!ready) throw new Error('Controlled current note blocks and vault-related jobs did not settle')
}
function sameMembers(expected: unknown[], actual: unknown[], label: string) {
  const sorted = (rows: unknown[]) => rows.map(canonicalJson).sort()
  if (canonicalJson(sorted(expected)) !== canonicalJson(sorted(actual))) throw new Error(`Frozen ${label} extraction mismatch; no gold may be dropped`)
}
async function verifyExtraction(ctx: LabContext, manifest: ObligationManifest, expected: ExpectedCase[], repositoryId: string, vaultId: string) {
  const range = expected.find((row) => row.id === '675-NH-R1')!
  const targetPath = range.facts.definitions[0]!.path
  const actualDefinitions = await ctx.docker.psqlRows<Omit<DefinitionFact, 'source'>>(`select b.inner_path as name,b.symbol_kind as kind,f.path,b.start_line as "startLine",b.end_line as "endLine" from blocks b join repository_files f on f.id=b.owner_id where b.owner_type='code' and b.kind='symbol' and f.repository_id=${lit(repositoryId)} and f.path=${lit(targetPath)} and b.start_line<=38 and b.end_line>=11`)
  sameMembers(range.facts.definitions.map(({ name, kind, path, startLine, endLine }) => ({ name, kind, path, startLine, endLine })), actualDefinitions, 'range definitions')
  const actualReferences = await ctx.docker.psqlRows<{ callee: string; path: string; line: number; column: number; role: ReferenceFact['role'] }>(`select b.inner_path as callee,f.path,e.line,e.col as "column",case e.kind when 'call' then 'callers' else 'tests' end as role from code_edges e join repository_files f on f.id=e.source_file_id join repository_files target on target.id=e.target_file_id join blocks b on b.owner_type='code' and b.kind='symbol' and b.owner_id=e.target_file_id and b.block_id=e.target_block_id where e.repository_id=${lit(repositoryId)} and target.path=${lit(targetPath)} and b.start_line<=38 and b.end_line>=11 and e.kind in ('call','test')`)
  sameMembers(range.facts.references.map(({ role, callee, path, line, column }) => ({ role, callee, path, line, column })), actualReferences, 'inbound call/test union')
  const actualLinks = await ctx.docker.psqlRows<{ sourcePath: string; targetPath: string; line: number }>(`select n.path as "sourcePath",l.target_path as "targetPath",l.start_line as line from note_links l join notes n on n.id=l.source_note_id where n.vault_id=${lit(vaultId)} and n.deleted_at is null`)
  const expectedLinks = manifest.cases.find((row) => row.family === 'range')!.gold.codeCitingNotes!.map((c) => ({ sourcePath: manifest.corpus.notes.find((n) => n.key === c.seedNote)!.path, targetPath: `repo:${manifest.corpus.repo.name}/${c.targetCodePath}`, line: c.storedBodyLine }))
  expectedLinks.push(...manifest.cases.find((row) => row.family === 'note')!.gold.inboundNotes!.map((r) => ({ sourcePath: manifest.corpus.notes.find((n) => n.key === r.seedNote)!.path, targetPath: manifest.corpus.notes.find((n) => n.key === r.targetSeed)!.path, line: r.storedBodyLine })))
  sameMembers(expectedLinks, actualLinks, 'controlled first-usable note references')
  const indexedPaths = [...new Set([...range.facts.definitions, ...range.facts.references].map((fact) => fact.path))]
  const indexed = await ctx.docker.psqlRows<{ path: string; hash: string }>(`select path,content_hash as hash from repository_files where repository_id=${lit(repositoryId)} and path in (${indexedPaths.map(lit).join(',')})`)
  sameMembers(indexedPaths.map((path) => ({ path, hash: manifest.corpus.provenanceSourceHashes[path] })), indexed, 'indexed answer-source hashes')
  return { actualDefinitions, actualReferences, actualLinks, indexed }
}

export async function prepareObligationFixture(ctx: LabContext, manifest: ObligationManifest, root: string, instance: number, owned: OwnedObligationResources) {
  const sources = validateStaticSources(manifest, root)
  const owner = await ctx.signupUser(`${ctx.uniq(`675-nh-${instance}`)}@example.test`, ctx.uniq('Bench675!'))
  owned.session = owner.session
  const localDirectory = ctx.uniq('675-nonholdout')
  owned.localDirectory = localDirectory
  await copyIntoLocalRepo(ctx, root, localDirectory)
  const repository = await owner.session.must<{ id: string }>('POST', '/api/repositories', { name: manifest.corpus.repo.name, ingestionMethod: 'local_path', localPath: localDirectory })
  const settled = await settleRepo(ctx, repository.id, `675instance${instance}`, { stallMs: 300_000, timeoutMs: 120 * 60_000, pollMs: 5_000 })
  if (settled.outcome !== 'complete') throw new Error(`Controlled repository indexing ${settled.outcome}; no collection`)
  const vault = await owner.session.must<{ id: string }>('POST', '/api/vaults', { name: `675-nonholdout-${instance}` })
  const createReplies = []
  for (const seed of manifest.corpus.notes) {
    const created = await owner.session.must<{ id: string; path: string; rev: number }>('POST', `/api/vaults/${vault.id}/notes`, { path: seed.path, frontmatter: seed.frontmatter, body: seed.body })
    if (created.path !== seed.path || String(created.rev) !== seed.seq) throw new Error('Created controlled seed differs from the frozen revision')
    createReplies.push({ key: seed.key, ...created })
  }
  await settleNoteFixture(ctx, vault.id, manifest.corpus.notes.length)
  const snapshot = await obligationSnapshot(ctx, repository.id, vault.id)
  const scope: QuestionScope = { repositoryId: repository.id, repositoryName: manifest.corpus.repo.name, vaultId: vault.id, indexedTree: snapshot.repository.commit ?? snapshot.repository.tree }
  const notes = new Map<string, FullNoteIdentity>()
  const rows = await noteRows(ctx, vault.id)
  if (rows.length !== manifest.corpus.notes.length) throw new Error('Controlled vault contains unexpected or missing notes')
  for (const seed of manifest.corpus.notes) {
    const row = rows.find((n) => n.path === seed.path), created = createReplies.find((n) => n.key === seed.key)!
    if (!row || row.id !== created.id || row.seq !== seed.seq || canonicalJson(row.frontmatter) !== canonicalJson(seed.frontmatter) || row.body !== seed.body) throw new Error(`Actual seed/source identity mismatch: ${seed.key}`)
    notes.set(seed.key, { vaultId: vault.id, path: row.path, id: row.id, seq: row.seq, sha256: seed.canonicalSha256, format: seed.format })
  }
  const expected = bindExpectedCases(manifest, scope, sources, notes)
  const extraction = await verifyExtraction(ctx, manifest, expected, repository.id, vault.id)
  const clients = {} as Record<'compound' | 'control', ObligationClient>
  const prefixes = {} as Record<'compound' | 'control', SchemaPrefix>
  const bootstrap = {} as Record<'compound' | 'control', unknown>
  for (const arm of ['compound', 'control'] as const) {
    const connection = await owner.session.must<{ id: string; token: string }>('POST', '/api/mcp-connections', { name: `675-${arm}`, scope: 'account', profile: 'reader', access: 'read' })
    owned.connections.push(connection.id)
    const client = new ObligationClient(ctx.baseUrl, connection.token, `675-${arm}`)
    clients[arm] = client
    prefixes[arm] = await client.bootstrap()
    bootstrap[arm] = [...client.rpcTrace]
  }
  if (canonicalJson(prefixes.compound) !== canonicalJson(prefixes.control)) throw new Error('Actual matched tool definitions/instructions differ; no collection')
  const app = await ctx.docker.compose('ps', '-q', 'app')
  if (!app.stdout.trim()) throw new Error('Actual isolated app container identity unavailable')
  const identity = await ctx.docker.exec(['docker', 'inspect', '--format', '{{.Id}}', app.stdout.trim()])
  if (identity.code !== 0 || !/^[a-f0-9]{64}$/.test(identity.stdout.trim())) throw new Error('Fresh actual app container identity unavailable')
  return { instanceIdentity: identity.stdout.trim(), ownerId: owner.id, scope, snapshot, settled, createReplies, extraction, expected, clients, prefixes, bootstrap, connectionIds: [...owned.connections] }
}
