import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { annotatedColumn, bindExpectedCases, validateStaticSources, type ObligationManifest } from './obligation-fixture.ts'
import { assertObligationAdmission, OBLIGATION_MANIFEST_SHA256, obligationCollectorFingerprint, readObligationManifest, type ObligationApproval } from './obligation-source.ts'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const fingerprint = 'f'.repeat(64)
const approval: ObligationApproval = { manifestSha256: OBLIGATION_MANIFEST_SHA256, collectorFingerprint: fingerprint, sourceCommit: 'a'.repeat(40), appPR: 1168, appMerge: 'b'.repeat(40), collectorPR: 1200, collectorMerge: 'c'.repeat(40), approvalURL: 'https://github.com/PIIIX-org/chapters/issues/675#issuecomment-123' }
const environment = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', GITHUB_REPOSITORY: 'PIIIX-org/chapters', GITHUB_SHA: approval.sourceCommit }

test('collection fails closed on native/other repo/source, unbound policy, or unidentified source merges', () => {
  assert.doesNotThrow(() => assertObligationAdmission(approval, fingerprint, environment))
  for (const changed of [{ GITHUB_ACTIONS: undefined }, { RUNNER_ENVIRONMENT: 'self-hosted' }, { GITHUB_REPOSITORY: 'other/repo' }, { GITHUB_SHA: 'd'.repeat(40) }]) assert.throws(() => assertObligationAdmission(approval, fingerprint, { ...environment, ...changed }))
  for (const changed of [{ manifestSha256: '0'.repeat(64) }, { collectorFingerprint: 'e'.repeat(64) }, { sourceCommit: 'main' }, { appMerge: '' }, { collectorMerge: '' }, { collectorPR: 0 }, { collectorPR: approval.appPR }, { approvalURL: 'https://example.com/approval' }]) assert.throws(() => assertObligationAdmission({ ...approval, ...changed }, fingerprint, environment))
})

