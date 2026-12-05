import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { completeEvidence, createEvidenceState, evaluateEvidence, observeEvidence } from './obligation-evidence.ts'
import type { EvidenceState, Observation, PublicCase, QuestionScope, ToolArgs } from './obligation-types.ts'

const scope: QuestionScope = { repositoryId: 'repo-id', repositoryName: 'project', vaultId: 'vault-id', indexedTree: 'tree-1' }
const symbol: PublicCase = { id: 's', family: 'symbol', question: 'explain f', inputTarget: { query: 'f' } }
const range: PublicCase = { id: 'r', family: 'range', question: 'explain range', inputTarget: { query: 'src/a.ts#L1-L9' } }
const noteCase: PublicCase = { id: 'n', family: 'note', question: 'inbound notes', inputTarget: { query: 'docs/target' } }
const id1 = '11111111-1111-4111-8111-111111111111'
const id2 = '22222222-2222-4222-8222-222222222222'
const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const trunc = (section: string, shown: number, total: number, cursor: string | null) => ({ shown: { [section]: shown }, total: { [section]: total }, dropped: { [section]: total - shown }, level: 'full', cursor, narrow: [] })
function observe(state: EvidenceState, name: string, args: ToolArgs, payload: unknown, options: { tail?: string; clipped?: boolean; ok?: boolean } = {}) {
  const visible = JSON.stringify(payload) + (options.tail === undefined ? '' : `\n${options.tail}`)
  const observation: Observation = { request: { name, arguments: args }, visible, clipped: options.clipped ?? false, ok: options.ok ?? true, ms: 0 }
  return observeEvidence(state, observation)
}
function body(state: EvidenceState, text: string, path = 'src/a.ts') {
  const args = { repositoryId: scope.repositoryId, path, outline: false }
  return observe(state, 'read_file', args, { path, hash: digest(text).slice(0, 16), tree: scope.indexedTree, content: text, symbols: [], truncated: false })
}
function graph(state: EvidenceState, target = 'docs/target', backlinks: unknown[] = []) {
  return observe(state, 'graph', { vaultId: scope.vaultId, neighborsOf: target, depth: 1, edgeTypes: ['extracted'] }, { center: { id: id1, path: target }, nodes: [{ id: id2, path: 'docs/source' }], edges: [{ from: { path: target }, to: { path: 'docs/outgoing' } }], backlinks, cappedGroups: [], truncated: false })
}
function readNote(state: EvidenceState, path: string, text: string, rev = 1) {
  return observe(state, 'read_note', { vaultId: scope.vaultId, path }, { path, rev, frontmatter: { type: 'docs' }, indexed: true, body_start_line: 4, total_lines: 8, body: { in: 'content[1]' }, truncated: false }, { tail: text })
}

test('only the clipped visible response is parsed', () => {
  const state = createEvidenceState(symbol, scope)
  const result = observe(state, 'find_symbols', { repositoryId: scope.repositoryId, query: 'f', refs: 'explain' }, { refs: 'explain', symbol: { name: 'f', kind: 'function', at: 'src/a.ts#L1-L2', source: { repositoryId: scope.repositoryId, path: 'src/a.ts', tree: scope.indexedTree, sha256: 'a'.repeat(64) } }, callers: [], tests: [], cites: [], truncated: false }, { clipped: true })
  assert.equal(result.envelope, null)
  assert.equal(state.declarations.size, 0)
  assert.equal(state.fatal, 'clipped response')
  const invalid = createEvidenceState(symbol, scope)
  observeEvidence(invalid, { request: { name: 'find_symbols', arguments: {} }, visible: '{"symbol":', clipped: false, ok: true, ms: 0 })
  assert.equal(invalid.fatal, 'unparseable response')
})

test('exact complete file bytes include empty, EOF, no LF, CRLF, BOM and Unicode', () => {
  for (const text of ['', 'line\n', 'line', 'a\r\nb\r\n', '\ufeffx\n', 'λ🙂\n']) {
    const state = createEvidenceState(symbol, scope)
    const view = body(state, text)
    const file = state.files.get('src/a.ts')!
    const count = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
    assert.deepEqual(view.visibleRanges, count ? [{ path: 'src/a.ts', start: 1, end: count }] : [])
    assert.equal(file.bodyComplete, true, JSON.stringify(text))
    assert.equal(file.content, text)
    assert.equal(file.source?.sha256, digest(text))
  }
})

