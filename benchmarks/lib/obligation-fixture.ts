import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { LabContext } from '../../lab/lib/context.ts'
import { copyIntoLocalRepo, settleRepo } from '../../lab/lib/fixlab.ts'
import { lit } from '../../lab/lib/portability.ts'
import { serializeNote } from '../../server/src/notes/okf.ts'
import { canonicalJson } from './obligation-accounting.ts'
import { ObligationClient, type ObligationRpcRecord } from './obligation-transport.ts'
import { revalidateObligationIdentity, type HostedObligationAdmission } from './obligation-admission.ts'
import { verifyObligationCheckout, type ObligationApproval } from './obligation-source.ts'
import { seedObligationNotes, type ObligationNoteSeed, type OwnedObligationResources } from './obligation-note-fixture.ts'
import type { DefinitionFact, ExpectedCase, FullNoteIdentity, PublicCase, QuestionScope, ReferenceFact, SchemaPrefix } from './obligation-types.ts'

const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
interface StaticDefinition { name: string; kind: string; path: string; startLine: number; endLine: number }
interface StaticReference { callee: string; path: string; line: number; kind: 'call' | 'test'; sourceSha256: string }
interface StaticCase extends PublicCase {
  gold: { definitions?: StaticDefinition[]; callers?: StaticReference[]; tests?: StaticReference[];
    codeCitingNotes?: Array<{ seedNote: string; canonicalLine: number; storedBodyLine: number; targetCodePath: string }>;
    targetSeed?: string; targetCanonicalSpan?: [number, number];
    inboundNotes?: Array<{ seedNote: string; targetSeed: string; storedBodyLine: number; canonicalLine: number }> }
}
export interface ObligationManifest {
  corpus: { repo: { url: string; commit: string; name: string }; notes: ObligationNoteSeed[]; provenanceSourceHashes: Record<string, string> }
  cases: StaticCase[]
}
async function checkedGit(ctx: LabContext, args: string[]) {
  const result = await ctx.docker.exec(['git', ...args])
  if (result.code !== 0) throw new Error(`Source ancestry check failed: git ${args.join(' ')} (${result.code})`)
  return result.stdout.trim()
}
export async function verifyObligationSource(ctx: LabContext, approval: ObligationApproval) {
  await verifyObligationCheckout(approval, (args) => checkedGit(ctx, args))
  const health = await fetch(`${ctx.baseUrl}/health`, { signal: AbortSignal.timeout(5_000) })
  if (!health.ok || (await health.json() as { version: string }).version !== approval.sourceCommit) throw new Error('Actual isolated app source differs from the approved collector/event source')
}

export function validateStaticSourceContents(manifest: ObligationManifest, contents: Readonly<Record<string, string | Uint8Array>>) {
  const paths = Object.keys(manifest.corpus.provenanceSourceHashes)
  if (Object.keys(contents).length !== paths.length || Object.keys(contents).some((path) => !paths.includes(path))) throw new Error('Frozen provenance source set differs')
  const sources = new Map<string, string>()
  for (const path of paths) {
    const bytes = contents[path]
    if ((typeof bytes !== 'string' && !(bytes instanceof Uint8Array)) || digest(bytes) !== manifest.corpus.provenanceSourceHashes[path]) throw new Error(`Frozen provenance source mismatch: ${path}`)
    sources.set(path, typeof bytes === 'string' ? bytes : Buffer.from(bytes).toString('utf8'))
  }
  for (const seed of manifest.corpus.notes) {
    const canonical = serializeNote({ frontmatter: seed.frontmatter, body: seed.body })
    if (canonical !== seed.canonicalUtf8 || digest(canonical) !== seed.canonicalSha256 || canonical.split('\n').length - Number(canonical.endsWith('\n')) !== seed.canonicalLines) throw new Error(`Frozen canonical seed mismatch: ${seed.key}`)
  }
  return sources
}
export function validateStaticSources(manifest: ObligationManifest, root: string) {
  return validateStaticSourceContents(manifest, Object.fromEntries(Object.keys(manifest.corpus.provenanceSourceHashes).map((path) => [path, readFileSync(join(root, path))])))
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
async function noteRows(ctx: LabContext, vaultId: string) {
  return ctx.docker.psqlRows<NoteRow>(`select id::text,path,seq::text,frontmatter,body from notes where vault_id=${lit(vaultId)} and deleted_at is null order by path`)
}
export async function obligationSnapshot(ctx: LabContext, repositoryId: string, vaultId: string) {
  const [repository] = await ctx.docker.psqlRows<{ tree: string | null; commit: string | null; status: string; lastSyncError: string | null }>(`select tree_hash as tree,last_synced_commit as commit,sync_status as status,last_sync_error as "lastSyncError" from repositories where id=${lit(repositoryId)}`)
  if (!repository || repository.status === 'syncing' || repository.status === 'error' || repository.lastSyncError || !repository.tree) throw new Error('Controlled repository has no settled error-free indexed tree')
  const notes = await noteRows(ctx, vaultId)
  return { repositoryId, vaultId, repository, notes: notes.map((n) => ({ id: n.id, path: n.path, seq: n.seq, canonicalSha256: digest(serializeNote({ frontmatter: n.frontmatter, body: n.body })) })) }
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

export async function prepareObligationFixture(ctx: LabContext, manifest: ObligationManifest, root: string, instance: number, owned: OwnedObligationResources, admission: HostedObligationAdmission) {
  await revalidateObligationIdentity(ctx, admission)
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
  const createReplies = await seedObligationNotes(ctx, vault.id, owner.id, manifest.corpus.notes)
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
  const bootstrap = {} as Record<'compound' | 'control', ObligationRpcRecord[]>
  for (const arm of ['compound', 'control'] as const) {
    const connection = await owner.session.must<{ id: string; token: string }>('POST', '/api/mcp-connections', { name: `675-${arm}`, scope: 'account', profile: 'reader', access: 'read' })
    owned.connections.push(connection.id)
    const client = new ObligationClient(ctx.baseUrl, connection.token, `675-${arm}`)
    clients[arm] = client
    prefixes[arm] = await client.bootstrap()
    bootstrap[arm] = [...client.rpcTrace]
  }
  if (canonicalJson(prefixes.compound) !== canonicalJson(prefixes.control)) throw new Error('Actual matched tool definitions/instructions differ; no collection')
  return { instanceIdentity: admission.container.id, ownerId: owner.id, scope, snapshot, settled, createReplies, extraction, expected, clients, prefixes, bootstrap, connectionIds: [...owned.connections], annotationSources: Object.fromEntries(sources) }
}
