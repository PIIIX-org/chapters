import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { canonicalJson, ObligationCost } from './obligation-accounting.ts'
import { compareObligationInstances, replayObligationEpisode, runObligationEpisode, type ObligationEpisodeResult, type ObligationInstanceResult } from './obligation-episode.ts'
import { observedToolReply, type ObligationRpcRecord } from './obligation-transport.ts'
import type { ExpectedCase, PublicCase, SchemaPrefix } from './obligation-types.ts'

const task: PublicCase = { id: 's', family: 'symbol', question: 'explain f', inputTarget: { query: 'f' } }
const scope = { repositoryId: 'r', repositoryName: 'repo', vaultId: 'v', indexedTree: 'tree-1' }
const prefix: SchemaPrefix = { tools: [], instructions: 'actual instructions', prompts: [] }
const source = { repositoryId: 'r', path: 'src/a.ts', sha256: 'a'.repeat(64), tree: 'tree-1' }
const expected: ExpectedCase = { id: 's', facts: { definitions: [{ name: 'f', kind: 'function', path: 'src/a.ts', startLine: 1, endLine: 2, source }], references: [], citations: [], noteTargets: [] } }
const visible = JSON.stringify({ symbol: { name: 'f', kind: 'function', at: 'src/a.ts#L1-L2', source }, callers: [], tests: [], cites: [], truncated: false })
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

test('a qualified compound completes without treating metadata as the old source-lines metric', async () => {
  let calls = 0
  const result = await runObligationEpisode(task, scope, prefix, 'compound', expected, [{ path: 'src/a.ts', start: 1, end: 2 }], {
    async callObserved() { calls++; return { text: visible, ms: 1, ok: true, rpc: { retained: true } } },
  })
  assert.equal(calls, 1)
  assert.equal(result.obligations.complete, true)
  assert.equal(result.obligations.callsToComplete, 1)
  assert.equal(result.costs.R, Math.ceil(visible.length / 4))
  assert.equal(result.costs.C, result.costs.R + result.costs.Q + result.costs.S + result.costs.A)
  assert.equal(result.legacy.tokensToGold, null)
  assert.equal(result.legacy.tokensToAllGold, null)
})

test('unclipped raw/structured payload cannot supply unseen facts', async () => {
  const result = await runObligationEpisode(task, scope, prefix, 'compound', expected, [], {
    async callObserved() { return { text: '{}', ms: 0, ok: true, rpc: { body: { result: { structuredContent: JSON.parse(visible), content: [{ type: 'text', text: visible }] } } } } },
  })
  assert.equal(result.disposition, 'incomplete')
  assert.equal(result.obligations.complete, false)
  assert.equal(result.obligations.missed, 1)
  assert.deepEqual(result.facts.definitions, [])
  assert.equal(result.obligations.combinedToComplete, null)
})

test('large charged Q/S cannot stop required control discovery while official R is below its budget', async () => {
  const hugeSchema = { ...prefix, instructions: 'x'.repeat(180_000) }
  const requests: Array<{ name: string; arguments: Record<string, unknown> }> = []
  const text = JSON.stringify({ symbol: { name: 'f', kind: 'function', at: 'src/a.ts#L1-L2', source }, results: [], hits: [], truncated: false })
  const result = await runObligationEpisode(task, scope, hugeSchema, 'control', expected, [], {
    async callObserved(request) { requests.push(request); return { text, ms: 0, ok: true } },
  })
  assert.deepEqual(requests.map((request) => [request.name, request.arguments.refs ?? null]), [
    ['find_symbols', 'callers'], ['find_symbols', 'tests'], ['grep', null],
  ])
  assert.equal(result.obligations.complete, true)
  assert.equal(result.costs.C > 40_000, true)
  assert.equal(result.costs.R < 40_000, true)
})

