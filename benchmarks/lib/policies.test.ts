import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CAPS, Episode, GREP, hitLocation, missCost, readSpanPart, runElara, runGrep, searchHits, visibleContentLines, type ElaraTools, type GrepTools } from './policies.ts'

/** A `search` answer (#441, #442, #458): the hits inside the envelope. */
const answer = (results: unknown[]) => JSON.stringify({ status: results.length > 0 ? 'ok' : 'no_match', retrieval_mode: 'hybrid', degraded: false, results, truncated: false })

test('searchHits reads the envelope in the server order, location strings as paths', () => {
  const hits = searchHits(
    JSON.parse(answer([{ path: 'b.ts', score: 0.03 }, 'src/a.ts', 'src/c.ts#L4-L9', { path: 'z.ts', score: 0.01 }])),
  )
  assert.deepEqual(hits.map((h) => h.path), ['b.ts', 'src/a.ts', 'src/c.ts', 'z.ts'])
  // A location string keeps its lines (#1058).
  assert.deepEqual(hits.map(hitLocation), [null, null, { path: 'src/c.ts', start: 4, end: 9 }, null])
  assert.deepEqual(searchHits({ results: ['x.ts#L7'] }).map(hitLocation), [{ path: 'x.ts', start: 7, end: 7 }])
  // An answer at `counts` (an object, not a list) or a bare array is not a ranking.
  assert.deepEqual(searchHits({ status: 'ok', results: { 'src/a.ts': 2 } }), [])
  assert.deepEqual(searchHits([{ path: 'a.ts' }]), [])
})

/** A fake repository: path -> content. */
const FILES: Record<string, string> = {
  'src/a.ts': Array.from({ length: 100 }, (_, i) => `a line ${i + 1}`).join('\n'),
  'src/b.ts': Array.from({ length: 60 }, (_, i) => (i + 1 === 40 ? 'export function target() {' : `b line ${i + 1}`)).join('\n'),
  'src/c.ts': 'one\ntwo\nthree',
}

/** `read_file` with `targets: [{lines}]` (#416): the lines asked for, at most `page` of them, `next` naming the rest. */
function spanAnswer(path: string, start: number, end: number, page = 1_000): string {
  const lines = (FILES[path] ?? '').split('\n')
  const last = Math.min(end, lines.length, start + page - 1)
  const next = last < Math.min(end, lines.length) ? { next: `${last + 1}-${Math.min(end, lines.length)}` } : {}
  return JSON.stringify({ path, total_lines: lines.length, targets: [{ lines: [start, last], text: lines.slice(start - 1, last).join('\n'), ...next }], truncated: false })
}

function fakeElara(hits: unknown[], calls: string[], page = 1_000): ElaraTools {
  return {
    async readSpan(path, start, end) {
      calls.push(`read_file ${path}:${start}-${end}`)
      return { text: spanAnswer(path, start, end, page), ms: 3, ok: true }
    },
    async search(query) {
      calls.push(`search ${query}`)
      return { text: answer(hits), ms: 5, ok: true }
    },
    async readFile(path) {
      calls.push(`read_file ${path}`)
      const content = FILES[path]
      if (content === undefined) return { text: 'Error: file not found', ms: 1, ok: false }
      return { text: JSON.stringify({ path, language: 'typescript', content, symbols: [] }), ms: 7, ok: true }
    },
  }
}

test('elara: reads hits best first and stops once the gold is covered', async () => {
  const calls: string[] = []
  const hits = [
    { resourceType: 'code', path: 'src/a.ts', snippet: 'x' },
    { resourceType: 'symbol', path: 'src/a.ts', startLine: 1, endLine: 3, snippet: 'a line 1\na line 2\na line 3' },
    { resourceType: 'code', path: 'src/b.ts', snippet: 'y' },
    { resourceType: 'code', path: 'src/c.ts', snippet: 'z' },
  ]
  const run = await runElara('where is target', [{ path: 'src/b.ts', start: 40, end: 40 }], fakeElara(hits, calls))
  assert.deepEqual(run.ranking, ['src/a.ts', 'src/b.ts', 'src/c.ts'])
  assert.deepEqual(calls, ['search where is target', 'read_file src/a.ts', 'read_file src/b.ts'])
  const ep = run.episode
  assert.equal(ep.callsToGold, 3)
  const searchTokens = Math.ceil(answer(hits).length / 4)
  assert.equal(ep.trace[0]!.tokens, searchTokens)
  assert.equal(ep.tokensToGold, ep.tokens)
  assert.equal(ep.tokensToAllGold, ep.tokens)
  // Whole files are in context: 100 + 60 lines.
  assert.equal(ep.seen.size, 160)
})