test('only the byte-identical independently approved manifest can reach setup', () => {
  const frozen = readFileSync(new URL('../fixtures/675-nonholdout-v3.json', import.meta.url), 'utf8')
  const directory = mkdtempSync(join(tmpdir(), 'obligation-manifest-'))
  try {
    const path = join(directory, 'manifest.json')
    writeFileSync(path, frozen)
    const manifest = readObligationManifest(path)
    assert.deepEqual(manifest.cases.map((task) => task.id), ['675-NH-S1', '675-NH-R1', '675-NH-N1'])
    writeFileSync(path, `${frozen}\n`)
    assert.throws(() => readObligationManifest(path), /bytes differ/)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('annotation columns come from one immutable call token, use UTF-8 bytes, and reject duplicate or mismatched source', () => {
  const text = '//é f(1)\r\n'
  const reference = { callee: 'f', path: 'f.ts', line: 1, kind: 'call' as const, sourceSha256: digest(text) }
  assert.equal(annotatedColumn(reference, new Map([['f.ts', text]])), 6)
  assert.throws(() => annotatedColumn(reference, new Map([['f.ts', 'f(1)\n']])), /immutable annotation/)
  const duplicate = 'f(1); f(2)\n'
  assert.throws(() => annotatedColumn({ ...reference, sourceSha256: digest(duplicate) }, new Map([['f.ts', duplicate]])), /one call token/)
  assert.throws(() => annotatedColumn({ ...reference, line: 3 }, new Map([['f.ts', text]])), /EOF/)
})

test('static facts bind actual scope/seed IDs and reject a missing private identity', () => {
  const text = 'f(1)\n', sha256 = digest(text)
  const note = { vaultId: 'actual-vault', path: 'docs/seed', id: 'actual-note-id', seq: '1', sha256: 'd'.repeat(64), format: 'okf-render-v1' as const }
  const manifest: ObligationManifest = {
    corpus: { repo: { name: 'repo', url: 'https://example.com/public', commit: 'a'.repeat(40) }, notes: [], provenanceSourceHashes: { 'f.ts': sha256 } },
    cases: [{ id: 's', family: 'symbol', question: 'f', inputTarget: { query: 'f' }, gold: { definitions: [{ name: 'f', kind: 'function', path: 'f.ts', startLine: 1, endLine: 1 }], callers: [{ callee: 'f', path: 'f.ts', line: 1, kind: 'call', sourceSha256: sha256 }], codeCitingNotes: [{ seedNote: 'seed', targetCodePath: 'f.ts', storedBodyLine: 1, canonicalLine: 4 }] } }],
  }
  const scope = { repositoryId: 'actual-repo', repositoryName: 'repo', vaultId: 'actual-vault', indexedTree: 'actual-tree' }
  const result = bindExpectedCases(manifest, scope, new Map([['f.ts', text]]), new Map([['seed', note]]))[0]!
  assert.deepEqual(result.facts.references[0], { role: 'callers', callee: 'f', path: 'f.ts', line: 1, column: 1, source: { repositoryId: 'actual-repo', path: 'f.ts', sha256, tree: 'actual-tree' } })
  assert.equal(result.facts.citations[0]!.source.id, 'actual-note-id')
  assert.throws(() => bindExpectedCases(manifest, scope, new Map([['f.ts', text]]), new Map()), /actual seed identity/)
})

test('source and canonical seed bytes are checked before any extraction or arm', () => {
  const directory = mkdtempSync(join(tmpdir(), 'obligation-source-'))
  const text = 'f(1)\n', canonical = '---\ntype: docs\n---\nbody\n'
  const manifest: ObligationManifest = { corpus: { repo: { name: 'repo', url: 'https://example.com/public', commit: 'a'.repeat(40) }, provenanceSourceHashes: { 'f.ts': digest(text) }, notes: [{ key: 'seed', path: 'docs/seed', frontmatter: { type: 'docs' }, body: 'body\n', canonicalUtf8: canonical, canonicalSha256: digest(canonical), canonicalLines: 4, seq: '1', format: 'okf-render-v1' }] }, cases: [] }
  try {
    writeFileSync(join(directory, 'f.ts'), text)
    assert.equal(validateStaticSources(manifest, directory).get('f.ts'), text)
    manifest.corpus.notes[0]!.body = 'changed\n'
    assert.throws(() => validateStaticSources(manifest, directory), /canonical seed/)
    writeFileSync(join(directory, 'f.ts'), 'changed\n')
    assert.throws(() => validateStaticSources(manifest, directory), /provenance source/)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('comparison identity changes with actual transport, renderer, setup entries, YAML or harness', () => {
  const directory = mkdtempSync(join(tmpdir(), 'obligation-fingerprint-'))
  const previous = process.cwd()
  try {
    for (const path of ['lab/lib', 'server/src/notes', 'server/src/search', 'server/src/db', 'server/node_modules/yaml']) mkdirSync(join(directory, path), { recursive: true })
    writeFileSync(join(directory, 'server/package.json'), '{"name":"fixture","type":"module"}')
    writeFileSync(join(directory, 'server/node_modules/yaml/package.json'), '{"name":"yaml","version":"1.0.0"}')
    writeFileSync(join(directory, 'lab/lib/mcp.ts'), 'transport A')
    writeFileSync(join(directory, 'server/src/notes/okf.ts'), 'renderer A')
    const setupSources = ['server/src/notes/store.ts', 'server/src/notes/projector.ts', 'server/src/search/embedding-queue.ts', 'server/src/notes/revision-compaction.ts', 'server/src/db/client.ts']
    for (const path of setupSources) writeFileSync(join(directory, path), 'setup A')
    process.chdir(directory)
    const initial = obligationCollectorFingerprint('harness A')
    assert.equal(obligationCollectorFingerprint('harness A'), initial)
    assert.notEqual(obligationCollectorFingerprint('harness B'), initial)
    writeFileSync('lab/lib/mcp.ts', 'transport B')
    assert.notEqual(obligationCollectorFingerprint('harness A'), initial)
    writeFileSync('lab/lib/mcp.ts', 'transport A')
    writeFileSync('server/src/notes/okf.ts', 'renderer B')
    assert.notEqual(obligationCollectorFingerprint('harness A'), initial)
    writeFileSync('server/src/notes/okf.ts', 'renderer A')
    for (const path of setupSources) {
      writeFileSync(path, 'setup B')
      assert.notEqual(obligationCollectorFingerprint('harness A'), initial, path)
      writeFileSync(path, 'setup A')
    }
    writeFileSync('server/node_modules/yaml/package.json', '{"name":"yaml","version":"2.0.0"}')
    assert.notEqual(obligationCollectorFingerprint('harness A'), initial)
  } finally { process.chdir(previous); rmSync(directory, { recursive: true, force: true }) }
})