test('opaque cursor pages reconstruct split surrogates before UTF-8 hashing', () => {
  const state = createEvidenceState(symbol, scope); const text = 'a🙂b\nnext'; const rev = digest(text).slice(0, 16)
  const args = { repositoryId: scope.repositoryId, path: 'src/a.ts', outline: false }
  const first = observe(state, 'read_file', args, { path: args.path, hash: rev, tree: scope.indexedTree, content: 'a\ud83d', lines: [1, 1], truncated: trunc('content', 0, 2, 'opaque+/first') })
  assert.equal(first.cursor, 'opaque+/first')
  assert.deepEqual(first.visibleRanges, [])
  assert.equal(state.files.get(args.path)?.bodyComplete, false)
  const last = observe(state, 'read_file', { ...args, cursor: first.cursor! }, { path: args.path, hash: rev, tree: scope.indexedTree, content: '\ude42b\nnext', lines: [1, 2], truncated: trunc('content', 2, 2, null) })
  assert.deepEqual(last.visibleRanges, [{ path: args.path, start: 1, end: 2 }])
  assert.equal(state.files.get(args.path)?.content, text)
  assert.equal(state.files.get(args.path)?.source?.sha256, digest(text))
})

test('suffix counts are lines, not characters; later section cursor does not lose body EOF', () => {
  const state = createEvidenceState(symbol, scope); const text = 'many bytes λ🙂\nend'; const rev = digest(text).slice(0, 16)
  const args = { repositoryId: scope.repositoryId, path: 'src/a.ts', outline: false }
  observe(state, 'read_file', args, { path: args.path, hash: rev, tree: scope.indexedTree, content: text, truncated: { shown: { content: 2, symbols: 0 }, total: { content: 2, symbols: 1 }, dropped: { content: 0, symbols: 1 }, level: 'full', cursor: 'symbols-next', narrow: [] } })
  assert.equal(state.files.get(args.path)?.source?.sha256, digest(text))
  observe(state, 'read_file', { ...args, cursor: 'symbols-next' }, { path: args.path, hash: rev, tree: scope.indexedTree, symbols: [], truncated: false })
  assert.equal(state.files.get(args.path)?.bodyComplete, true)
})

test('visible commit-only and tree-only bodies must match the bound indexed revision', () => {
  const text = 'function f() {}\n', path = 'src/a.ts'
  const args = { repositoryId: scope.repositoryId, path, outline: false }
  for (const field of ['commit', 'tree']) {
    const state = createEvidenceState(symbol, scope)
    observe(state, 'read_file', args, { path, hash: digest(text).slice(0, 16), [field]: scope.indexedTree, content: text, truncated: false })
    assert.equal(state.files.get(path)?.bodyComplete, true, field)
    assert.equal(state.files.get(path)?.source?.tree, scope.indexedTree)
    const stale = createEvidenceState(symbol, scope)
    const view = observe(stale, 'read_file', args, { path, hash: digest(text).slice(0, 16), [field]: 'different-indexed-revision', content: text, truncated: false })
    assert.equal(stale.fatal, 'invalid file revision', field)
    assert.notEqual(stale.files.get(path)?.bodyComplete, true)
    assert.deepEqual(view.visibleRanges, [])
  }
})

test('changed revision, unreturned cursor and repeated cursors cannot form a body', () => {
  const args = { repositoryId: scope.repositoryId, path: 'src/a.ts', outline: false }; const rev = digest('ab').slice(0, 16)
  for (const mode of ['revision', 'wrong-cursor', 'repeat']) {
    const state = createEvidenceState(symbol, scope)
    observe(state, 'read_file', args, { path: args.path, hash: rev, tree: scope.indexedTree, content: 'a', truncated: trunc('content', 0, 1, 'opaque-one') })
    observe(state, 'read_file', { ...args, cursor: mode === 'wrong-cursor' ? 'invented' : 'opaque-one' }, { path: args.path, hash: mode === 'revision' ? 'b'.repeat(16) : rev, tree: scope.indexedTree, content: 'b', truncated: mode === 'repeat' ? trunc('content', 0, 1, 'opaque-one') : false })
    assert.ok(state.fatal, mode)
    assert.equal(state.files.get(args.path)?.bodyComplete, false, mode)
  }
})