test('elara: a symbol hit whose snippet shows the gold reaches it without a read', async () => {
  const calls: string[] = []
  const hits = [{ resourceType: 'symbol', path: 'src/b.ts', startLine: 40, endLine: 55, snippet: 'export function target() {\n  body' }]
  const run = await runElara('target', [{ path: 'src/b.ts', start: 40, end: 41 }], fakeElara(hits, calls))
  assert.deepEqual(calls, ['search target'])
  assert.equal(run.episode.callsToGold, 1)
  // Only the two snippet lines were shown, not the whole 40-55 range.
  assert.equal(run.episode.seen.size, 2)
})

test('elara: a miss stops at the file cap and records no gold', async () => {
  const calls: string[] = []
  const hits = [{ resourceType: 'code', path: 'src/a.ts', snippet: '' }, { resourceType: 'code', path: 'missing.ts', snippet: '' }]
  const run = await runElara('q', [{ path: 'src/b.ts', start: 40, end: 40 }], fakeElara(hits, calls))
  assert.deepEqual(calls, ['search q', 'read_file src/a.ts', 'read_file missing.ts'])
  assert.equal(run.episode.tokensToGold, null)
  assert.equal(run.episode.callsToGold, null)
  assert.equal(run.episode.trace[2]!.ok, false)
})

test('elara: a failed search ends the episode with an empty ranking', async () => {
  const tools: ElaraTools = {
    async search() {
      return { text: 'HTTP 500: boom', ms: 1, ok: false }
    },
    async readFile() {
      throw new Error('must not read')
    },
  }
  const run = await runElara('q', [{ path: 'src/b.ts', start: 1, end: 1 }], tools)
  assert.deepEqual(run.ranking, [])
  assert.equal(run.episode.trace.length, 1)
})

test('elara: a response past perCallChars only shows the lines that fit', async () => {
  const content = Array.from({ length: 1000 }, (_, i) => `line ${i + 1} ${'x'.repeat(90)}`).join('\n')
  const tools: ElaraTools = {
    async search() {
      return { text: answer([{ resourceType: 'code', path: 'big.ts', snippet: '' }]), ms: 1, ok: true }
    },
    async readFile(path) {
      return { text: JSON.stringify({ path, language: null, content, symbols: [] }), ms: 1, ok: true }
    },
  }
  const caps = { ...CAPS, perCallChars: 10_000 }
  const run = await runElara('q', [{ path: 'big.ts', start: 900, end: 900 }], tools, caps)
  const read = run.episode.trace[1]!
  assert.equal(read.truncated, true)
  assert.equal(read.tokens, 2_500)
  // ~100 lines of ~100 escaped characters fit in 10,000 characters.
  const shown = run.episode.seen.size
  assert.ok(shown > 90 && shown < 100, `shown ${shown}`)
  assert.equal(run.episode.tokensToGold, null)
})

test('elara: a paged read_file follows the cursor page by page and stops once the gold is seen', async () => {
  // 100 lines served ~30 per page, line 60 split across pages 2 and 3, as the server's budget does with an overlong line.
  const lines = Array.from({ length: 100 }, (_, i) => `p line ${i + 1}\n`)
  const pages = [lines.slice(0, 30).join(''), lines.slice(30, 59).join('') + 'p line', lines.slice(59, 90).join('').slice('p line'.length), lines.slice(90).join('')]
  const firsts = [1, 31, 60, 91]
  const calls: string[] = []
  const tools: ElaraTools = {
    async search() {
      return { text: answer([{ resourceType: 'code', path: 'paged.ts', snippet: '' }]), ms: 1, ok: true }
    },
    async readFile(path, cursor) {
      calls.push(`read_file ${path} ${cursor ?? '-'}`)
      const n = cursor === undefined ? 0 : Number(cursor)
      const truncated = n === pages.length - 1 ? false : { shown: {}, total: {}, dropped: {}, level: 'full', cursor: String(n + 1), narrow: [] }
      return { text: JSON.stringify({ path, language: null, lines: [firsts[n], 0], content: pages[n], symbols: [], truncated }), ms: 1, ok: true }
    },
  }
  assert.equal(pages.join(''), lines.join(''))
  const run = await runElara('q', [{ path: 'paged.ts', start: 60, end: 62 }], tools)
  assert.deepEqual(calls, ['read_file paged.ts -', 'read_file paged.ts 1', 'read_file paged.ts 2'])
  assert.equal(run.episode.callsToGold, 4)
  // Lines 1-90 were completed in context; line 60 counts on page 3, where its end was shown.
  assert.equal(run.episode.seen.size, 90)
  assert.deepEqual(run.episode.trace.slice(1).map((t) => t.tool), ['read_file', 'read_file', 'read_file'])
})

