import { createHash } from 'node:crypto'
import { extractWikilinkLocations, serializeNote } from '../../server/src/notes/okf.ts'
import { canonicalJson } from './obligation-accounting.ts'
import type { CitationEvidence, Closure, CodeIdentity, Declaration, EvidenceScore, EvidenceState, ExpectedCase, FullCodeIdentity, FullNoteIdentity, JsonValue, NoteIdentity, Observation, ObservedCodeFile, ObservedFacts, ObservedNote, PublicCase, QuestionScope, ReferenceEvidence, ResponseView } from './obligation-types.ts'

type Obj = { [key: string]: JsonValue }
type Chain = { cursor: string | null; request: string; revision: string; version: string; chunks: string[]; started: boolean; done: boolean; line: number; lineStart: boolean }
type Internal = { files: Map<string, Chain>; notes: Map<string, Chain>; targetSpan: [number, number] | null; cursors: Set<string> }
const internal = new WeakMap<EvidenceState, Internal>()
const obj = (v: unknown): Obj | null => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Obj : null
const str = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined
const num = (v: unknown): number | undefined => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const hash = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const uuid = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)
const key = (...v: unknown[]) => JSON.stringify(v)
const loc = (v: unknown): { path: string; start: number; end: number } | null => {
  if (typeof v !== 'string') return null
  const m = /^(.*?)(?:#L(\d+)(?:-L(\d+))?|:(\d+))$/.exec(v)
  if (!m || !m[1]) return null
  const start = Number(m[2] ?? m[4]); const end = Number(m[3] ?? start)
  return Number.isSafeInteger(start) && start > 0 && Number.isSafeInteger(end) && end >= start ? { path: m[1], start, end } : null
}
const requestKey = (o: Observation) => { const args = { ...o.request.arguments }; delete args.cursor; return canonicalJson({ name: o.request.name, arguments: args }) }

// The first MCP text block is JSON; subsequent text blocks are joined with LF by Episode.
function parseVisible(text: string): { envelope: Obj; tail: string | null } | null {
  let depth = 0; let quoted = false; let escaped = false; let start = -1
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (start < 0) { if (/\s/.test(c)) continue; if (c !== '{') return null; start = i }
    if (quoted) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') quoted = false; continue }
    if (c === '"') quoted = true
    else if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') {
      if (--depth === 0) {
        try { const envelope = obj(JSON.parse(text.slice(start, i + 1))); if (!envelope) return null; const rest = text.slice(i + 1); if (rest && !rest.startsWith('\n')) return null; return { envelope, tail: rest ? rest.slice(1) : null } } catch { return null }
      }
    }
  }
  return null
}
function closure(e: Obj, section: string): Closure {
  if (!Array.isArray(e[section])) return 'unknown'
  if (e.truncated === false) return 'complete'
  const t = obj(e.truncated); if (!t) return 'unknown'
  const shown = obj(t.shown)?.[section]; const total = obj(t.total)?.[section]; const dropped = obj(t.dropped)?.[section]
  if (typeof shown !== 'number' || typeof total !== 'number' || typeof dropped !== 'number') return 'unknown'
  if (dropped !== 0 || shown !== total) return 'incomplete'
  const sourceLimited = ['definitionOverflow', 'unavailableDefinitions', 'callOverflow', 'testOverflow', 'siteBudget', 'unavailableSites', 'citationOverflow', 'unavailableCitations', 'unlocatedCitations', 'citationBudget', 'unavailableAliases'].some((flag) => !!e[flag])
  return e.refs === 'explain' && t.level === 'full' && !sourceLimited ? 'unknown' : 'complete'
}
function codeSource(state: EvidenceState, v: unknown, path?: string): CodeIdentity | undefined {
  const x = obj(v); if (!x || typeof x.repositoryId !== 'string' || typeof x.path !== 'string' || x.repositoryId !== state.scope.repositoryId || (path && x.path !== path)) return undefined
  if (x.tree !== undefined && x.tree !== state.scope.indexedTree) return undefined
  return { repositoryId: x.repositoryId, path: x.path, ...(hash(x.sha256) ? { sha256: x.sha256 } : {}), tree: state.scope.indexedTree }
}
function noteSource(state: EvidenceState, v: unknown, path?: string): NoteIdentity | undefined {
  const x = obj(v); if (!x || x.vaultId !== state.scope.vaultId || typeof x.path !== 'string' || (path && x.path !== path)) return undefined
  return { vaultId: state.scope.vaultId, path: x.path, ...(uuid(x.id) ? { id: x.id } : {}), ...(typeof x.seq === 'string' && /^\d+$/.test(x.seq) ? { seq: x.seq } : {}), ...(hash(x.sha256) ? { sha256: x.sha256 } : {}), ...(x.format === 'okf-render-v1' ? { format: 'okf-render-v1' as const } : {}) }
}
function file(state: EvidenceState, path: string): ObservedCodeFile {
  let f = state.files.get(path)
  if (!f) { f = { path, outlineAttempted: false, outlineComplete: false, bodyAttempted: false, bodyStarted: false, bodyComplete: false, bodyChunks: [], lines: new Map() }; state.files.set(path, f) }
  return f
}
function note(state: EvidenceState, path: string): ObservedNote {
  let n = state.notes.get(path)
  if (!n) { n = { path, source: { vaultId: state.scope.vaultId, path }, bodyChunks: [], bodyComplete: false }; state.notes.set(path, n) }
  return n
}
function mergeCode(state: EvidenceState, source: CodeIdentity | undefined): void {
  if (!source) return
  const f = file(state, source.path)
  if (f.source?.sha256 && source.sha256 && f.source.sha256 !== source.sha256) { state.fatal = 'conflicting code source'; return }
  f.source = { ...f.source, ...source, sha256: source.sha256 ?? f.source?.sha256 }
}
function mergeNote(state: EvidenceState, source: NoteIdentity | undefined): void {
  if (!source) return
  const n = note(state, source.path)
  for (const k of ['id', 'seq', 'sha256', 'format'] as const) if (n.source[k] && source[k] && n.source[k] !== source[k]) { state.fatal = 'conflicting note source'; return }
  n.source = { ...n.source, ...source }
}
function addDeclaration(state: EvidenceState, v: unknown, view: ResponseView): void {
  const x = obj(v); if (!x) return
  const where = loc(x.at) ?? (str(x.path) && num(x.line) ? { path: x.path as string, start: x.line as number, end: x.line as number } : null)
  const name = str(x.name) ?? str(x.symbol); if (!where || !name) return
  const target = state.task.inputTarget.query
  if (state.task.family === 'symbol' && name !== target && !name.endsWith(`.${target}`)) return
  if (state.task.family === 'range') { const r = loc(target); if (!r || r.path !== where.path || where.start > r.end || where.end < r.start) return }
  if (x.source && !codeSource(state, x.source, where.path)) state.fatal = 'invalid declaration source'
  file(state, where.path)
  const source = codeSource(state, x.source, where.path); mergeCode(state, source)
  const id = key(where.path, where.start, name)
  const old = state.declarations.get(id)
  const end = loc(x.at) || Array.isArray(x.lines) ? where.end : undefined
  const d: Declaration = { key: id, name, path: where.path, startLine: where.start, ...(end !== undefined ? { endLine: end } : {}), ...(str(x.kind) ? { kind: x.kind as string } : {}), ...(source ? { source } : {}) }
  if (old?.endLine && d.endLine && old.endLine !== d.endLine) { state.fatal = 'conflicting declaration span'; return }
  state.declarations.set(id, { ...old, ...d, kind: d.kind ?? old?.kind, endLine: d.endLine ?? old?.endLine, source: d.source ?? old?.source }); view.declarationKeys.push(id)
}
function addReference(state: EvidenceState, v: unknown, role: 'callers' | 'tests', callee: string | undefined, view: ResponseView): void {
  const x: Obj | null = typeof v === 'string' ? { at: v } : obj(v); if (!x) return
  const p = loc(x.at); if (!p) return
  if (x.source && !codeSource(state, x.source, p.path)) state.fatal = 'invalid reference source'
  if (x.kind !== undefined && x.kind !== (role === 'callers' ? 'call' : 'test')) return
  const source = codeSource(state, x.source, p.path); mergeCode(state, source)
  const column = num(x.col); const context = str(x.context)
  const id = key(role, p.path, p.start, column ?? null, callee ?? null)
  const r: ReferenceEvidence = { key: id, role, path: p.path, line: p.start, ...(column ? { column } : {}), ...(callee ? { callee } : {}), ...(context ? { context } : {}), ...(source ? { source } : {}) }
  state.references.set(id, r); file(state, p.path); view.referenceKeys.push(id)
}
function addCitation(state: EvidenceState, sourcePath: string, targetKind: 'code' | 'note', targetPath: string, line?: number, source?: NoteIdentity): void {
  const id = key(sourcePath, targetKind, targetPath)
  const c: CitationEvidence = { key: id, sourcePath, targetKind, targetPath, ...(line ? { canonicalLine: line } : {}), ...(source ? { source } : {}) }
  const old = state.citations.get(id)
  const canonicalLine = old?.canonicalLine && c.canonicalLine ? Math.min(old.canonicalLine, c.canonicalLine) : c.canonicalLine ?? old?.canonicalLine
  state.citations.set(id, { ...old, ...c, canonicalLine, source: c.source ?? old?.source })
  state.noteCandidates.add(sourcePath); mergeNote(state, source)
}
function sectionDone(e: Obj, section: string): boolean {
  if (e.truncated === false) return true
  const t = obj(e.truncated); if (!t) return false
  const shown = obj(t.shown)?.[section]; const total = obj(t.total)?.[section]; const dropped = obj(t.dropped)?.[section]
  return typeof shown === 'number' && typeof total === 'number' && shown === total && dropped === 0
}
function appendPage(state: EvidenceState, map: Map<string, Chain>, path: string, o: Observation, e: Obj, chunk: string | undefined, revision: string, version: string, allowStart: boolean, section: string): Chain | null {
  const incoming = str(o.request.arguments.cursor); let chain = map.get(path)
  if (incoming) {
    const previous = state.responses[state.responses.length - 2]
    if (!previous || previous.cursor !== incoming || requestKey({ ...o, request: previous.request }) !== requestKey(o)) { state.fatal = 'unexpected continuation'; return null }
  }
  if (!incoming) {
    if (!allowStart || chunk === undefined) return null
    chain = { cursor: null, request: requestKey(o), revision, version, chunks: [], started: true, done: false, line: 1, lineStart: true }; map.set(path, chain)
  } else if (!chain) {
    // An outline cursor can reach the first body page; the visible page must start at line 1.
    const lines = e.lines
    const previous = state.responses[state.responses.length - 2]?.envelope
    if (!allowStart || o.request.name !== 'read_file' || o.request.arguments.outline !== true || !Array.isArray(previous?.outline) || previous?.content !== undefined || chunk === undefined || (Array.isArray(lines) && lines[0] !== 1)) return null
    chain = { cursor: null, request: requestKey(o), revision, version, chunks: [], started: true, done: false, line: 1, lineStart: true }; map.set(path, chain)
  } else if (chain.done) return chain
  if (chain.request !== requestKey(o) || chain.revision !== revision || chain.version !== version || (incoming && chain.cursor !== null && incoming !== chain.cursor)) { state.fatal = 'incoherent page chain'; return null }
  if (chunk === undefined) { state.fatal = 'missing page content'; return null }
  chain.chunks.push(chunk); chain.done = sectionDone(e, section); chain.cursor = str(obj(e.truncated)?.cursor) ?? null
  if (!chain.done && !chain.cursor) state.fatal = 'incomplete content without cursor'
  return chain
}
function installLines(f: ObservedCodeFile, text: string): void {
  if (text === '') return
  const lines = text.split('\n'); if (text.endsWith('\n')) lines.pop()
  lines.forEach((line, i) => f.lines.set(i + 1, line.endsWith('\r') ? line.slice(0, -1) : line))
}
function creditBodyPage(chain: Chain, path: string, text: string, view: ResponseView): void {
  const start = chain.line
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') chain.line++
  const endsLine = text.endsWith('\n')
  const end = chain.line - 1 + (chain.done && !endsLine && (text.length > 0 || !chain.lineStart) ? 1 : 0)
  if (start <= end) view.visibleRanges.push({ path, start, end })
  chain.lineStart = text.length ? endsLine : chain.lineStart
}
export function createEvidenceState(task: PublicCase, scope: QuestionScope): EvidenceState {
  const state: EvidenceState = { task, scope, declarations: new Map(), references: new Map(), citations: new Map(), notes: new Map(), files: new Map(), noteCandidates: new Set(), responses: [], fatal: null }
  internal.set(state, { files: new Map(), notes: new Map(), targetSpan: null, cursors: new Set() }); return state
}
export function observeEvidence(state: EvidenceState, observation: Observation): ResponseView {
  const view: ResponseView = { request: observation.request, envelope: null, cursor: null, closure: {}, declarationKeys: [], referenceKeys: [], notePaths: [], visibleRanges: [], ambiguous: false }
  state.responses.push(view)
  if (state.fatal) return view
  if (!observation.ok || observation.clipped || observation.visible.length > 100000) { state.fatal = observation.clipped ? 'clipped response' : 'tool error'; return view }
  const parsed = parseVisible(observation.visible); if (!parsed) { state.fatal = 'unparseable response'; return view }
  const e = parsed.envelope; view.envelope = e
  const t = obj(e.truncated); view.cursor = str(t?.cursor) ?? null
  const meta = internal.get(state)!
  if (view.cursor) { const cursorKey = key(requestKey(observation), view.cursor); if (meta.cursors.has(cursorKey)) { state.fatal = 'repeated cursor'; return view } meta.cursors.add(cursorKey) }
  if (e.error || e.fold_error || e.index || e.unchanged) { state.fatal = 'unusable response'; return view }
  if (Array.isArray(e.candidates)) { view.ambiguous = true; return view }
  const args = observation.request.arguments; const tool = observation.request.name
  if (args.cursor) {
    const previous = state.responses[state.responses.length - 2]
    if (!previous || previous.cursor !== args.cursor || requestKey({ ...observation, request: previous.request }) !== requestKey(observation)) { state.fatal = 'unexpected continuation'; return view }
  }
  if (tool === 'find_symbols') {
    const isCompound = args.refs === 'explain'
    if (state.task.family !== 'note') {
      const rangeSource = obj(e.range)?.source
      if (rangeSource) { const source = codeSource(state, rangeSource); if (!source) state.fatal = 'invalid range source'; else mergeCode(state, source) }
      addDeclaration(state, e.symbol, view)
      if (Array.isArray(e.definitions)) for (const d of e.definitions) addDeclaration(state, d, view)
      const query = str(args.query); const bound = !isCompound || state.task.family === 'symbol' ? query : undefined
      for (const role of ['callers', 'tests'] as const) {
        const section = isCompound ? role : args.refs === role ? 'results' : null
        if (!section) continue
        if (Array.isArray(e[section])) for (const r of e[section] as JsonValue[]) addReference(state, r, role, bound, view)
        let c = closure(e, section)
        if (e[`${role === 'callers' ? 'call' : 'test'}Overflow`] || e.siteBudget || e.unavailableSites || e.definitionOverflow || e.unavailableDefinitions) c = 'incomplete'
        view.closure[role] = c
      }
      if (isCompound && state.task.family === 'range') view.closure.definitions = e.definitionOverflow || e.unavailableDefinitions ? 'incomplete' : closure(e, 'definitions')
      else if (isCompound && state.task.family === 'symbol') view.closure.definitions = obj(e.symbol) ? 'complete' : 'unknown'
    } else {
      const x = obj(e.note); const p = loc(x?.at); const source = noteSource(state, x?.source, p?.path)
      if (x?.source && !source) state.fatal = 'invalid note source'
      if (p && p.path === state.task.inputTarget.query) { meta.targetSpan = [p.start, p.end]; mergeNote(state, source); state.noteCandidates.add(p.path) }
    }
    if (isCompound) {
      const target = state.task.family === 'note' ? state.task.inputTarget.query : (obj(e.range) ?? obj(e.symbol))?.source
      const targetPath = typeof target === 'string' ? target : str(obj(target)?.path)
      if (Array.isArray(e.cites)) for (const row of e.cites) { const x = obj(row); const p = loc(x?.at); if (p && targetPath) { const source = noteSource(state, x?.source, p.path); if (x?.source && !source) state.fatal = 'invalid citation source'; else addCitation(state, p.path, state.task.family === 'note' ? 'note' : 'code', targetPath, p.start, source) } }
      view.closure.cites = e.citationOverflow || e.unavailableCitations || e.unlocatedCitations || e.citationBudget || e.unavailableAliases ? 'incomplete' : closure(e, 'cites')
      if (state.task.family === 'note') view.closure.backlinks = view.closure.cites
    }
  } else if (tool === 'read_file') {
    const path = str(e.path); if (!path || path !== args.path || args.repositoryId !== state.scope.repositoryId) { state.fatal = 'file path mismatch'; return view }
    const f = file(state, path); const revision = str(e.hash); const version = canonicalJson({ commit: e.commit ?? null, tree: e.tree ?? null })
    if (f.revision && (f.revision !== revision || canonicalJson(f.version) !== version)) { state.fatal = 'incoherent file revision'; return view }
    if (!revision || !/^[a-f0-9]{16}$/.test(revision) || (e.commit !== undefined && e.commit !== state.scope.indexedTree) || (e.tree !== undefined && e.tree !== state.scope.indexedTree)) { state.fatal = 'invalid file revision'; return view }
    if (f.source?.sha256 && !f.source.sha256.startsWith(revision)) { state.fatal = 'file revision disagrees with source'; return view }
    f.revision = revision; f.version = { commit: e.commit ?? null, tree: e.tree ?? null }
    if (args.outline === true) {
      f.outlineAttempted = true
      if (Array.isArray(e.outline)) for (const entry of e.outline) { const x = obj(entry); const lines = x?.lines; if (x && Array.isArray(lines) && num(lines[0]) && num(lines[1])) addDeclaration(state, { ...x, path, line: lines[0], at: `${path}#L${lines[0]}-L${lines[1]}` }, view) }
      view.closure.outline = closure(e, 'outline'); f.outlineComplete ||= view.closure.outline === 'complete'
    }
    if (Array.isArray(e.targets)) for (const part of e.targets) {
      const x = obj(part); if (!x || x.error) { state.fatal = 'invalid file target'; continue }
      const lines = x.lines
      if (typeof x.text !== 'string' || !Array.isArray(lines) || !num(lines[0]) || !num(lines[1])) continue
      const rows = x.text.split('\n'); if (x.text.endsWith('\n')) rows.pop()
      if (rows.length !== Number(lines[1]) - Number(lines[0]) + 1) continue
      const prior = state.responses[state.responses.length - 2]?.envelope?.targets
      const preceding = Array.isArray(prior) ? prior.map(obj).find((p) => typeof p?.next === 'string' && Number(p.next.split('-')[0]) === Number(lines[0])) : undefined
      const wholeStart = !args.cursor || (!!preceding && (preceding.text === undefined || (typeof preceding.text === 'string' && preceding.text.endsWith('\n'))))
      const from = wholeStart ? 0 : 1
      const to = rows.length - (x.next && !x.text.endsWith('\n') ? 1 : 0)
      for (let i = from; i < to; i++) { const line = rows[i]!; f.lines.set(Number(lines[0]) + i, line.endsWith('\r') ? line.slice(0, -1) : line) }
      if (from < to) view.visibleRanges.push({ path, start: Number(lines[0]) + from, end: Number(lines[0]) + to - 1 })
    }
    if (!args.targets && typeof e.content === 'string') {
      f.bodyAttempted = true
      const priorChunks = args.cursor ? meta.files.get(path)?.chunks.length ?? 0 : 0
      const c = appendPage(state, meta.files, path, observation, e, e.content, revision, version, args.outline !== true || !!args.cursor, 'content')
      if (c) { f.bodyStarted = c.started; f.bodyChunks = c.chunks; if (c.done) { const content = c.chunks.join(''); const digest = sha(content); if (!digest.startsWith(revision) || (f.source?.sha256 && f.source.sha256 !== digest)) state.fatal = 'file hash mismatch'; else { f.content = content; f.bodyComplete = true; f.source = { repositoryId: state.scope.repositoryId, path, sha256: digest, tree: state.scope.indexedTree }; installLines(f, content) } } if (!state.fatal && c.chunks.length > priorChunks) creditBodyPage(c, path, e.content, view) }
      view.closure.content = c?.done ? 'complete' : 'incomplete'
    } else if (!args.targets && args.outline !== true) { f.bodyAttempted = true; view.closure.content = f.bodyComplete ? 'complete' : 'incomplete' }
  } else if (tool === 'read_note') {
    const path = str(e.path); if (!path || path !== args.path || args.vaultId !== state.scope.vaultId) { state.fatal = 'note path mismatch'; return view }
    const rev = typeof e.rev === 'number' && Number.isSafeInteger(e.rev) && e.rev >= 0 ? String(e.rev) : typeof e.rev === 'string' && /^\d+$/.test(e.rev) ? e.rev : undefined
    const frontmatter = obj(e.frontmatter); const bodyRef = obj(e.body)
    if (!rev || !frontmatter || bodyRef?.in !== 'content[1]' || parsed.tail === null || e.indexed === false) { state.fatal = 'unusable note body'; return view }
    const n = note(state, path); if (path === state.task.inputTarget.query) state.noteCandidates.add(path); mergeNote(state, { vaultId: state.scope.vaultId, path, seq: rev })
    const c = appendPage(state, meta.notes, path, observation, e, parsed.tail, rev, canonicalJson(frontmatter), true, 'body')
    if (c) { n.frontmatter = frontmatter; n.bodyChunks = c.chunks; if (c.done) { n.body = c.chunks.join(''); n.bodyComplete = true; n.canonical = serializeNote({ frontmatter: frontmatter as Parameters<typeof serializeNote>[0]['frontmatter'], body: n.body }); const digest = sha(n.canonical); if (n.source.sha256 && n.source.sha256 !== digest) state.fatal = 'note hash mismatch'; else n.source = { ...n.source, sha256: digest, format: 'okf-render-v1' } } }
    view.closure.content = c?.done ? 'complete' : 'incomplete'
  } else if (tool === 'graph') {
    if (args.vaultId !== state.scope.vaultId) { state.fatal = 'graph scope mismatch'; return view }
    const nodes = [e.center, ...(Array.isArray(e.nodes) ? e.nodes : [])]
    for (const v of nodes) { const x = obj(v); if (x && typeof x.path === 'string' && uuid(x.id)) { mergeNote(state, { vaultId: state.scope.vaultId, path: x.path, id: x.id }); if (x.path === state.task.inputTarget.query) state.noteCandidates.add(x.path); view.notePaths.push(x.path) } }
    if (args.neighborsOf && Array.isArray(e.backlinks)) {
      for (const b of e.backlinks) { const x = obj(b); const p = loc(typeof b === 'string' ? b : x?.location); if (p) addCitation(state, p.path, 'note', state.task.inputTarget.query, p.start) }
      view.closure.backlinks = Array.isArray(e.cappedGroups) && e.cappedGroups.length ? 'incomplete' : closure(e, 'backlinks')
    } else view.closure.identities = closure(e, 'nodes')
  } else if (tool === 'grep') {
    if (args.vaultId !== state.scope.vaultId) { state.fatal = 'grep scope mismatch'; return view }
    if (Array.isArray(e.hits)) for (const hit of e.hits) { const x = obj(hit); const p = typeof hit === 'string' ? loc(hit)?.path : str(x?.path); if (p) { state.noteCandidates.add(p); view.notePaths.push(p) } }
    view.closure.cites = Array.isArray(e.hits) && e.hits.some((h) => !!obj(h)?.capped) ? 'incomplete' : closure(e, 'hits')
  }
  return view
}
function fullCode(source: CodeIdentity | undefined): source is FullCodeIdentity { return !!source && hash(source.sha256) && (typeof source.tree === 'string' || source.tree === null) }
function fullNote(source: NoteIdentity | undefined): source is FullNoteIdentity { return !!source && uuid(source.id) && typeof source.seq === 'string' && /^\d+$/.test(source.seq) && hash(source.sha256) && source.format === 'okf-render-v1' }
function tokenColumn(line: string, name: string): number | undefined {
  const bare = name.slice(name.lastIndexOf('.') + 1); const re = new RegExp(`(?<![\\w$])${bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])\\s*\\(`, 'g'); const matches = [...line.matchAll(re)]
  return matches.length === 1 ? Buffer.byteLength(line.slice(0, matches[0]!.index), 'utf8') + 1 : undefined
}
function referenceLocation(state: EvidenceState, r: ReferenceEvidence): { role: 'callers' | 'tests'; callee: string; path: string; line: number; column: number } | null {
  const line = state.files.get(r.path)?.lines.get(r.line); const visible = line ?? r.context
  const names = r.callee ? [r.callee] : [...new Set([...state.declarations.values()].map((d) => d.name))]
  const matches = visible ? names.flatMap((name) => { const col = tokenColumn(visible, name); return col ? [{ name, col }] : [] }) : []
  const name = r.callee ?? (matches.length === 1 ? matches[0]?.name : undefined)
  const column = r.column ?? (line && matches.length === 1 ? matches[0]?.col : undefined)
  if (!name || !column || (visible && (matches.length !== 1 || matches[0]?.name !== name)) || (line && matches[0]?.col !== column)) return null
  return { role: r.role, callee: name, path: r.path, line: r.line, column }
}
function citationLine(state: EvidenceState, n: ObservedNote, targetPath: string): number | undefined {
  if (!n.bodyComplete || n.body === undefined || n.canonical === undefined || (state.task.family === 'note' && n.path === targetPath)) return undefined
  const offset = n.canonical.slice(0, n.canonical.length - n.body.length).split('\n').length - 1
  const kind = state.task.family === 'note' ? 'note' : 'code'
  const observed = state.citations.get(key(n.path, kind, targetPath))
  const links = extractWikilinkLocations(n.body).filter((l) => {
    if (kind === 'note') {
      const clean = l.target.replace(/^\//, '').replace(/\.md$/, '')
      return clean === targetPath || (clean === targetPath.slice(targetPath.indexOf('/') + 1) && observed?.canonicalLine === offset + l.startLine)
    }
    if (!l.target.startsWith('repo:') && !l.target.startsWith('code:')) return false
    const clean = l.target.slice(5); const colon = clean.indexOf(':'); const slash = clean.indexOf('/'); const cut = colon !== -1 ? colon : slash
    if (cut < 0) return false
    const repo = clean.slice(0, cut)
    return (repo === state.scope.repositoryId || repo === state.scope.repositoryName) && clean.slice(cut + 1) === targetPath
  })
  if (observed?.canonicalLine && !links.some((l) => offset + l.startLine === observed.canonicalLine)) { state.fatal = 'citation contradicts note body'; return undefined }
  return links[0] ? offset + links[0].startLine : undefined
}
export function completeEvidence(state: EvidenceState): ObservedFacts {
  const facts: ObservedFacts = { definitions: [], references: [], citations: [], noteTargets: [] }
  for (const d of state.declarations.values()) { const source = fullCode(d.source) ? d.source : state.files.get(d.path)?.source; if (d.kind && d.endLine && fullCode(source)) facts.definitions.push({ name: d.name, kind: d.kind, path: d.path, startLine: d.startLine, endLine: d.endLine, source }) }
  for (const r of state.references.values()) {
    const f = state.files.get(r.path); const source = fullCode(r.source) ? r.source : f?.source; if (!fullCode(source)) continue
    const location = referenceLocation(state, r)
    if (location) facts.references.push({ ...location, source })
  }
  const targetPaths = state.task.family === 'note' ? [state.task.inputTarget.query] : [...new Set([...state.declarations.values()].map((d) => d.path))]
  for (const path of state.noteCandidates) {
    const n = state.notes.get(path); if (!n || !fullNote(n.source)) continue
    if (n.bodyComplete && n.body !== undefined && n.canonical !== undefined) {
      for (const targetPath of targetPaths) {
        const canonicalLine = citationLine(state, n, targetPath)
        if (canonicalLine) facts.citations.push({ sourcePath: path, targetKind: state.task.family === 'note' ? 'note' : 'code', targetPath, canonicalLine, source: n.source })
      }
      if (state.task.family === 'note' && path === state.task.inputTarget.query) { const end = n.canonical.split('\n').length - (n.canonical.endsWith('\n') ? 1 : 0); if (end > 0) facts.noteTargets.push({ path, startLine: 1, endLine: end, source: n.source }) }
    } else {
      for (const c of state.citations.values()) if (c.sourcePath === path && c.canonicalLine && c.source && fullNote(c.source)) facts.citations.push({ sourcePath: path, targetKind: c.targetKind, targetPath: c.targetPath, canonicalLine: c.canonicalLine, source: c.source })
      const span = internal.get(state)!.targetSpan; if (state.task.family === 'note' && path === state.task.inputTarget.query && span) facts.noteTargets.push({ path, startLine: span[0], endLine: span[1], source: n.source })
    }
  }
  for (const k of ['definitions', 'references', 'citations', 'noteTargets'] as const) { const seen = new Set<string>(); facts[k] = facts[k].filter((v) => { const id = canonicalJson(v); if (seen.has(id)) return false; seen.add(id); return true }) as never }
  return facts
}
export function evaluateEvidence(expected: ExpectedCase, observed: ObservedFacts, error?: string | null, partials?: EvidenceState): EvidenceScore {
  let missing = 0; let uncited = 0; let incorrectExtras = 0
  const partialKeys = { definitions: new Set<string>(), references: new Set<string>(), citations: new Set<string>(), noteTargets: new Set<string>() }
  if (partials) {
    for (const d of partials.declarations.values()) if (d.kind && d.endLine) partialKeys.definitions.add(canonicalJson({ name: d.name, kind: d.kind, path: d.path, startLine: d.startLine, endLine: d.endLine }))
    for (const r of partials.references.values()) { const location = referenceLocation(partials, r); if (location) partialKeys.references.add(canonicalJson(location)) }
    const targetPaths = partials.task.family === 'note' ? [partials.task.inputTarget.query] : [...new Set([...partials.declarations.values()].map((d) => d.path))]
    for (const path of partials.noteCandidates) {
      const n = partials.notes.get(path); if (!n) continue
      if (partials.task.family === 'note' && path === partials.task.inputTarget.query) {
        const span = n.bodyComplete && n.canonical !== undefined
          ? [1, n.canonical.split('\n').length - (n.canonical.endsWith('\n') ? 1 : 0)]
          : internal.get(partials)?.targetSpan
        if (span && span[1]! > 0) partialKeys.noteTargets.add(canonicalJson({ path, startLine: span[0], endLine: span[1] }))
      }
      for (const targetPath of targetPaths) {
        const targetKind = partials.task.family === 'note' ? 'note' : 'code'
        const c = partials.citations.get(key(path, targetKind, targetPath))
        const canonicalLine = n.bodyComplete ? citationLine(partials, n, targetPath) : c?.source ? c.canonicalLine : undefined
        if (canonicalLine) partialKeys.citations.add(canonicalJson({ sourcePath: path, targetKind, targetPath, canonicalLine }))
      }
    }
  }
  for (const k of ['definitions', 'references', 'citations', 'noteTargets'] as const) {
    const actual = new Set(observed[k].map(canonicalJson)); const gold = new Set(expected.facts[k].map(canonicalJson))
    const natural = (v: (typeof observed)[typeof k][number]) => { const rest: Record<string, unknown> = { ...v }; delete rest.source; return canonicalJson(rest) }
    const observedNatural = new Set(observed[k].map(natural))
    for (const fact of expected.facts[k]) if (!actual.has(canonicalJson(fact))) {
      if (observedNatural.has(natural(fact)) || partialKeys[k].has(natural(fact))) uncited++
      else missing++
    }
    for (const fact of actual) if (!gold.has(fact)) incorrectExtras++
  }
  const failure = error ?? partials?.fatal ?? null
  return { complete: missing === 0 && uncited === 0 && incorrectExtras === 0 && !failure, missing, uncited, incorrectExtras, error: failure }
}
