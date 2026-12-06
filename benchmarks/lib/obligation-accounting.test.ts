import assert from 'node:assert/strict'
import { test } from 'node:test'
import { estimateTokens } from './metrics.ts'
import { CAPS, Episode } from './policies.ts'
import { canonicalJson, ObligationCost } from './obligation-accounting.ts'
import type { QuestionContext, SchemaPrefix, ToolRequest } from './obligation-types.ts'

const question: QuestionContext = {
  caseId: 'case-😀', family: 'symbol', question: '\uFEFFé e\u0301\r\n?',
  scope: { repositoryName: 'repo', repositoryId: 'r', vaultId: 'v', indexedTree: null },
}
const schema: SchemaPrefix = {
  tools: [{ name: 'z', inputSchema: { type: 'object' } }, { name: 'a' }],
  instructions: 'actual\r\ninstructions', prompts: [],
}

test('canonical JSON sorts UTF-16 keys recursively and preserves strings and arrays', () => {
  const input = { '\uE000': 1, '😀': 2, z: [{ b: null, a: '' }, false], a: 'é e\u0301\uFEFF\r\n' }
  const before = structuredClone(input)
  assert.equal(canonicalJson(input), '{"a":"é é﻿\\r\\n","z":[{"a":"","b":null},false],"😀":2,"":1}')
  assert.deepEqual(input, before)
  assert.equal(canonicalJson({ b: 2, a: 1 }), canonicalJson({ a: 1, b: 2 }))
  assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]))
  assert.equal(canonicalJson({ '10': 10, '2': 2, empty: [], object: {}, null: null }), '{"10":10,"2":2,"empty":[],"null":null,"object":{}}')
  assert.notEqual(canonicalJson('é'), canonicalJson('e\u0301'))
})

test('canonical JSON omits undefined object properties but rejects unsupported values', () => {
  assert.equal(canonicalJson({ a: undefined, b: [null, { c: undefined, d: 0 }] }), '{"b":[null,{"d":0}]}')
  for (const value of [undefined, NaN, Infinity, -Infinity, 1n, Symbol('x'), () => 1, [undefined], Array(1), { a: NaN }, new Date()]) {
    assert.throws(() => canonicalJson(value), TypeError)
  }
  const cycle: { self?: unknown } = {}
  cycle.self = cycle
  assert.throws(() => canonicalJson(cycle), TypeError)
  const shared = { n: 1 }
  assert.equal(canonicalJson([shared, shared]), '[{"n":1},{"n":1}]')
})

test('charges exact question and actual schema once and each discovery, page, and error', () => {
  const originalQuestion = structuredClone(question)
  const originalSchema = structuredClone(schema)
  const cost = new ObligationCost(question, schema)
  const q = '{"caseId":"case-😀","family":"symbol","question":"﻿é é\\r\\n?","scope":{"indexedTree":null,"repositoryId":"r","repositoryName":"repo","vaultId":"v"}}'
  const s = '{"instructions":"actual\\r\\ninstructions","prompts":[],"tools":[{"inputSchema":{"type":"object"},"name":"z"},{"name":"a"}]}'
  const initial = cost.totals()
  assert.deepEqual(initial, { R: 0, Qchars: q.length, Q: estimateTokens(q), Schars: s.length, S: estimateTokens(s), A: 0, C: estimateTokens(q) + estimateTokens(s), calls: 0 })
  const requests: ToolRequest[] = [
    { name: 'graph', arguments: { vaultId: 'v' } },
    { name: 'read_file', arguments: { cursor: 'next', path: 'a' } },
    { name: 'grep', arguments: { pattern: 'x' } },
  ]
  const visible = ['😀ab', 'x', 'error\r\n']
  const episode = new Episode([{ path: 'a', start: 1, end: 1 }], CAPS)
  let requestTotal = 0
  for (let i = 0; i < requests.length; i++) {
    const entry = cost.record(requests[i], visible[i])
    const serialized = canonicalJson({ name: requests[i].name, arguments: requests[i].arguments })
    assert.equal(entry.request, serialized)
    assert.equal(entry.requestChars, serialized.length)
    assert.equal(entry.requestTokens, estimateTokens(serialized))
    assert.equal(entry.responseTokens, estimateTokens(visible[i]))
    requestTotal += estimateTokens(serialized)
    episode.record(requests[i].name, '', visible[i], false, 0, i !== 2, i === 0 ? [{ path: 'a', start: 1, end: 1 }] : [])
  }
  const total = cost.totals()
  assert.equal(total.R, episode.tokens)
  assert.equal(total.R, visible.reduce((sum, text) => sum + estimateTokens(text), 0))
  assert.equal(total.A, requestTotal)
  assert.equal(total.C, total.R + initial.Q + initial.S + requestTotal)
  assert.equal(total.calls, 3)
  assert.equal(episode.tokensToGold, 1)
  assert.equal(episode.tokensToAllGold, 1)
  assert.deepEqual(question, originalQuestion)
  assert.deepEqual(schema, originalSchema)
})

test('rounds each request and each response independently in UTF-16 units', () => {
  const cost = new ObligationCost(question, schema)
  const request: ToolRequest = { name: 'xxx', arguments: {} }
  const first = cost.record(request, '😀')
  const second = cost.record(request, '😀')
  const total = cost.totals()
  assert.equal(first.responseTokens, 1)
  assert.equal(total.R, 2)
  assert.equal(estimateTokens('😀😀'), 1)
  assert.equal(total.A, first.requestTokens + second.requestTokens)
  assert.ok(total.A > estimateTokens(first.request + second.request))
})