test('visibleContentLines counts JSON-escaped characters', () => {
  const content = 'a"b\nline2\nline3'
  const response = JSON.stringify({ path: 'p', content })
  const head = response.indexOf('"content":"') + '"content":"'.length
  // Line 1 is `a\"b` (4 chars) + `\n` (2 chars).
  assert.equal(visibleContentLines(response, content, head + 5), 0)
  assert.equal(visibleContentLines(response, content, head + 6), 1)
  assert.equal(visibleContentLines(response, content, response.length), 3)
  assert.equal(visibleContentLines('Error', content, 100), 0)
})

function fakeGrep(calls: string[]): GrepTools {
  return {
    async count(patterns) {
      calls.push(`count ${patterns.join('|')}`)
      return {
        files: [
          { path: 'src/c.ts', count: 1 },
          { path: 'src/a.ts', count: 1 },
          { path: 'src/b.ts', count: 3 },
        ],
        ms: 2,
      }
    },
    async matches(_patterns, paths, perFile) {
      calls.push(`matches ${paths.join(',')} -m ${perFile}`)
      const byPath = new Map(
        paths.map((path) => [path, (path === 'src/b.ts' ? [5, 12, 70] : [2]).map((line) => ({ line, text: 'x'.repeat(300) }))]),
      )
      return { byPath, ms: 1 }
    },
    async read(path, start, end) {
      calls.push(`read ${path}:${start}-${end}`)
      const all = (FILES[path] ?? '').split('\n')
      return { lines: all.slice(start - 1, end), start, ms: 1 }
    },
  }
}

test('grep: ranks files by matching lines (ties by path), previews matches, reads windows around them', async () => {
  const calls: string[] = []
  const run = await runGrep(['target'], [{ path: 'src/b.ts', start: 40, end: 40 }], fakeGrep(calls))
  assert.deepEqual(run.ranking, ['src/b.ts', 'src/a.ts', 'src/c.ts'])
  // Match at 5 reads 1-35; 12 is inside that window; 70 reads 60-100 (the file has 60 lines);
  // two reads per file, then the next file.
  assert.deepEqual(calls, [
    'count target',
    `matches src/b.ts,src/a.ts,src/c.ts -m ${GREP.matchesPerFile}`,
    'read src/b.ts:1-35',
    'read src/b.ts:60-100',
    'read src/a.ts:1-32',
    'read src/c.ts:1-32',
  ])
  assert.equal(run.episode.tokensToGold, null)
  // The preview shows path:line:text, lines cut at GREP.lineChars characters, in ranking order.
  const cut = `${'x'.repeat(GREP.lineChars)} [...]`
  const shown = ['src/b.ts:5', 'src/b.ts:12', 'src/b.ts:70', 'src/a.ts:2', 'src/c.ts:2'].map((p) => `${p}:${cut}`).join('\n')
  assert.equal(run.episode.trace[1]!.tokens, Math.ceil(shown.length / 4))
})

test('grep: stops as soon as a ranged read covers the gold', async () => {
  const calls: string[] = []
  const run = await runGrep(['target'], [{ path: 'src/b.ts', start: 30, end: 31 }], fakeGrep(calls))
  assert.deepEqual(calls, ['count target', `matches src/b.ts,src/a.ts,src/c.ts -m ${GREP.matchesPerFile}`, 'read src/b.ts:1-35'])
  assert.equal(run.episode.callsToGold, 3)
  assert.equal(run.episode.tokensToGold, run.episode.tokens)
})

test('grep: a gold line shown by the rg -n preview needs no read', async () => {
  const calls: string[] = []
  const run = await runGrep(['target'], [{ path: 'src/a.ts', start: 2, end: 2 }], fakeGrep(calls))
  assert.equal(calls.length, 2)
  assert.equal(run.episode.callsToGold, 2)
})