test('withheld, absent, reference and count-only content never hashes', () => {
  const args = { repositoryId: scope.repositoryId, path: 'src/a.ts', outline: false }
  for (const extra of [{}, { content: { in: 'content[1]' } }, { content: { ref: 'previous' } }, { content: 0 }]) {
    const state = createEvidenceState(symbol, scope)
    observe(state, 'read_file', args, { path: args.path, hash: digest('').slice(0, 16), tree: scope.indexedTree, ...extra, truncated: false })
    assert.notEqual(state.files.get(args.path)?.bodyComplete, true)
    assert.equal(state.files.get(args.path)?.source?.sha256, undefined)
  }
  const capped = createEvidenceState(symbol, scope)
  observe(capped, 'read_file', args, { path: args.path, hash: digest('x').slice(0, 16), tree: scope.indexedTree, content: 'x', truncated: trunc('content', 0, 1, null) })
  assert.equal(capped.files.get(args.path)?.bodyComplete, false)
})

test('clipped 2 MiB-shaped file is never credited as an empty or complete file', () => {
  const state = createEvidenceState(symbol, scope); const text = 'x'.repeat(2 * 1024 * 1024)
  const observation: Observation = { request: { name: 'read_file', arguments: { repositoryId: scope.repositoryId, path: 'src/a.ts', outline: false } }, visible: JSON.stringify({ path: 'src/a.ts', hash: digest(text).slice(0, 16), content: text }).slice(0, 100000), clipped: true, ok: true, ms: 0 }
  observeEvidence(state, observation)
  assert.equal(state.files.size, 0)
  assert.equal(state.fatal, 'clipped response')
})

test('outline spans do not display source lines and include only overlapping targets', () => {
  const state = createEvidenceState(range, scope); const text = 'a\nb\n'; const path = 'src/a.ts'
  const view = observe(state, 'read_file', { repositoryId: scope.repositoryId, path, outline: true }, { path, hash: digest(text).slice(0, 16), tree: scope.indexedTree, outline: [{ symbol: 'f', kind: 'function', lines: [1, 2], tokens: 3 }, { symbol: 'outside', kind: 'function', lines: [20, 30], tokens: 3 }], truncated: { shown: { outline: 2, content: 0 }, total: { outline: 2, content: 2 }, dropped: { outline: 0, content: 2 }, level: 'locations', cursor: 'body-cursor', narrow: [] } })
  assert.deepEqual(view.visibleRanges, [])
  assert.equal(state.declarations.size, 1)
  assert.equal(state.files.get(path)?.outlineComplete, true)
  assert.equal(state.files.get(path)?.lines.size, 0)
  assert.equal(state.files.get(path)?.bodyComplete, false)
})

test('outline continuation may reuse a proved full body and checks the actual cursor', () => {
  const state = createEvidenceState(range, scope); const text = 'a\nb\n'; const path = 'src/a.ts'; const rev = digest(text).slice(0, 16)
  const args = { repositoryId: scope.repositoryId, path, outline: true }
  observe(state, 'read_file', args, { path, hash: rev, tree: scope.indexedTree, outline: [{ symbol: 'f', kind: 'function', lines: [1, 2], tokens: 1 }], truncated: { shown: { outline: 1, content: 0 }, total: { outline: 1, content: 2 }, dropped: { outline: 0, content: 2 }, level: 'locations', cursor: 'cursor-a', narrow: [] } })
  observe(state, 'read_file', { ...args, cursor: 'cursor-a' }, { path, hash: rev, tree: scope.indexedTree, content: text, truncated: false })
  assert.equal(state.files.get(path)?.source?.sha256, digest(text))
})

test('known caller cap leaves unrelated complete roles closed, unlike unexplained full incompleteness', () => {
  for (const capped of [true, false]) {
    const state = createEvidenceState(symbol, scope)
    const view = observe(state, 'find_symbols', { repositoryId: scope.repositoryId, query: 'f', refs: 'explain' }, { refs: 'explain', symbol: { name: 'f', kind: 'function', at: 'src/a.ts#L1-L2' }, callers: [], tests: [], cites: [], ...(capped ? { callOverflow: true } : {}), truncated: { shown: { callers: 0, tests: 0, cites: 0 }, total: { callers: 0, tests: 0, cites: 0 }, dropped: { callers: 0, tests: 0, cites: 0 }, level: 'full', cursor: null, narrow: [] } })
    assert.equal(view.closure.callers, capped ? 'incomplete' : 'unknown')
    assert.equal(view.closure.tests, capped ? 'complete' : 'unknown')
    assert.equal(view.closure.cites, capped ? 'complete' : 'unknown')
  }
})

