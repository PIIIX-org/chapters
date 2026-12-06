import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { validateHostedJobAdmission, type HostedJob, type HostedSequencePlan } from './obligation-admission.ts'
import { bindExpectedCases, type ObligationManifest } from './obligation-fixture.ts'
import { OBLIGATION_MANIFEST_APPROVAL, OBLIGATION_MANIFEST_SHA256, type ObligationApproval } from './obligation-source.ts'
import { OBLIGATION_CAPS } from './obligation-policy.ts'
import { publicObligationCases, reconstructObligationContext, validateObligationCohort, validateObligationPrearm, type ObligationPrearmReceipt } from './obligation-receipt.ts'
import { schemaFromBootstrap, type ObligationRpcRecord } from './obligation-transport.ts'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const code = 'export function f() {}\nf()\n'
const canonical = '---\ntype: docs\n---\n[[repo:repo/a.ts]]\n'
const manifest: ObligationManifest = {
  corpus: { repo: { name: 'repo', url: 'https://example.test/public', commit: 'a'.repeat(40) }, provenanceSourceHashes: { 'a.ts': digest(code) }, notes: [{ key: 'doc', path: 'docs/a', frontmatter: { type: 'docs' }, body: '[[repo:repo/a.ts]]\n', canonicalUtf8: canonical, canonicalSha256: digest(canonical), canonicalLines: 4, seq: '1', format: 'okf-render-v1' }] },
  cases: [{ id: 's', family: 'symbol', question: 'explain f', inputTarget: { query: 'f' }, gold: { definitions: [{ name: 'f', kind: 'function', path: 'a.ts', startLine: 1, endLine: 1 }], callers: [{ callee: 'f', path: 'a.ts', line: 2, kind: 'call', sourceSha256: digest(code) }], codeCitingNotes: [{ seedNote: 'doc', targetCodePath: 'a.ts', storedBodyLine: 1, canonicalLine: 4 }] } }],
}
const approval: ObligationApproval = { manifestSha256: OBLIGATION_MANIFEST_SHA256, collectorFingerprint: 'f'.repeat(64), sourceCommit: 'a'.repeat(40), appPR: 1168, appMerge: 'b'.repeat(40), collectorPR: 1200, collectorMerge: 'c'.repeat(40), approvalURL: 'https://github.com/PIIIX-org/chapters/issues/675#issuecomment-123' }
const plan: HostedSequencePlan = { runId: '123', runAttempt: 1, jobNames: ['collect 1', 'collect 2', 'collect 3'] }
function bootstrap(): ObligationRpcRecord[] {
  const tools = ['grep', 'graph', 'read_note', 'read_file', 'find_symbols'].map((name) => ({ name, description: `actual ${name}`, inputSchema: { type: 'object' } }))
  return [{ method: 'initialize', result: { instructions: 'actual unprojected instructions' } }, { method: 'tools/list', result: { tools } }].map(({ method, result }) => {
    const text = JSON.stringify({ jsonrpc: '2.0', id: 1, result })
    return { method, params: {}, response: { status: 200, text, body: JSON.parse(text), ms: 1, retries429: 0 } }
  })
}
function receipt(instance = 1): ObligationPrearmReceipt {
  const scope = { repositoryId: id(1), repositoryName: 'repo', vaultId: id(2), indexedTree: 'indexed-tree' }
  const note = { vaultId: id(2), path: 'docs/a', id: id(3), seq: '1', sha256: digest(canonical), format: 'okf-render-v1' as const }
  const records = bootstrap()
  const schema = schemaFromBootstrap(records)
  const jobs: HostedJob[] = [1, 2, 3].map((n) => ({ id: n, name: `collect ${n}`, run_id: 123, run_attempt: 1, head_sha: approval.sourceCommit, runner_name: `hosted-${n}`, status: n < instance ? 'completed' : n === instance ? 'in_progress' : 'queued', conclusion: n < instance ? 'success' : null, started_at: n <= instance ? `2026-12-03T12:0${n}:00Z` : null, completed_at: n < instance ? `2026-12-03T12:0${n}:30Z` : null }))
  const admission = validateHostedJobAdmission(approval, plan, instance, { GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', RUNNER_NAME: `hosted-${instance}` }, jobs, { id: String(instance).repeat(64), startedAt: `2026-12-03T12:0${instance}:01Z` })
  return { version: 2, manifestSha256: OBLIGATION_MANIFEST_SHA256, manifestApproval: OBLIGATION_MANIFEST_APPROVAL, approval: structuredClone(approval), planFileSha256: digest(JSON.stringify(plan)), planFileUtf8: JSON.stringify(plan), instance, instanceIdentity: admission.container.id, appCommit: approval.sourceCommit, collectorFingerprint: approval.collectorFingerprint, harness: 'unit-harness', corpusCommit: manifest.corpus.repo.commit, provenanceSourceHashes: manifest.corpus.provenanceSourceHashes, admission, scope, snapshot: { repositoryId: scope.repositoryId, vaultId: scope.vaultId, repository: { tree: scope.indexedTree, commit: null, status: 'complete', lastSyncError: null }, notes: [{ id: note.id, path: note.path, seq: note.seq, canonicalSha256: note.sha256 }] }, createReplies: [{ key: 'doc', id: note.id, path: note.path, rev: 1 }], expected: bindExpectedCases(manifest, scope, new Map([['a.ts', code]]), new Map([['doc', note]])), annotationSources: { 'a.ts': code }, connectionIds: [id(4), id(5)], publicCases: publicObligationCases(manifest), schemas: { compound: schema, control: structuredClone(schema) }, bootstrapRpc: { compound: records, control: structuredClone(records) }, limits: OBLIGATION_CAPS, order: instance === 2 ? ['control', 'compound'] : ['compound', 'control'] }
}

test('static private facts derive from hash-verified source and frozen canonical seeds with actual generated IDs', () => {
  const context = reconstructObligationContext(manifest, receipt())
  assert.equal(context.expected[0]!.facts.references[0]!.column, 1)
  assert.equal(context.expected[0]!.facts.citations[0]!.canonicalLine, 4)
  assert.equal(context.expected[0]!.facts.citations[0]!.source.id, id(3))
  assert.deepEqual(context.schemas.compound.tools.map((tool) => (tool as { name: string }).name), ['grep', 'graph', 'read_note', 'read_file', 'find_symbols'])
})

for (const corruption of ['empty-expected', 'forged-column', 'changed-source', 'missing-source', 'changed-seed-id', 'changed-seed-seq', 'changed-seed-hash', 'changed-scope', 'changed-public-question', 'changed-limits', 'projected-schema', 'changed-instructions', 'missing-bootstrap', 'duplicate-reader']) {
  test(`a self-hashed pre-arm cannot bless ${corruption}`, () => {
    const edited = receipt()
    if (corruption === 'empty-expected') edited.expected = []
    if (corruption === 'forged-column') edited.expected[0]!.facts.references[0]!.column = 2
    if (corruption === 'changed-source') edited.annotationSources['a.ts'] = 'different f()\n'
    if (corruption === 'missing-source') Reflect.deleteProperty(edited.annotationSources, 'a.ts')
    if (corruption === 'changed-seed-id') edited.createReplies[0]!.id = id(9)
    if (corruption === 'changed-seed-seq') edited.snapshot.notes[0]!.seq = '2'
    if (corruption === 'changed-seed-hash') edited.snapshot.notes[0]!.canonicalSha256 = '0'.repeat(64)
    if (corruption === 'changed-scope') edited.scope.indexedTree = 'different-tree'
    if (corruption === 'changed-public-question') edited.publicCases[0]!.question = 'different task'
    if (corruption === 'changed-limits') Reflect.set(edited, 'limits', { ...edited.limits, calls: 16 })
    if (corruption === 'projected-schema') edited.schemas.compound.tools = []
    if (corruption === 'changed-instructions') edited.schemas.control.instructions = 'not the initialized instructions'
    if (corruption === 'missing-bootstrap') edited.bootstrapRpc.control = []
    if (corruption === 'duplicate-reader') edited.connectionIds[1] = edited.connectionIds[0]!
    assert.throws(() => reconstructObligationContext(manifest, edited), /Pre-arm|Frozen|private expectations|Submitted|Reader|bootstrap|reader/i)
  })
}

test('individual pre-arm admission and the cohort bind the actual serial jobs and same immutable predecessor identities', () => {
  const rows = [1, 2, 3].map(receipt)
  for (const row of rows) validateObligationPrearm(row, approval.collectorFingerprint, 'unit-harness')
  validateObligationCohort(rows)
  for (const corruption of ['reused-container', 'reused-job', 'rewritten-predecessor', 'rewritten-oldest-predecessor', 'changed-plan']) {
    const changed = structuredClone(rows)
    if (corruption === 'reused-container') changed[1]!.instanceIdentity = changed[0]!.instanceIdentity
    if (corruption === 'reused-job') changed[1]!.admission.jobId = changed[0]!.admission.jobId
    if (corruption === 'rewritten-predecessor') changed[1]!.admission.jobs.find((job) => job.id === 1)!.started_at = '2026-12-03T12:00:59Z'
    if (corruption === 'rewritten-oldest-predecessor') changed[2]!.admission.jobs.find((job) => job.id === 1)!.started_at = '2026-12-03T12:00:59Z'
    if (corruption === 'changed-plan') changed[1]!.admission.plan = { ...changed[1]!.admission.plan, runAttempt: 2 }
    assert.throws(() => validateObligationCohort(changed), /distinct|predecessor|earlier|plan/i)
  }
})

test('pre-arm validation binds the separate runtime plan bytes and hash without modifying owner authority', () => {
  for (const corruption of ['bytes', 'hash', 'different-decoded-plan']) {
    const edited = receipt()
    if (corruption === 'bytes') edited.planFileUtf8 += '\n'
    if (corruption === 'hash') edited.planFileSha256 = '0'.repeat(64)
    if (corruption === 'different-decoded-plan') {
      edited.planFileUtf8 = JSON.stringify({ ...plan, runId: '124' })
      edited.planFileSha256 = digest(edited.planFileUtf8)
    }
    assert.throws(() => validateObligationPrearm(edited, approval.collectorFingerprint, 'unit-harness'), /Pre-arm/)
    assert.equal('hostedSequence' in edited.approval, false)
  }
})