test('grep: no match ends after the count call', async () => {
  const tools: GrepTools = {
    async count() {
      return { files: [], ms: 1 }
    },
    async matches() {
      throw new Error('must not run')
    },
    async read() {
      throw new Error('must not run')
    },
  }
  const run = await runGrep(['nothing'], [{ path: 'a', start: 1, end: 1 }], tools)
  assert.deepEqual(run.ranking, [])
  assert.equal(run.episode.trace.length, 1)
})

test('episode: stops at the call cap and the token budget', () => {
  const ep = new Episode([{ path: 'f', start: 1, end: 1 }], { ...CAPS, maxCalls: 2, tokenBudget: 10 })
  ep.record('t', '', 'abcd', false, 1, true, [])
  assert.equal(ep.done, false)
  ep.record('t', '', 'abcd', false, 1, true, [])
  assert.equal(ep.done, true) // 2 calls
  const budget = new Episode([{ path: 'f', start: 1, end: 1 }], { ...CAPS, tokenBudget: 10 })
  budget.record('t', '', 'x'.repeat(40), false, 1, true, [])
  assert.equal(budget.done, true) // 10 tokens
})

test('episode: first gold and all gold are tracked separately', () => {
  const ep = new Episode(
    [
      { path: 'f', start: 1, end: 2 },
      { path: 'g', start: 5, end: 5 },
    ],
    CAPS,
  )
  ep.record('t', '', 'abcd', false, 1, true, [{ path: 'f', start: 1, end: 1 }])
  assert.equal(ep.tokensToGold, null) // line 2 of the first range still missing
  ep.record('t', '', 'abcd', false, 1, true, [{ path: 'f', start: 2, end: 3 }])
  assert.equal(ep.tokensToGold, 2)
  assert.equal(ep.callsToGold, 2)
  assert.equal(ep.tokensToAllGold, null)
  ep.record('t', '', 'abcd', false, 1, true, [{ path: 'g', start: 1, end: 9 }])
  assert.equal(ep.tokensToAllGold, 3)
  assert.equal(ep.done, true)
})

test('the miss cost is at least what any episode can spend', () => {
  const m = missCost(CAPS)
  assert.equal(m.calls, CAPS.maxCalls)
  assert.ok(m.tokens >= CAPS.tokenBudget + CAPS.perCallChars / 4)
})

test('readSpanPart reads the lines a targets answer shows and the lines it left', () => {
  assert.deepEqual(readSpanPart(JSON.parse(spanAnswer('src/a.ts', 5, 50, 10))), { start: 5, end: 14, next: { start: 15, end: 50 } })
  assert.deepEqual(readSpanPart(JSON.parse(spanAnswer('src/a.ts', 5, 8))), { start: 5, end: 8 })
  assert.equal(readSpanPart({ targets: [{ lines: [1, 2], error: undefined }, {}] })?.start, 1)
  assert.equal(readSpanPart({ targets: [{ error: { code: 'NOT_FOUND' } }] }), null)
  assert.equal(readSpanPart({ content: 'x' }), null)
})

test('elara: a located hit is read as its span with the grep window, not as a whole file', async () => {
  const calls: string[] = []
  const hits = [{ resourceType: 'symbol', path: 'src/b.ts', startLine: 38, endLine: 45, snippet: 'export function target() {' }]
  const run = await runElara('target', [{ path: 'src/b.ts', start: 40, end: 40 }], fakeElara(hits, calls))
  assert.deepEqual(calls, ['search target', `read_file src/b.ts:${38 - GREP.readBefore}-${45 + GREP.readAfter}`])
  assert.equal(run.episode.callsToGold, 2)
  // Lines 28-60 of a 60-line file, not the file from line 1; the hit and its location are returned for the exactness metric.
  assert.equal(run.episode.seen.size, 33)
  assert.deepEqual(run.hits, [{ path: 'src/b.ts', start: 38, end: 45 }])
  assert.equal(run.abstained, false)
})

test('elara: the lines a span page left are read next; a file whose span shows no gold is then read whole, once', async () => {
  const calls: string[] = []
  const hits = [
    { resourceType: 'symbol', path: 'src/a.ts', startLine: 50, endLine: 52, snippet: 's' },
    { resourceType: 'symbol', path: 'src/a.ts', startLine: 55, endLine: 58, snippet: 's' },
  ]
  // The window 40-82 comes in pages of 20 lines; the gold (line 99) is not in it, so the file is read whole once, and the second hit of that file adds no read.
  const run = await runElara('q', [{ path: 'src/a.ts', start: 99, end: 99 }], fakeElara(hits, calls, 20))
  assert.deepEqual(calls, ['search q', 'read_file src/a.ts:40-82', 'read_file src/a.ts:60-82', 'read_file src/a.ts:80-82', 'read_file src/a.ts'])
  assert.equal(run.episode.callsToGold, 5, 'the whole-file read, the last call, reaches line 99')
})

