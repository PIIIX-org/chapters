// The two scripted "agents" of the premise benchmark. No language model:
// each policy is a fixed procedure, so a run is deterministic up to the
// index Elara builds. Both stop as soon as every gold range has been in
// their context (an oracle stop, the same for both), or when a cap is hit.
//
//   elara  search(question), following result-handle cursors within the
//          episode caps -> each hit best first: the first hit, when it
//          carries a location, is read as that span first (read_file
//          `targets`, the same window around it the grep agent reads,
//          #1058); then, when the gold is not in it (or the hit has no
//          location), its file is read page by page following its cursor
//   grep   rg --count (files ranked by matching lines) -> rg -n over the
//          top files (first matches of each) -> ranged reads around them
//
// Tools are injected, so the policies are unit-tested with fakes; the
// runner (benchmarks/run.ts) passes MCP calls and real ripgrep.
import { dedupe, estimateTokens, LineSet, type LineRange } from './metrics.ts'

export interface Caps {
  /** Calls per question (the first ranking call included). */
  maxCalls: number
  /** No new call once this many tokens have been received. */
  tokenBudget: number
  /** A response is cut to this many characters (what an agent harness shows). */
  perCallChars: number
  /** Files of the first ranking a policy may open. */
  maxFiles: number
}

export const CAPS: Caps = { maxCalls: 15, tokenBudget: 40_000, perCallChars: 100_000, maxFiles: 10 }

/** What a question costs when its gold is never reached: the most an episode can spend. */
export function missCost(caps: Caps): { tokens: number; calls: number } {
  return { tokens: caps.tokenBudget + Math.ceil(caps.perCallChars / 4), calls: caps.maxCalls }
}

/**
 * Grep policy: files listed by `rg --count`; files and matching lines per
 * file shown by the `rg -n` call; characters per shown line; ranged-read
 * window around a match; ranged reads per file.
 */
export const GREP = { listLines: 50, previewFiles: 10, matchesPerFile: 5, lineChars: 200, readBefore: 10, readAfter: 30, readsPerFile: 2 }

export interface CallTrace {
  tool: string
  arg: string
  tokens: number
  truncated: boolean
  ms: number
  ok: boolean
}

/** Cost and coverage bookkeeping of one policy on one question. */
export class Episode {
  readonly seen = new LineSet()
  readonly trace: CallTrace[] = []
  tokens = 0
  ms = 0
  tokensToGold: number | null = null
  callsToGold: number | null = null
  tokensToAllGold: number | null = null

  readonly gold: readonly LineRange[]
  readonly caps: Caps

  constructor(gold: readonly LineRange[], caps: Caps) {
    this.gold = gold
    this.caps = caps
  }

  /** The part of a response the agent gets to see. */
  clip(text: string): { visible: string; truncated: boolean } {
    return text.length > this.caps.perCallChars
      ? { visible: text.slice(0, this.caps.perCallChars), truncated: true }
      : { visible: text, truncated: false }
  }

  /** Books one call: its visible text, its time and the line ranges it put in context. */
  record(tool: string, arg: string, visible: string, truncated: boolean, ms: number, ok: boolean, ranges: readonly LineRange[]): void {
    const tokens = estimateTokens(visible)
    this.tokens += tokens
    this.ms += ms
    this.trace.push({ tool, arg, tokens, truncated, ms: Math.round(ms), ok })
    for (const r of ranges) this.seen.add(r.path, r.start, r.end)
    if (this.tokensToGold === null && this.gold.some((g) => this.seen.covers(g))) {
      this.tokensToGold = this.tokens
      this.callsToGold = this.trace.length
    }
    if (this.tokensToAllGold === null && this.allGold) this.tokensToAllGold = this.tokens
  }

  get allGold(): boolean {
    return this.gold.every((g) => this.seen.covers(g))
  }

  get done(): boolean {
    return this.allGold || this.trace.length >= this.caps.maxCalls || this.tokens >= this.caps.tokenBudget
  }
}

export interface ToolResponse {
  text: string
  ms: number
  ok: boolean
}

export interface PolicyRun {
  /** Distinct files of the policy's ranking call, best first (at most what the agent saw). */
  ranking: string[]
  /** The location each result of the ranking call returned, in the server's order; null for a result that names none (#1058). */
  hits: Array<LineRange | null>
  /** The search answered `no_match` or `ambiguous` instead of a first hit (#1058). */
  abstained: boolean
  /** The actual search route; a missed lookup stays conceptual. */
  route: 'identifier' | 'path' | 'structural' | 'conceptual'
  attemptedRoute?: 'identifier' | 'path' | 'structural'
  episode: Episode
}

