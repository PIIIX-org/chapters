import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createEvidenceState, observeEvidence } from './obligation-evidence.ts'
import { nextObligationAction, observableEvidenceClosed } from './obligation-policy.ts'
import type { Closure, CoverageRole, Declaration, EvidenceState, PublicCase, ResponseView, ToolRequest } from './obligation-types.ts'

const scope = { repositoryId: 'r', repositoryName: 'repo', vaultId: 'v', indexedTree: null }
const counter = { calls: 0, tokens: 0 }
const cases: Record<PublicCase['family'], PublicCase> = {
  symbol: { id: 's', family: 'symbol', question: 'explain f', inputTarget: { query: 'f' } },
  range: { id: 'r', family: 'range', question: 'explain range', inputTarget: { query: 'src/a.ts#L1-L9' } },
  note: { id: 'n', family: 'note', question: 'inbound notes', inputTarget: { query: 'docs/target' } },
}
const state = (family: PublicCase['family'] = 'symbol') => createEvidenceState(cases[family], scope)
const explain: ToolRequest = { name: 'find_symbols', arguments: { query: 'f', repositoryId: 'r', refs: 'explain', budget_tokens: 2000 } }
function response(s: EvidenceState, request: ToolRequest, closure: Partial<Record<CoverageRole, Closure>> = {}, cursor: string | null = null) {
  const view: ResponseView = { request, envelope: null, closure, cursor, declarationKeys: [], referenceKeys: [], notePaths: [], visibleRanges: [], ambiguous: false }
  s.responses.push(view)
  return view
}
function declaration(s: EvidenceState, name = 'f', path = 'src/a.ts', startLine = 1, endLine: number | undefined = 2) {
  const d: Declaration = { key: `${path}:${startLine}:${name}`, name, kind: 'function', path, startLine, endLine, source: { repositoryId: 'r', path, sha256: 'a'.repeat(64), tree: null } }
  s.declarations.set(d.key, d)
  return d
}
function codeClosed(s: EvidenceState) {
  response(s, explain, { definitions: 'complete', callers: 'complete', tests: 'complete', cites: 'complete' })
}
function codeFile(s: EvidenceState, path: string, qualified = false) {
  s.files.set(path, { path, source: { repositoryId: 'r', path, ...(qualified ? { sha256: 'a'.repeat(64) } : {}), tree: null }, outlineAttempted: false, outlineComplete: false, bodyAttempted: false, bodyStarted: false, bodyComplete: false, bodyChunks: [], lines: new Map() })
}

test('initial requests use only the declared target and one correct selector, with fixed budgets', () => {
  assert.deepEqual(nextObligationAction(state(), 'compound', counter, false), { kind: 'call', request: explain })
  assert.deepEqual(nextObligationAction(state('note'), 'compound', counter, false), { kind: 'call', request: { name: 'find_symbols', arguments: { query: 'docs/target', refs: 'explain', vaultId: 'v', budget_tokens: 2000 } } })
  assert.deepEqual(nextObligationAction(state(), 'control', counter, false), { kind: 'call', request: { name: 'find_symbols', arguments: { repositoryId: 'r', query: 'f', refs: 'callers', limit: 50, budget_tokens: 2000 } } })
  assert.deepEqual(nextObligationAction(state('range'), 'control', counter, false), { kind: 'call', request: { name: 'read_file', arguments: { repositoryId: 'r', path: 'src/a.ts', outline: true, budget_tokens: 2000 } } })
})

test('completion stops immediately, but a private boolean cannot conceal a public unknown role', () => {
  const s = state(); declaration(s); codeClosed(s)
  assert.equal(observableEvidenceClosed(s), true)
  assert.equal(nextObligationAction(s, 'compound', { calls: 15, tokens: 40000 }, true).kind, 'stop')
  const done = nextObligationAction(s, 'compound', counter, true)
  assert.equal(done.kind === 'stop' && done.disposition, 'complete')
  s.responses[0]!.closure.callers = 'unknown'
  assert.equal(observableEvidenceClosed(s), false)
  const open = nextObligationAction(s, 'compound', counter, true)
  assert.equal(open.kind, 'call')
  if (open.kind === 'call') assert.equal(open.request.arguments.refs, 'callers')
  s.fatal = 'clipped response'
  const failed = nextObligationAction(s, 'compound', counter, true)
  assert.equal(failed.kind === 'stop' && failed.disposition, 'error')
})