test('elara: only the first hit is read as a span; a second located hit of a file already read whole adds no read', async () => {
  const calls: string[] = []
  const hits = [
    { resourceType: 'symbol', path: 'src/a.ts', startLine: 50, endLine: 52, snippet: 's' },
    { resourceType: 'symbol', path: 'src/a.ts', startLine: 50, endLine: 51, snippet: 's' },
    { resourceType: 'symbol', path: 'src/b.ts', startLine: 5, endLine: 6, snippet: 's' },
  ]
  await runElara('q', [{ path: 'src/b.ts', start: 40, end: 40 }], fakeElara(hits, calls))
  assert.deepEqual(calls, ['search q', 'read_file src/a.ts:40-82', 'read_file src/a.ts', 'read_file src/b.ts'])
})

test('elara: a span that shows the gold ends the episode without reading the file', async () => {
  const calls: string[] = []
  const hits = [{ resourceType: 'symbol', path: 'src/a.ts', startLine: 50, endLine: 52, snippet: 's' }]
  const run = await runElara('q', [{ path: 'src/a.ts', start: 51, end: 51 }], fakeElara(hits, calls))
  assert.deepEqual(calls, ['search q', 'read_file src/a.ts:40-82'])
  assert.equal(run.episode.callsToGold, 2)
})

test('elara: a hit without a location is still read page by page, and a search that abstains says so', async () => {
  const calls: string[] = []
  const hits = [{ resourceType: 'code', path: 'src/b.ts', snippet: 'y' }]
  const run = await runElara('q', [{ path: 'src/b.ts', start: 40, end: 40 }], fakeElara(hits, calls))
  assert.deepEqual(calls, ['search q', 'read_file src/b.ts'])
  assert.deepEqual(run.hits, [null])
  const none: ElaraTools = { ...fakeElara([], []), async search() { return { text: JSON.stringify({ status: 'ambiguous', results: [{ path: 'src/b.ts', startLine: 1, endLine: 2 }] }), ms: 1, ok: true } } }
  const ambiguous = await runElara('q', [{ path: 'src/b.ts', start: 1, end: 1 }], none)
  assert.equal(ambiguous.abstained, true)
})

test('elara: the route a search took is read from its answer, conceptual when it names none (#1060)', async () => {
  const routed: ElaraTools = {
    ...fakeElara([], []),
    async search() {
      return { text: JSON.stringify({ status: 'ok', route: 'identifier', confidence: 1, results: [{ resourceType: 'symbol', path: 'src/b.ts', startLine: 40, endLine: 41, snippet: 'x' }] }), ms: 1, ok: true }
    },
  }
  assert.equal((await runElara('q', [{ path: 'src/b.ts', start: 40, end: 40 }], routed)).route, 'identifier')
  assert.equal((await runElara('q', [{ path: 'src/b.ts', start: 40, end: 40 }], fakeElara([], []))).route, 'conceptual')
})

test('elara: an answer with hits and no `route` field is conceptual, with no attempted route (#1060: plain conceptual answers omit it)', async () => {
  const plain: ElaraTools = {
    ...fakeElara([], []),
    async search() {
      return { text: JSON.stringify({ status: 'ok', retrieval_mode: 'hybrid', degraded: false, results: [{ resourceType: 'code', path: 'src/b.ts', startLine: 40, endLine: 41, snippet: 'x' }] }), ms: 1, ok: true }
    },
  }
  const run = await runElara('q', [{ path: 'src/b.ts', start: 40, end: 40 }], plain)
  assert.equal(run.route, 'conceptual')
  assert.equal(run.attemptedRoute, undefined)
  assert.equal(run.abstained, false)
  assert.deepEqual(run.ranking, ['src/b.ts'])
})

test('elara: a routed answer that lists several exact answers abstains from naming one (#1060 review)', async () => {
  const several: ElaraTools = {
    ...fakeElara([], []),
    async search() {
      return { text: JSON.stringify({ status: 'ok', route: 'identifier', ambiguous: true, results: [{ resourceType: 'symbol', path: 'a.ts', startLine: 1, endLine: 2, snippet: 'x' }, { resourceType: 'symbol', path: 'b.ts', startLine: 1, endLine: 2, snippet: 'x' }] }), ms: 1, ok: true }
    },
  }
  const run = await runElara('q', [{ path: 'a.ts', start: 1, end: 1 }], several)
  assert.equal(run.abstained, true)
  assert.equal(run.route, 'identifier')
})