test('a clipped or unsupported response remains charged once and cannot complete from its raw tail', async () => {
  const text = `${visible}${'x'.repeat(100_001)}`
  const clipped = await runObligationEpisode(task, scope, prefix, 'compound', expected, [], {
    async callObserved() { return { text, ms: 0, ok: true, rpc: { complete: visible } } },
  })
  assert.equal(clipped.trace.length, 1)
  assert.equal(clipped.trace[0]!.visible.length, 100_000)
  assert.equal(clipped.costs.R, 25_000)
  assert.equal(clipped.obligations.complete, false)
  assert.equal(clipped.obligations.responsesToCompleteOfficial, null)
  assert.ok(clipped.obligations.error)
  const unsupported = await runObligationEpisode(task, scope, prefix, 'compound', expected, [], {
    async callObserved() { return { text: visible, ms: 0, ok: true, unsupported: true } },
  })
  assert.equal(unsupported.costs.calls, 1)
  assert.equal(unsupported.costs.R, Math.ceil(visible.length / 4))
  assert.equal(unsupported.obligations.complete, false)
  assert.ok(unsupported.obligations.error)
})

function row(caseId: string, arm: 'compound' | 'control', calls = arm === 'compound' ? 2 : 3): ObligationEpisodeResult {
  const ledger = new ObligationCost({ caseId, family: 'symbol', question: `case ${caseId}`, scope }, prefix)
  const trace: ObligationEpisodeResult['trace'] = []
  for (let i = 0; i < calls; i++) {
    const request = { name: `call${i}`, arguments: { budget_tokens: 2000 } }
    const response = 'x'.repeat(80)
    trace.push({ request, visible: response, clipped: false, ok: true, unsupported: false, rpc: null, cost: ledger.record(request, response), closure: {} })
  }
  const costs = ledger.totals()
  return {
    caseId, family: 'symbol', arm, disposition: 'complete', reason: 'all obligations',
    obligations: { complete: true, responsesToCompleteOfficial: costs.R, combinedToComplete: costs.C, callsToComplete: costs.calls, missed: 0, uncited: 0, incorrectExtras: 0, abstained: false, error: null },
    costs, prefixes: { question: ledger.questionPrefix, schema: ledger.schemaPrefix, questionSha256: digest(ledger.questionPrefix), schemaSha256: digest(ledger.schemaPrefix) },
    legacy: { tokensToGold: null, callsToGold: null, tokensToAllGold: null, trace: [] },
    facts: { definitions: [], references: [], citations: [], noteTargets: [] }, trace,
  }
}
const caseIds = ['s', 'r', 'n']
function instances(): ObligationInstanceResult[] {
  return [1, 2, 3].map((instance) => ({ instance, instanceIdentity: String(instance).repeat(64), appCommit: 'a'.repeat(40), manifestSha256: 'b'.repeat(64), collectorFingerprint: 'c'.repeat(64), corpusCommit: 'd'.repeat(40), episodes: caseIds.flatMap((caseId) => [row(caseId, 'compound'), row(caseId, 'control')]) }))
}

test('all nine complete matched episodes must strictly improve aggregate calls, R and C; individual increases remain visible', () => {
  const input = instances()
  input[0]!.episodes[0] = row('s', 'compound', 4)
  const result = compareObligationInstances(input, caseIds)
  assert.equal(result.accepted, true)
  assert.equal(result.episodesPerArm, 9)
  assert.equal(result.paired.length, 9)
  assert.equal(result.paired[0]!.delta.calls, 1)
  assert.equal(result.paired[0]!.delta.R > 0, true)
  assert.equal(result.totals.compound.calls < result.totals.control.calls, true)
})

test('one incomplete, uncited, incorrect, or errored case cannot become a partial efficiency win', () => {
  for (const change of [
    (r: ObligationEpisodeResult) => { r.obligations.complete = false; r.obligations.missed = 1 },
    (r: ObligationEpisodeResult) => { r.obligations.uncited = 1 },
    (r: ObligationEpisodeResult) => { r.obligations.incorrectExtras = 1 },
    (r: ObligationEpisodeResult) => { r.obligations.error = 'failed' },
  ]) {
    const input = instances(); change(input[2]!.episodes[4]!)
    const result = compareObligationInstances(input, caseIds)
    assert.equal(result.allComplete, false)
    assert.equal(result.accepted, false)
    assert.equal(result.paired.length, 9)
  }
})