test('unavailable range definitions leave their callers and tests incomplete', () => {
  const state = createEvidenceState(range, scope)
  const view = observe(state, 'find_symbols', { repositoryId: scope.repositoryId, query: range.inputTarget.query, refs: 'explain' }, { refs: 'explain', definitions: [], callers: [], tests: [], cites: [], unavailableDefinitions: 1, truncated: { shown: { definitions: 0, callers: 0, tests: 0, cites: 0 }, total: { definitions: 0, callers: 0, tests: 0, cites: 0 }, dropped: { definitions: 0, callers: 0, tests: 0, cites: 0 }, level: 'full', cursor: null, narrow: [] } })
  assert.deepEqual(view.closure, { definitions: 'incomplete', callers: 'incomplete', tests: 'incomplete', cites: 'complete' })
})

test('source-qualified references infer unique callee and real columns from visible lines', () => {
  const state = createEvidenceState(range, scope); const sourceText = '  f();\n'; const hash = digest(sourceText)
  observe(state, 'find_symbols', { repositoryId: scope.repositoryId, query: range.inputTarget.query, refs: 'explain' }, { refs: 'explain', range: { source: { repositoryId: scope.repositoryId, path: 'src/a.ts', sha256: hash, tree: scope.indexedTree }, at: 'src/a.ts#L1-L9' }, definitions: [{ name: 'f', kind: 'function', at: 'src/a.ts#L1-L2', source: { repositoryId: scope.repositoryId, path: 'src/a.ts', sha256: hash, tree: scope.indexedTree } }], callers: [{ at: 'src/a.ts:1', kind: 'call', context: 'f();', col: 3, source: { repositoryId: scope.repositoryId, path: 'src/a.ts', sha256: hash, tree: scope.indexedTree } }], tests: [], cites: [], truncated: false })
  body(state, sourceText)
  assert.deepEqual(completeEvidence(state).references.map((r) => [r.callee, r.line, r.column]), [['f', 1, 3]])
  const other = createEvidenceState(range, scope)
  observe(other, 'find_symbols', { repositoryId: scope.repositoryId, query: range.inputTarget.query, refs: 'explain' }, { refs: 'explain', definitions: [{ name: 'f', kind: 'function', at: 'src/a.ts#L1-L2', source: { repositoryId: 'other-repo', path: 'src/a.ts', sha256: hash, tree: scope.indexedTree } }], callers: [], tests: [], cites: [], truncated: false })
  assert.ok(other.fatal)
  assert.equal(completeEvidence(other).definitions.length, 0)
})

test('incoming backlinks, canonical first usable wikilink and UUID/seq qualify notes', () => {
  const state = createEvidenceState(noteCase, scope)
  graph(state, 'docs/target', [{ path: 'docs/source', location: 'docs/source#L6' }])
  readNote(state, 'docs/target', 'target\n', 2)
  const content = '`[[docs/target]]`\n<!-- [[docs/target]] -->\n[[docs/target#L2|label]]\n[[docs/target]]\n'
  readNote(state, 'docs/source', content, 3)
  const result = completeEvidence(state)
  assert.deepEqual(result.citations.map((c) => [c.sourcePath, c.targetPath, c.canonicalLine, c.source.id, c.source.seq]), [['docs/source', 'docs/target', 6, id2, '3']])
  assert.equal(result.noteTargets[0]?.source.id, id1)
  assert.equal(result.noteTargets[0]?.source.sha256, digest('---\ntype: docs\n---\ntarget\n'))
  assert.ok(!state.noteCandidates.has('docs/outgoing'))
})