test('elara records structural answers and conceptual fallbacks without relabelling a miss', async () => {
  for (const head of [{ route: 'structural' }, { route: 'conceptual', attempted_route: 'identifier', retrieval_mode: 'fallback' }]) {
    const tools: ElaraTools = {
      ...fakeElara([], []),
      async search() {
        return { text: JSON.stringify({ status: 'no_match', ...head, results: [] }), ms: 1, ok: true }
      },
    }
    const run = await runElara('q', [{ path: 'a', start: 1, end: 1 }], tools)
    assert.equal(run.route, head.route)
    assert.equal(run.attemptedRoute, Reflect.get(head, 'attempted_route'))
    assert.equal(run.abstained, true)
  }
})

test('elara: a later search-handle page can supply the gold evidence, with both calls charged', async () => {
  const tools: ElaraTools = {
    ...fakeElara([], []),
    async search(_query, cursor) {
      const text = cursor === undefined
        ? JSON.stringify({ status: 'ok', results: [{ path: 'src/a.ts' }], truncated: { level: 'full', cursor: 'second' } })
        : answer([{ resourceType: 'symbol', path: 'src/b.ts', startLine: 40, endLine: 40, snippet: 'export function target() {' }])
      return { text, ms: 1, ok: true }
    },
  }
  const run = await runElara('target', [{ path: 'src/b.ts', start: 40, end: 40 }], tools)
  assert.equal(run.episode.allGold, true)
  assert.equal(run.episode.callsToGold, 2)
  assert.deepEqual(run.ranking, ['src/a.ts', 'src/b.ts'])
  assert.deepEqual(run.hits[1], { path: 'src/b.ts', start: 40, end: 40 })
})

test('elara: search-handle continuation cannot bypass the episode call cap', async () => {
  const tools: ElaraTools = {
    ...fakeElara([], []),
    async search() {
      return { text: JSON.stringify({ results: [{ path: 'src/a.ts' }], truncated: { level: 'full', cursor: 'second' } }), ms: 1, ok: true }
    },
  }
  const run = await runElara('target', [{ path: 'src/b.ts', start: 40, end: 40 }], tools, { ...CAPS, maxCalls: 1 })
  assert.equal(run.episode.allGold, false)
  assert.equal(run.episode.tokensToGold, null)
  assert.equal(run.episode.trace.length, 1)
})

test('elara: a repeated search cursor fails rather than inventing additional evidence', async () => {
  const tools: ElaraTools = {
    ...fakeElara([], []),
    async search() {
      return { text: JSON.stringify({ results: [], truncated: { level: 'full', cursor: 'same' } }), ms: 1, ok: true }
    },
  }
  await assert.rejects(runElara('target', [{ path: 'src/b.ts', start: 40, end: 40 }], tools), /repeated result-handle cursor/)
})

test('elara: clipped first and continuation search pages cannot credit hidden evidence', async () => {
  const hidden = answer([
    { resourceType: 'code', path: 'padding.ts', snippet: 'x'.repeat(300) },
    { resourceType: 'symbol', path: 'src/b.ts', startLine: 40, endLine: 40, snippet: 'export function target() {' },
  ])
  for (const continuation of [false, true]) {
    const tools: ElaraTools = {
      ...fakeElara([], []),
      async search(_query, cursor) {
        const text = continuation && cursor === undefined
          ? JSON.stringify({ results: [{ path: 'src/a.ts' }], truncated: { cursor: 'second' } })
          : hidden
        return { text, ms: 1, ok: true }
      },
    }
    const run = await runElara('target', [{ path: 'src/b.ts', start: 40, end: 40 }], tools, {
      ...CAPS, perCallChars: 256, maxCalls: continuation ? 2 : 1,
    })
    assert.equal(run.episode.allGold, false)
    assert.equal(run.episode.tokensToGold, null)
    assert.deepEqual(run.ranking, continuation ? ['src/a.ts'] : [])
    assert.deepEqual(run.hits, continuation ? [null] : [])
    assert.equal(run.episode.trace.at(-1)!.truncated, true)
    assert.equal(run.episode.trace.at(-1)!.tokens, 64)
  }
})