test('ties are not strict improvement and missing/duplicate/stale instances or altered Q/S fail closed', () => {
  const tied = instances()
  for (const instance of tied) for (const caseId of caseIds) instance.episodes[instance.episodes.findIndex((e) => e.caseId === caseId && e.arm === 'compound')] = row(caseId, 'compound', 3)
  assert.equal(compareObligationInstances(tied, caseIds).accepted, false)
  assert.throws(() => compareObligationInstances(instances().slice(0, 2), caseIds), /Three/)
  const reused = instances(); reused[2]!.instanceIdentity = reused[1]!.instanceIdentity
  assert.throws(() => compareObligationInstances(reused, caseIds), /distinct/)
  const omitted = instances(); omitted[0]!.episodes.pop()
  assert.throws(() => compareObligationInstances(omitted, caseIds), /every case/)
  const duplicated = instances(); duplicated[0]!.episodes[1] = duplicated[0]!.episodes[0]!
  assert.throws(() => compareObligationInstances(duplicated, caseIds), /Missing or duplicate/)
  const sourceDrift = instances(); sourceDrift[1]!.appCommit = 'e'.repeat(40)
  assert.throws(() => compareObligationInstances(sourceDrift, caseIds), /appCommit/)
  const changed = instances(); changed[0]!.episodes[1]!.prefixes.schema += '!'
  assert.throws(() => compareObligationInstances(changed, caseIds), /accounting|Q\/S/)
  const cost = instances(); cost[0]!.episodes[0]!.costs.C--
  assert.throws(() => compareObligationInstances(cost, caseIds), /accounting/)
})

test('offline replay derives facts and all completion costs from the actual charged wire and public procedure', async () => {
  const result = await runObligationEpisode(task, scope, prefix, 'compound', expected, [], {
    async callObserved(request) {
      const text = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: visible }] } })
      const rpc: ObligationRpcRecord = { method: 'tools/call', params: { name: request.name, arguments: request.arguments }, response: { status: 200, text, ms: 1, retries429: 0, body: JSON.parse(text) } }
      return observedToolReply(rpc)
    },
  })
  assert.equal(result.obligations.complete, true)
  assert.equal(canonicalJson(await replayObligationEpisode(task, scope, prefix, expected, [], result)), canonicalJson(result))
  for (const alter of [
    (row: ObligationEpisodeResult) => { row.trace = []; row.costs.calls = row.costs.R = row.costs.A = 0; row.costs.C = row.costs.Q + row.costs.S; row.obligations.callsToComplete = 0; row.obligations.responsesToCompleteOfficial = 0; row.obligations.combinedToComplete = row.costs.C },
    (row: ObligationEpisodeResult) => { row.trace[0]!.request.arguments.query = 'another-symbol' },
    (row: ObligationEpisodeResult) => { row.trace[0]!.visible = '{}' },
    (row: ObligationEpisodeResult) => { row.trace[0]!.clipped = true },
    (row: ObligationEpisodeResult) => { row.trace[0]!.unsupported = true },
    (row: ObligationEpisodeResult) => { (row.trace[0]!.rpc as ObligationRpcRecord).response.body!.result!.content![0]!.text = '{}' },
    (row: ObligationEpisodeResult) => { Reflect.deleteProperty((row.trace[0]!.rpc as ObligationRpcRecord).response, 'retries429') },
    (row: ObligationEpisodeResult) => { row.obligations.combinedToComplete = 0 },
    (row: ObligationEpisodeResult) => { row.prefixes.question = row.prefixes.question.replace('explain f', 'explain g'); row.prefixes.questionSha256 = digest(row.prefixes.question) },
    (row: ObligationEpisodeResult) => { row.prefixes.schema = row.prefixes.schema.replace('actual instructions', 'forged instructions'); row.prefixes.schemaSha256 = digest(row.prefixes.schema) },
    (row: ObligationEpisodeResult) => { row.facts.definitions = [] },
  ]) {
    const edited = structuredClone(result)
    alter(edited)
    await assert.rejects(() => replayObligationEpisode(task, scope, prefix, expected, [], edited), /Retained/)
  }
  for (const retries of [1, -1, 0.5, '0', null, undefined]) {
    const edited = structuredClone(result)
    Reflect.set((edited.trace[0]!.rpc as ObligationRpcRecord).response, 'retries429', retries)
    await assert.rejects(() => replayObligationEpisode(task, scope, prefix, expected, [], edited), /Retained/)
  }
})