test('code citations resolve repository identity and ignore invalid and duplicate links', () => {
  const state = createEvidenceState(symbol, scope); const code = 'function f() {}\n'; const hash = digest(code)
  observe(state, 'find_symbols', { repositoryId: scope.repositoryId, query: 'f', refs: 'explain' }, { refs: 'explain', symbol: { name: 'f', kind: 'function', at: 'src/a.ts#L1', source: { repositoryId: scope.repositoryId, path: 'src/a.ts', sha256: hash, tree: scope.indexedTree } }, callers: [], tests: [], cites: [], truncated: false })
  observe(state, 'grep', { vaultId: scope.vaultId, pattern: 'src/a\\.ts', context: 0 }, { hits: [{ path: 'docs/source', line: 1, snippet: 'src/a.ts', tokens: 1 }], truncated: false })
  observe(state, 'graph', { vaultId: scope.vaultId, aggregate: 'none' }, { nodes: [{ id: id2, path: 'docs/source' }], edges: [], cappedGroups: [], truncated: false })
  readNote(state, 'docs/source', '[[repo:other/src/a.ts]]\n[[repo:project/src/a.ts#L1]]\n[[code:project:src/a.ts]]\n')
  assert.deepEqual(completeEvidence(state).citations.map((c) => [c.targetPath, c.canonicalLine]), [['src/a.ts', 5]])
})

test('evaluator rejects extras, missing facts and different source identities without changing evidence', () => {
  const state = createEvidenceState(symbol, scope); const before = completeEvidence(state)
  const source = { repositoryId: scope.repositoryId, path: 'src/a.ts', sha256: 'a'.repeat(64), tree: scope.indexedTree }
  const definition = { name: 'f', kind: 'function', path: source.path, startLine: 1, endLine: 2, source }
  const empty = { definitions: [], references: [], citations: [], noteTargets: [] }
  const expected = { id: 's', facts: { ...empty, definitions: [definition] } }
  assert.equal(evaluateEvidence(expected, before).missing, 1)
  assert.equal(evaluateEvidence(expected, { ...empty, definitions: [definition] }).complete, true)
  const wrong = { ...definition, source: { ...source, sha256: 'b'.repeat(64) } }
  const score = evaluateEvidence(expected, { ...empty, definitions: [wrong] })
  assert.equal(score.complete, false); assert.equal(score.uncited, 1); assert.equal(score.incorrectExtras, 1)
  assert.deepEqual(completeEvidence(state), before)
  assert.equal(evaluateEvidence(expected, { ...empty, definitions: [definition] }, 'tool error').complete, false)
})

test('qualified compound note and citation are reusable without note reads', () => {
  const state = createEvidenceState(noteCase, scope)
  const targetSource = { vaultId: scope.vaultId, path: 'docs/target', id: id1, seq: '1', sha256: 'a'.repeat(64), format: 'okf-render-v1' }
  const citingSource = { vaultId: scope.vaultId, path: 'docs/source', id: id2, seq: '2', sha256: 'b'.repeat(64), format: 'okf-render-v1' }
  observe(state, 'find_symbols', { vaultId: scope.vaultId, query: 'docs/target', refs: 'explain' }, { refs: 'explain', note: { id: id1, at: 'docs/target#L1-L6', source: targetSource }, cites: [{ id: id2, at: 'docs/source#L8', source: citingSource }], truncated: false })
  const facts = completeEvidence(state)
  assert.equal(facts.noteTargets[0]?.source.sha256, targetSource.sha256)
  assert.equal(facts.citations[0]?.source.sha256, citingSource.sha256)
  assert.equal(facts.citations[0]?.canonicalLine, 8)
  assert.equal(state.notes.get('docs/source')?.bodyComplete, false)
})

test('primitive note reads need actual observed UUID and ambiguous contexts do not bind a callee', () => {
  const state = createEvidenceState(noteCase, scope)
  readNote(state, 'docs/target', 'target\n')
  assert.equal(completeEvidence(state).noteTargets.length, 0)
  const code = createEvidenceState(range, scope); const text = 'f(); g();\n'; const source = { repositoryId: scope.repositoryId, path: 'src/a.ts', tree: scope.indexedTree, sha256: digest(text) }
  observe(code, 'find_symbols', { repositoryId: scope.repositoryId, query: range.inputTarget.query, refs: 'explain' }, { refs: 'explain', range: { at: range.inputTarget.query, source }, definitions: [{ name: 'f', kind: 'function', at: 'src/a.ts#L1', source }, { name: 'g', kind: 'function', at: 'src/a.ts#L1', source }], callers: [{ at: 'src/a.ts:1', col: 1, kind: 'call', context: text, source }], tests: [], cites: [], truncated: false })
  assert.equal(completeEvidence(code).references.length, 0)
})