// ---- Elara -----------------------------------------------------------------

export interface ElaraTools {
  /** MCP `search` {query, repositoryId, limit: 10, cursor?}. */
  search(query: string, cursor?: string): Promise<ToolResponse>
  /** MCP `read_file` {repositoryId, path, cursor?}: one page of the file. */
  readFile(path: string, cursor?: string): Promise<ToolResponse>
  /** MCP `read_file` {repositoryId, path, targets: [{lines: "start-end"}]}: those lines of the file (#416). */
  readSpan(path: string, start: number, end: number): Promise<ToolResponse>
}

interface SearchHit {
  path?: unknown
  resourceType?: unknown
  startLine?: unknown
  endLine?: unknown
  snippet?: unknown
  score?: unknown
}

/**
 * The hits of a `search` answer (#441, #442, #458): `results` of the
 * `{status, retrieval_mode, degraded, index?, results, truncated}` envelope,
 * in the server's order (score, then path, then id). Down the budget's
 * ladder a hit is its location string, `path` or `path#La-Lb`; at `counts`
 * and `total` there are no hits to read.
 */
export function searchHits(answer: unknown): SearchHit[] {
  const results: unknown = answer && typeof answer === 'object' ? Reflect.get(answer, 'results') : undefined
  if (!Array.isArray(results)) return []
  return results.flatMap((hit: unknown): SearchHit[] => {
    if (typeof hit === 'string') {
      const at = /#L(\d+)(?:-L(\d+))?$/.exec(hit)
      return [{ path: hit.replace(/#L\d+(-L\d+)?$/, ''), ...(at ? { startLine: Number(at[1]), endLine: Number(at[2] ?? at[1]) } : {}) }]
    }
    return hit && typeof hit === 'object' ? [hit as SearchHit] : []
  })
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** The location a search hit returns: its path and line range, whatever it is (a symbol, a block); null when it names no lines. */
export function hitLocation(hit: SearchHit): LineRange | null {
  if (typeof hit.path !== 'string' || typeof hit.startLine !== 'number' || typeof hit.endLine !== 'number') return null
  return hit.endLine >= hit.startLine && hit.startLine >= 1 ? { path: hit.path, start: hit.startLine, end: hit.endLine } : null
}

/** The envelope's `status` of a search answer, when it has one. */
function searchStatus(answer: unknown): unknown {
  return answer && typeof answer === 'object' ? Reflect.get(answer, 'status') : undefined
}

/**
 * Lines a search hit shows: a symbol hit carries its line range and the
 * first lines of its code as the snippet. Code (file) hits carry a keyword
 * headline with no line numbers, so they show no addressable line.
 */
function symbolLines(hit: SearchHit): LineRange | null {
  if (hit.resourceType !== 'symbol' || typeof hit.path !== 'string') return null
  if (typeof hit.startLine !== 'number' || typeof hit.endLine !== 'number' || typeof hit.snippet !== 'string') return null
  const shown = hit.snippet.split('\n').length
  return { path: hit.path, start: hit.startLine, end: Math.min(hit.endLine, hit.startLine + shown - 1) }
}

/**
 * How many lines of `content` a `read_file` response cut at `visibleChars`
 * still shows in full. The response is compact JSON, so the content starts
 * after `"content":"` and every character is JSON-escaped.
 */
export function visibleContentLines(response: string, content: string, visibleChars: number): number {
  const at = response.indexOf('"content":"')
  if (at < 0) return 0
  let offset = at + '"content":"'.length
  let lines = 0
  for (const line of content.split('\n')) {
    offset += JSON.stringify(line).length - 2 + 2 // escaped line + the escaped "\n"
    if (offset > visibleChars) break
    lines++
  }
  return lines
}

/**
 * One `read_file` page (#420, #422): its content, the file line it starts
 * at (`lines[0]` when the file is paged), the lines it completes (a line
 * split across pages counts on the page where it ends) and the cursor of
 * the next page, if any.
 */
export function readFilePage(json: unknown): { content: string; first: number; lines: number; cursor?: string } | null {
  if (!json || typeof json !== 'object') return null
  const content: unknown = Reflect.get(json, 'content')
  if (typeof content !== 'string') return null
  const range: unknown = Reflect.get(json, 'lines')
  const first = Array.isArray(range) && typeof range[0] === 'number' ? range[0] : 1
  const truncated: unknown = Reflect.get(json, 'truncated')
  const next: unknown = truncated && typeof truncated === 'object' ? Reflect.get(truncated, 'cursor') : undefined
  const cursor = typeof next === 'string' ? next : undefined
  const newlines = content.split('\n').length - 1
  const last = cursor === undefined && content !== '' && !content.endsWith('\n') ? 1 : 0
  return { content, first, lines: newlines + last, ...(cursor === undefined ? {} : { cursor }) }
}

/** The part of a `read_file` `targets` answer: the lines it shows and the lines a page left (`next: "c-d"`). */
export function readSpanPart(json: unknown): { start: number; end: number; next?: { start: number; end: number } } | null {
  const targets: unknown = json && typeof json === 'object' ? Reflect.get(json, 'targets') : undefined
  const part: unknown = Array.isArray(targets) ? targets[0] : undefined
  if (!part || typeof part !== 'object') return null
  const lines: unknown = Reflect.get(part, 'lines')
  if (!Array.isArray(lines) || typeof lines[0] !== 'number' || typeof lines[1] !== 'number' || lines[1] < lines[0]) return null
  const more = /^(\d+)-(\d+)$/.exec(String(Reflect.get(part, 'next') ?? ''))
  return { start: lines[0], end: lines[1], ...(more ? { next: { start: Number(more[1]), end: Number(more[2]) } } : {}) }
}

export async function runElara(question: string, gold: readonly LineRange[], tools: ElaraTools, caps: Caps = CAPS): Promise<PolicyRun> {
  const ep = new Episode(gold, caps)
  const hits: SearchHit[] = []
  let parsed: unknown
  let searchCursor: string | undefined
  const searchCursors = new Set<string>()
  do {
    const res = await tools.search(question, searchCursor)
    const { visible, truncated } = ep.clip(res.text)
    const current = res.ok && !truncated ? parseJson(visible) : undefined
    if (searchCursor === undefined) parsed = current
    const pageHits = searchHits(current)
    hits.push(...pageHits)
    const ranges = pageHits.map(symbolLines).filter((r): r is LineRange => r !== null)
    ep.record('search', question, visible, truncated, res.ms, res.ok, ranges)
    const cut: unknown = current && typeof current === 'object' ? Reflect.get(current, 'truncated') : undefined
    const next: unknown = cut && typeof cut === 'object' ? Reflect.get(cut, 'cursor') : undefined
    searchCursor = res.ok && !truncated && !ep.done && typeof next === 'string' && next.length > 0 ? next : undefined
    if (searchCursor !== undefined) {
      if (searchCursors.has(searchCursor)) throw new Error('search returned a repeated result-handle cursor')
      searchCursors.add(searchCursor)
    }
  } while (searchCursor !== undefined)
  const ranking = dedupe(hits.map((h) => h.path).filter((p): p is string => typeof p === 'string'))
  const located = hits.map(hitLocation)
  const status = searchStatus(parsed)
  const named = parsed && typeof parsed === 'object' ? Reflect.get(parsed, 'route') : undefined
  const attempted = parsed && typeof parsed === 'object' ? Reflect.get(parsed, 'attempted_route') : undefined
  const run = { ranking, hits: located, abstained: status === 'no_match' || status === 'ambiguous' || Reflect.get(parsed ?? {}, 'ambiguous') === true, route: named === 'identifier' || named === 'path' || named === 'structural' ? named : ('conceptual' as const), ...(attempted === 'identifier' || attempted === 'path' || attempted === 'structural' ? { attemptedRoute: attempted } : {}), episode: ep }

  // Each hit, best first, up to the file cap: the first hit, when it is located, is read as its span first; a file whose span shows no gold, and every other hit, is read page by page.
  const paged = new Set<string>()
  const files = new Set<string>()
  for (const [i, hit] of hits.entries()) {
    const path = hit.path
    if (typeof path !== 'string' || ep.done || paged.has(path) || (!files.has(path) && files.size >= caps.maxFiles)) continue
    files.add(path)
    // Only the first hit is read as a span: each span read is a call, and a wrong one is a call the file read then repeats (the call cap is 15).
    const span = located[i]
    if (i === 0 && span !== null && span !== undefined) {
      // The same window around the evidence the grep agent reads; the lines a page of it left follow. Lines already in context are not asked for again: the window shrinks to its first and last new line.
      const want: { start: number; end: number } | undefined = { start: Math.max(1, span.start - GREP.readBefore), end: span.end + GREP.readAfter }
      while (want.start <= want.end && ep.seen.has(path, want.start)) want.start++
      while (want.end >= want.start && ep.seen.has(path, want.end)) want.end--
      let next: { start: number; end: number } | undefined = want.start <= want.end ? want : undefined
      while (next && !ep.done) {
        const read = await tools.readSpan(path, next.start, next.end)
        const cut = ep.clip(read.text)
        const part = read.ok && !cut.truncated ? readSpanPart(parseJson(read.text)) : null
        ep.record('read_file', `${path}:${next.start}-${next.end}`, cut.visible, cut.truncated, read.ms, read.ok, part ? [{ path, start: part.start, end: part.end }] : [])
        next = part?.next
      }
    }
    // A long file comes in pages (#420): follow `truncated.cursor` until the gold is seen or the file ends.
    paged.add(path)
    let cursor: string | undefined
    do {
      if (ep.done) break
      const file = await tools.readFile(path, cursor)
      const cut = ep.clip(file.text)
      const page = readFilePage(file.ok ? parseJson(file.text) : undefined)
      const lines = page ? (cut.truncated ? visibleContentLines(file.text, page.content, caps.perCallChars) : page.lines) : 0
      ep.record('read_file', path, cut.visible, cut.truncated, file.ms, file.ok, page && lines > 0 ? [{ path, start: page.first, end: page.first + lines - 1 }] : [])
      cursor = cut.truncated ? undefined : page?.cursor
    } while (cursor)
  }
  return run
}

// ---- grep ------------------------------------------------------------------

export interface GrepTools {
  /** Files with matching lines and their counts (`rg --count`), any order. */
  count(patterns: readonly string[]): Promise<{ files: Array<{ path: string; count: number }>; ms: number }>
  /** The first `perFile` matching lines of each file (`rg -n -m <perFile> ... -- <paths>`), ascending per file. */
  matches(
    patterns: readonly string[],
    paths: readonly string[],
    perFile: number,
  ): Promise<{ byPath: Map<string, Array<{ line: number; text: string }>>; ms: number }>
  /** Lines start..end of a file (clamped to its length), like an agent's ranged read. */
  read(path: string, start: number, end: number): Promise<{ lines: string[]; start: number; ms: number }>
}

export async function runGrep(keywords: readonly string[], gold: readonly LineRange[], tools: GrepTools, caps: Caps = CAPS): Promise<PolicyRun> {
  const ep = new Episode(gold, caps)
  const flags = keywords.map((k) => `-e ${JSON.stringify(k)}`).join(' ')

  // 1. rg -c -i <patterns> | sort -t: -k2 -rn | head -50: files by matching lines.
  const counted = await tools.count(keywords)
  const listed = [...counted.files].sort((a, b) => b.count - a.count || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const shown = listed.slice(0, GREP.listLines)
  const list = ep.clip(shown.map((f) => `${f.path}:${f.count}`).join('\n'))
  ep.record('rg --count', flags, list.visible, list.truncated, counted.ms, true, [])
  const ranking = shown.map((f) => f.path)
  if (ranking.length === 0 || ep.done) return { ranking, hits: [], abstained: false, route: 'conceptual' as const, episode: ep }

  // 2. rg -n -i -m 5 <patterns> -- <top files>: where in each file, shown in ranking order.
  const top = ranking.slice(0, Math.min(GREP.previewFiles, caps.maxFiles))
  const found = await tools.matches(keywords, top, GREP.matchesPerFile)
  const preview = top.flatMap((path) => (found.byPath.get(path) ?? []).slice(0, GREP.matchesPerFile).map((m) => ({ path, ...m })))
  const previewText = preview
    .map((m) => `${m.path}:${m.line}:${m.text.length > GREP.lineChars ? `${m.text.slice(0, GREP.lineChars)} [...]` : m.text}`)
    .join('\n')
  const cut = ep.clip(previewText)
  ep.record('rg -n', `-m ${GREP.matchesPerFile} ${flags} -- ${top.length} files`, cut.visible, cut.truncated, found.ms, true, preview.map((m) => ({ path: m.path, start: m.line, end: m.line })))

  // 3. Ranged reads around those matches, best file first, skipping matches an earlier read showed.
  for (const path of top) {
    const windows: LineRange[] = []
    for (const m of preview) {
      if (ep.done || windows.length >= GREP.readsPerFile) break
      if (m.path !== path || windows.some((w) => m.line >= w.start && m.line <= w.end)) continue
      const r = await tools.read(path, Math.max(1, m.line - GREP.readBefore), m.line + GREP.readAfter)
      const window = { path, start: r.start, end: r.start + r.lines.length - 1 }
      const rc = ep.clip(r.lines.map((l, i) => `${r.start + i}\t${l}`).join('\n'))
      ep.record('read', `${path}:${window.start}-${window.end}`, rc.visible, rc.truncated, r.ms, true, r.lines.length > 0 ? [window] : [])
      windows.push(window)
    }
    if (ep.done) break
  }
  return { ranking, hits: [], abstained: false, route: 'conceptual' as const, episode: ep }
}