test('FIFO opaque continuations retain every original argument and never consult a missing role', () => {
  const s = state('note')
  const first = { name: 'graph', arguments: { vaultId: 'v', neighborsOf: 'docs/target', depth: 1, edgeTypes: ['extracted'], budget_tokens: 2000 } }
  const second = { name: 'graph', arguments: { vaultId: 'v', aggregate: 'none', budget_tokens: 2000 } }
  response(s, first, {}, 'opaque+/=a')
  response(s, second, {}, 'opaque+/=b')
  assert.deepEqual(nextObligationAction(s, 'control', counter, false), { kind: 'call', request: { name: first.name, arguments: { ...first.arguments, cursor: 'opaque+/=a' } } })
  response(s, { name: first.name, arguments: { ...first.arguments, cursor: 'opaque+/=a' } })
  assert.deepEqual(nextObligationAction(s, 'control', counter, false), { kind: 'call', request: { name: second.name, arguments: { ...second.arguments, cursor: 'opaque+/=b' } } })
})

test('a repeated cursor is terminal rather than a retry or invented seek', () => {
  const s = state('note')
  const request = { name: 'graph', arguments: { vaultId: 'v', aggregate: 'none', budget_tokens: 2000 } }
  response(s, request, {}, 'same')
  response(s, { name: request.name, arguments: { ...request.arguments, cursor: 'same' } }, {}, 'same')
  const decision = nextObligationAction(s, 'control', counter, false)
  assert.equal(decision.kind, 'stop')
  assert.ok(decision.kind === 'stop' && decision.reason.includes('cursor'))
})

test('range caller cap on final compound page falls back only for callers', () => {
  const s = state('range'); const path = 'src/a.ts'
  const source = { repositoryId: 'r', path, sha256: 'a'.repeat(64), tree: null }
  const request: ToolRequest = { name: 'find_symbols', arguments: { repositoryId: 'r', query: cases.range.inputTarget.query, refs: 'explain', budget_tokens: 2000 } }
  const definitions = [{ name: 'f', at: `${path}#L1-L2`, source }, { name: 'g', at: `${path}#L4-L6`, source }]
  const counts = { definitions: 2, callers: 5, tests: 2, cites: 2 }
  const record = (r: ToolRequest, payload: unknown) => observeEvidence(s, { request: r, visible: JSON.stringify(payload), clipped: false, ok: true, ms: 0 })
  const head = { refs: 'explain', range: { source }, definitions, callers: [], tests: [], cites: [], callOverflow: true }
  record(request, { ...head, truncated: { shown: { definitions: 2, callers: 3, tests: 2, cites: 2 }, total: counts, dropped: { definitions: 0, callers: 2, tests: 0, cites: 0 }, level: 'full', cursor: 'next', narrow: [] } })
  const continuation = nextObligationAction(s, 'compound', counter, false)
  assert.deepEqual(continuation, { kind: 'call', request: { ...request, arguments: { ...request.arguments, cursor: 'next' } } })
  if (continuation.kind !== 'call') return
  const final = record(continuation.request, { ...head, truncated: { shown: counts, total: counts, dropped: { definitions: 0, callers: 0, tests: 0, cites: 0 }, level: 'full', cursor: null, narrow: [] } })
  assert.deepEqual(final.closure, { definitions: 'complete', callers: 'incomplete', tests: 'complete', cites: 'complete' })
  for (const query of ['f', 'g']) {
    const action = nextObligationAction(s, 'compound', counter, false)
    assert.deepEqual(action, { kind: 'call', request: { name: 'find_symbols', arguments: { repositoryId: 'r', query, path, refs: 'callers', limit: 50, budget_tokens: 2000 } } })
    if (action.kind !== 'call') return
    record(action.request, { results: [], truncated: false })
  }
  assert.equal(nextObligationAction(s, 'compound', counter, false).kind, 'stop')
})

test('a control range uses complete outline membership and every declaration in public order', () => {
  const s = state('range')
  declaration(s, 'second', 'src/a.ts', 5, 8)
  declaration(s, 'first', 'src/a.ts', 1, 3)
  response(s, { name: 'read_file', arguments: { repositoryId: 'r', path: 'src/a.ts', outline: true, budget_tokens: 2000 } }, { outline: 'complete' })
  const first = nextObligationAction(s, 'control', counter, false)
  assert.equal(first.kind, 'call')
  if (first.kind !== 'call') return
  assert.deepEqual(first.request.arguments, { repositoryId: 'r', query: 'first', path: 'src/a.ts', refs: 'callers', limit: 50, budget_tokens: 2000 })
  response(s, first.request, { callers: 'complete' })
  const tests = nextObligationAction(s, 'control', counter, false)
  assert.equal(tests.kind, 'call')
  if (tests.kind !== 'call') return
  assert.equal(tests.request.arguments.refs, 'tests')
  assert.equal(tests.request.arguments.query, 'first')
  response(s, tests.request, { tests: 'complete' })
  const second = nextObligationAction(s, 'control', counter, false)
  assert.equal(second.kind === 'call' && second.request.arguments.query, 'second')
})