test('unknown first body page cannot be repaired by guessing a later cursor is the start', () => {
  const state = createEvidenceState(symbol, scope); const text = 'abc\n'; const path = 'src/a.ts'; const rev = digest(text).slice(0, 16)
  const args = { repositoryId: scope.repositoryId, path, outline: false }
  observe(state, 'read_file', args, { path, hash: rev, tree: scope.indexedTree, content: { ref: 'earlier' }, truncated: trunc('content', 0, 1, 'opaque') })
  observe(state, 'read_file', { ...args, cursor: 'opaque' }, { path, hash: rev, tree: scope.indexedTree, content: text, lines: [1, 1], truncated: false })
  assert.equal(state.files.get(path)?.source?.sha256, undefined)
  assert.equal(state.files.get(path)?.bodyComplete, false)
})

test('tool errors and target-part errors cannot credit hidden content', () => {
  const state = createEvidenceState(symbol, scope)
  observe(state, 'read_file', { repositoryId: scope.repositoryId, path: 'src/a.ts', outline: false }, { content: 'secret', truncated: false }, { ok: false })
  assert.ok(state.fatal)
  assert.equal(state.files.size, 0)
  const target = createEvidenceState(symbol, scope)
  observe(target, 'read_file', { repositoryId: scope.repositoryId, path: 'src/a.ts', targets: [{ lines: '1' }] }, { path: 'src/a.ts', hash: digest('x').slice(0, 16), tree: scope.indexedTree, targets: [{ error: { code: 'NOT_FOUND' } }], truncated: false })
  assert.ok(target.fatal)
  assert.equal(target.files.get('src/a.ts')?.lines.size, 0)
})

test('final evaluator distinguishes observed uncited locations from unseen facts', () => {
  const state = createEvidenceState(symbol, scope)
  observe(state, 'find_symbols', { repositoryId: scope.repositoryId, query: 'f', refs: 'callers' }, { refs: 'callers', symbol: { path: 'src/a.ts', name: 'f', kind: 'function', line: 1 }, results: [{ at: 'src/caller.ts:4', kind: 'call', context: 'f()' }], truncated: false })
  observe(state, 'read_file', { repositoryId: scope.repositoryId, path: 'src/a.ts', outline: true }, { path: 'src/a.ts', hash: digest('f()\n').slice(0, 16), tree: scope.indexedTree, outline: [{ symbol: 'f', kind: 'function', lines: [1, 1], tokens: 1 }], truncated: { shown: { outline: 1, content: 0 }, total: { outline: 1, content: 1 }, dropped: { outline: 0, content: 1 }, level: 'locations', cursor: 'more-body', narrow: [] } })
  observe(state, 'read_file', { repositoryId: scope.repositoryId, path: 'src/caller.ts', targets: [{ lines: '4' }] }, { path: 'src/caller.ts', hash: digest('a\nb\nc\nf()\n').slice(0, 16), tree: scope.indexedTree, total_lines: 4, targets: [{ lines: [4, 4], text: 'f()\n' }], truncated: false })
  const source = { repositoryId: scope.repositoryId, tree: scope.indexedTree, path: 'src/a.ts', sha256: 'a'.repeat(64) }
  const definition = { name: 'f', kind: 'function', path: 'src/a.ts', startLine: 1, endLine: 1, source }
  const reference = { role: 'callers' as const, callee: 'f', path: 'src/caller.ts', line: 4, column: 1, source: { ...source, path: 'src/caller.ts' } }
  const missing = { ...reference, line: 5 }
  const score = evaluateEvidence({ id: 's', facts: { definitions: [definition], references: [reference, missing], citations: [], noteTargets: [] } }, completeEvidence(state), null, state)
  assert.equal(score.complete, false)
  assert.equal(score.uncited, 2)
  assert.equal(score.missing, 1)
})

test('a backlink contradicted by the visible canonical note cannot complete', () => {
  const state = createEvidenceState(noteCase, scope)
  graph(state, 'docs/target', [{ path: 'docs/source', location: 'docs/source#L8' }])
  readNote(state, 'docs/source', '[[docs/target]]\n')
  assert.equal(completeEvidence(state).citations.length, 0)
  assert.equal(state.fatal, 'citation contradicts note body')
})