test('raw structured facts cannot repair an edited error, unsupported or clipped observation during replay', async () => {
  for (const variant of ['error', 'unsupported', 'clipped'] as const) {
    const result = await runObligationEpisode(task, scope, prefix, 'compound', expected, [], {
      async callObserved(request) {
        const text = variant === 'clipped' ? `${visible}${'x'.repeat(100_001)}` : visible
        const wire = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ...(variant === 'error' ? { isError: true } : {}), content: variant === 'unsupported' ? [{ type: 'image', text }] : [{ type: 'text', text }], structuredContent: JSON.parse(visible) } })
        const rpc: ObligationRpcRecord = { method: 'tools/call', params: { name: request.name, arguments: request.arguments }, response: { status: 200, text: wire, ms: 1, retries429: 0, body: JSON.parse(wire) } }
        return observedToolReply(rpc)
      },
    })
    assert.equal(result.obligations.complete, false)
    assert.equal(result.costs.calls, 1)
    assert.equal((await replayObligationEpisode(task, scope, prefix, expected, [], result)).obligations.complete, false)
    const forged = structuredClone(result)
    forged.facts = structuredClone(expected.facts)
    forged.obligations.complete = true
    forged.obligations.error = null
    forged.obligations.missed = forged.obligations.uncited = forged.obligations.incorrectExtras = 0
    forged.obligations.responsesToCompleteOfficial = forged.costs.R
    forged.obligations.combinedToComplete = forged.costs.C
    forged.obligations.callsToComplete = forged.costs.calls
    await assert.rejects(() => replayObligationEpisode(task, scope, prefix, expected, [], forged), /Retained/)
  }
})

test('full-body version checks retain real first/all-gold credit and reject a visible wrong commit in replay', async () => {
  const content = 'function f() {\n}\n'
  const fullSource = { ...source, sha256: digest(content) }
  const exactExpected: ExpectedCase = { ...expected, facts: { ...expected.facts, definitions: [{ ...expected.facts.definitions[0]!, source: fullSource }] } }
  const partialSource = { repositoryId: source.repositoryId, path: source.path, tree: source.tree }
  for (const version of [{ tree: scope.indexedTree }, { commit: scope.indexedTree }, { commit: 'different-indexed-revision' }]) {
    const requests: string[] = []
    const result = await runObligationEpisode(task, scope, prefix, 'control', exactExpected, [{ path: 'src/a.ts', start: 1, end: 2 }], {
      async callObserved(request) {
        requests.push(request.name)
        const response = request.name === 'read_file'
          ? { path: 'src/a.ts', hash: fullSource.sha256.slice(0, 16), ...version, content, symbols: [], truncated: false }
          : { symbol: { name: 'f', kind: 'function', at: 'src/a.ts#L1-L2', source: partialSource }, results: [], hits: [], truncated: false }
        const text = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(response) }] } })
        return observedToolReply({ method: 'tools/call', params: { name: request.name, arguments: request.arguments }, response: { status: 200, text, ms: 0, retries429: 0, body: JSON.parse(text) } })
      },
    })
    const valid = version.commit !== 'different-indexed-revision'
    assert.equal(result.obligations.complete, valid)
    assert.deepEqual(requests, ['find_symbols', 'find_symbols', 'grep', 'read_file'])
    assert.equal(result.legacy.callsToGold, valid ? 4 : null)
    assert.equal(result.legacy.tokensToGold, valid ? result.costs.R : null)
    assert.equal(result.legacy.tokensToAllGold, valid ? result.costs.R : null)
    assert.equal(canonicalJson(await replayObligationEpisode(task, scope, prefix, exactExpected, [{ path: 'src/a.ts', start: 1, end: 2 }], result)), canonicalJson(result))
  }
})