test('missing spans get one outline, not another outline for a missing SHA', () => {
  const s = state(); const d = declaration(s); d.endLine = undefined; codeClosed(s)
  const outline = nextObligationAction(s, 'compound', counter, false)
  assert.equal(outline.kind === 'call' && outline.request.arguments.outline, true)
  if (outline.kind !== 'call') return
  response(s, outline.request, { outline: 'complete' })
  const unresolved = nextObligationAction(s, 'compound', counter, false)
  assert.equal(unresolved.kind, 'stop')
  d.endLine = 2; codeFile(s, d.path)
  assert.deepEqual(nextObligationAction(s, 'compound', counter, false), { kind: 'call', request: { name: 'read_file', arguments: { repositoryId: 'r', path: 'src/a.ts', outline: false, budget_tokens: 2000 } } })
  s.files.get(d.path)!.source!.sha256 = 'a'.repeat(64)
  const noOracle = nextObligationAction(s, 'compound', counter, false)
  assert.equal(noOracle.kind, 'stop')
})

test('code note discovery is literal-path grep, never a gold-selected graph walk', () => {
  const s = state(); declaration(s, 'f', 'src/a[1].ts')
  response(s, explain, { callers: 'complete', tests: 'complete', cites: 'unknown' })
  const decision = nextObligationAction(s, 'compound', counter, false)
  assert.deepEqual(decision, { kind: 'call', request: { name: 'grep', arguments: { vaultId: 'v', pattern: 'src/a\\[1\\]\\.ts', context: 0, budget_tokens: 2000 } } })
})

test('the tenth file can continue or hash, but the eleventh new path cannot open', () => {
  const s = state(); declaration(s); codeClosed(s)
  for (let i = 1; i <= 10; i++) response(s, { name: 'read_file', arguments: { repositoryId: 'r', path: `file${i}.ts`, outline: true, budget_tokens: 2000 } }, { outline: 'complete' })
  codeFile(s, 'file10.ts')
  const tenth = nextObligationAction(s, 'compound', counter, false)
  assert.equal(tenth.kind === 'call' && tenth.request.arguments.path, 'file10.ts')
  s.files.get('file10.ts')!.source!.sha256 = 'a'.repeat(64)
  codeFile(s, 'file11.ts')
  const eleventh = nextObligationAction(s, 'compound', counter, false)
  assert.equal(eleventh.kind === 'stop' && eleventh.disposition, 'budget')
  const metadata = state(); declaration(metadata); codeClosed(metadata)
  for (let i = 0; i < 20; i++) codeFile(metadata, `observed${String(i).padStart(2, '0')}.ts`, i !== 0)
  assert.equal(nextObligationAction(metadata, 'compound', counter, false).kind, 'call')
})

test('one actual identity listing precedes required notes in byte order and is never repeated', () => {
  const s = state('note')
  response(s, { name: 'graph', arguments: { vaultId: 'v', neighborsOf: 'docs/target', depth: 1, edgeTypes: ['extracted'], budget_tokens: 2000 } }, { backlinks: 'complete' })
  s.noteCandidates.add('docs/source')
  const listing = nextObligationAction(s, 'control', counter, false)
  assert.equal(listing.kind === 'call' && listing.request.arguments.aggregate, 'none')
  if (listing.kind !== 'call') return
  response(s, listing.request, { identities: 'complete' })
  assert.equal(nextObligationAction(s, 'control', counter, false).kind, 'stop')
  for (const path of ['docs/target', 'docs/source']) s.notes.set(path, { path, source: { vaultId: 'v', path, id: path }, bodyChunks: [], bodyComplete: false })
  const read = nextObligationAction(s, 'control', counter, false)
  assert.deepEqual(read, { kind: 'call', request: { name: 'read_note', arguments: { vaultId: 'v', path: 'docs/source', budget_tokens: 2000 } } })
})