test('ranged pages only credit whole source lines across opaque continuations', () => {
  const state = createEvidenceState(symbol, scope); const path = 'src/a.ts'; const text = 'prefix\nsecond\nthird\n'; const rev = digest(text).slice(0, 16)
  const args = { repositoryId: scope.repositoryId, path, targets: [{ lines: '1-3' }] }
  observe(state, 'read_file', args, { path, hash: rev, tree: scope.indexedTree, total_lines: 3, targets: [{ lines: [1, 2], text: 'prefix\nsec', next: '2-3' }], truncated: trunc('targets', 1, 3, 'ranged-next') })
  assert.equal(state.files.get(path)?.lines.get(1), 'prefix')
  assert.equal(state.files.get(path)?.lines.has(2), false)
  observe(state, 'read_file', { ...args, cursor: 'ranged-next' }, { path, hash: rev, tree: scope.indexedTree, total_lines: 3, targets: [{ lines: [2, 3], text: 'ond\nthird\n' }], truncated: false })
  assert.equal(state.files.get(path)?.lines.has(2), false)
  assert.equal(state.files.get(path)?.lines.get(3), 'third')
})

test('full body pages credit lines when ordered visible chunks complete them, including CRLF and EOF', () => {
  const state = createEvidenceState(symbol, scope); const path = 'src/a.ts'
  const text = 'first\r\nsplit\r\nwhole\nlast'; const rev = digest(text).slice(0, 16)
  const args = { repositoryId: scope.repositoryId, path, outline: false }
  const page = (content: string, cursor: string | undefined, next: string | null) => observe(state, 'read_file', { ...args, ...(cursor ? { cursor } : {}) }, { path, hash: rev, tree: scope.indexedTree, content, truncated: next ? trunc('content', 0, 4, next) : false })
  assert.deepEqual(page('first\r\nspl', undefined, 'one').visibleRanges, [{ path, start: 1, end: 1 }])
  assert.deepEqual(page('it\r', 'one', 'two').visibleRanges, [])
  assert.deepEqual(page('\nwhole\nlast', 'two', null).visibleRanges, [{ path, start: 2, end: 4 }])
  assert.deepEqual([...state.files.get(path)!.lines], [[1, 'first'], [2, 'split'], [3, 'whole'], [4, 'last']])
  assert.equal(state.files.get(path)?.source?.sha256, digest(text))
})

test('an empty final page credits a previously visible unterminated line at EOF', () => {
  const state = createEvidenceState(symbol, scope); const path = 'src/a.ts'; const text = 'last'
  const args = { repositoryId: scope.repositoryId, path, outline: false }
  const head = { path, hash: digest(text).slice(0, 16), tree: scope.indexedTree }
  const first = observe(state, 'read_file', args, { ...head, content: text, truncated: trunc('content', 0, 1, 'end') })
  assert.deepEqual(first.visibleRanges, [])
  const last = observe(state, 'read_file', { ...args, cursor: 'end' }, { ...head, content: '', truncated: false })
  assert.deepEqual(last.visibleRanges, [{ path, start: 1, end: 1 }])
})

test('identical opaque cursor strings are independent across caller and test request chains', () => {
  const state = createEvidenceState(symbol, scope)
  const head = { name: 'f', kind: 'function', at: 'src/a.ts#L1-L2', source: { repositoryId: scope.repositoryId, path: 'src/a.ts', tree: scope.indexedTree, sha256: 'a'.repeat(64) } }
  const args = { repositoryId: scope.repositoryId, query: 'f', path: 'src/a.ts', refs: 'callers', limit: 50, budget_tokens: 2000 }
  observe(state, 'find_symbols', args, { symbol: head, results: [], truncated: trunc('results', 0, 1, 'opaque-reused') })
  observe(state, 'find_symbols', { ...args, cursor: 'opaque-reused' }, { symbol: head, results: [], truncated: false })
  const tests = observe(state, 'find_symbols', { ...args, refs: 'tests' }, { symbol: head, results: [], truncated: trunc('results', 0, 1, 'opaque-reused') })
  assert.equal(state.fatal, null)
  assert.equal(tests.cursor, 'opaque-reused')
  observe(state, 'find_symbols', { ...args, refs: 'tests', cursor: tests.cursor! }, { symbol: head, results: [], truncated: false })
  assert.equal(state.fatal, null)
})
