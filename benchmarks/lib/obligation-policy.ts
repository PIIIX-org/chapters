import { canonicalJson } from './obligation-accounting.ts'
import type { Closure, CoverageRole, Declaration, EvidenceState, ToolArgs, ToolRequest } from './obligation-types.ts'

export const OBLIGATION_CAPS = { maxCalls: 15, tokenBudget: 40_000, perCallChars: 100_000, maxFiles: 10 } as const
export type ObligationArm = 'compound' | 'control'
export type ObligationDecision = { kind: 'call'; request: ToolRequest } | { kind: 'stop'; disposition: 'complete' | 'incomplete' | 'error' | 'budget'; reason: string }
const stop = (reason: string, disposition: 'complete' | 'incomplete' | 'error' | 'budget' = 'incomplete'): ObligationDecision => ({ kind: 'stop', disposition, reason })
const byteOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const hasHash = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const requestKey = (r: ToolRequest) => canonicalJson(r)
const withoutCursor = (r: ToolRequest): ToolRequest => {
  const args = { ...r.arguments }; delete args.cursor
  return { name: r.name, arguments: args }
}
const declarations = (state: EvidenceState) => [...state.declarations.values()].sort((a, b) =>
  byteOrder(a.path, b.path) || a.startLine - b.startLine || (a.endLine ?? Infinity) - (b.endLine ?? Infinity) || byteOrder(a.name, b.name))
const targetRangePath = (state: EvidenceState) => /^(.*)#L\d+(?:-L?\d+)?$/.exec(state.task.inputTarget.query)?.[1]
const notesNeeded = (state: EvidenceState) => [...new Set([
  ...(state.task.family === 'note' ? [state.task.inputTarget.query] : []), ...state.noteCandidates,
  ...[...state.citations.values()].map((citation) => citation.sourcePath),
])].sort(byteOrder)

function role(state: EvidenceState, name: CoverageRole, subject?: Declaration | string): Closure {
  for (let i = state.responses.length - 1; i >= 0; i--) {
    const response = state.responses[i]!
    const { name: tool, arguments: args } = response.request
    const closure = name === 'definitions' && tool === 'read_file' && args.outline === true
      ? response.closure.outline : response.closure[name]
    if (closure === undefined) continue
    if (tool === 'find_symbols' && args.refs === 'explain') return closure
    if ((name === 'callers' || name === 'tests') && typeof subject === 'object' && tool === 'find_symbols' && args.refs === name &&
      args.query === subject.name && (args.path === undefined || args.path === subject.path)) return closure
    if (name === 'cites' && tool === 'grep' && typeof subject === 'string' && args.pattern === literal(subject)) return closure
    if (name === 'backlinks' && tool === 'graph' && args.neighborsOf === state.task.inputTarget.query) return closure
    if (name === 'definitions' && tool === 'read_file' && args.outline === true && args.path === targetRangePath(state)) return closure
    if (name === 'identities' && tool === 'graph' && args.aggregate === 'none') return closure
  }
  return 'unknown'
}

/** The evaluator's boolean alone cannot hide a capped/unknown public role. No gold is accepted here. */
export function observableEvidenceClosed(state: EvidenceState): boolean {
  if (state.fatal) return false
  if (state.task.family === 'note') return role(state, 'backlinks') === 'complete'
  const targets = declarations(state)
  if (targets.length === 0 || targets.some((d) => d.endLine === undefined)) return false
  if (state.task.family === 'range' && role(state, 'definitions') !== 'complete') return false
  return targets.every((d) => role(state, 'callers', d) === 'complete' && role(state, 'tests', d) === 'complete') &&
    [...new Set(targets.map((d) => d.path))].every((path) => role(state, 'cites', path) === 'complete')
}

function continuation(state: EvidenceState): ObligationDecision | null {
  const chains = new Map<string, { original: ToolRequest; cursor: string | null; used: Set<string> }>()
  for (const response of state.responses) {
    const original = withoutCursor(response.request)
    const key = requestKey(original)
    let chain = chains.get(key)
    if (!chain) { chain = { original, cursor: null, used: new Set() }; chains.set(key, chain) }
    const used = response.request.arguments.cursor
    if (typeof used === 'string') {
      if (chain.used.has(used)) return stop('repeated cursor request')
      chain.used.add(used)
    }
    if (response.cursor !== null && chain.used.has(response.cursor)) return stop('repeated returned cursor')
    chain.cursor = response.cursor
  }
  for (const chain of chains.values()) if (chain.cursor !== null) return {
    kind: 'call', request: { name: chain.original.name, arguments: { ...chain.original.arguments, cursor: chain.cursor } },
  }
  return null
}

function admit(state: EvidenceState, name: string, args: ToolArgs): ObligationDecision {
  const request = { name, arguments: args }
  const key = requestKey(request)
  if (state.responses.some((view) => requestKey(view.request) === key)) return stop('completed request would repeat')
  if (name === 'read_file') {
    const opened = new Set(state.responses.filter((view) => view.request.name === 'read_file').map((view) => view.request.arguments.path))
    if (!opened.has(args.path) && opened.size >= OBLIGATION_CAPS.maxFiles) return stop('eleventh distinct read_file path refused', 'budget')
  }
  return { kind: 'call', request }
}
const noteQualified = (state: EvidenceState, path: string) => {
  const source = state.notes.get(path)?.source
  return source && typeof source.id === 'string' && typeof source.seq === 'string' && hasHash(source.sha256) && source.format === 'okf-render-v1'
}
const had = (state: EvidenceState, name: string, predicate: (args: ToolArgs) => boolean) => state.responses.some((view) => view.request.name === name && predicate(view.request.arguments))

/** Fixed V3 priorities. complete is the private evaluator's sole allowed input; it prescribes no action. */
export function nextObligationAction(state: EvidenceState, arm: ObligationArm, counters: { calls: number; tokens: number }, complete: boolean): ObligationDecision {
  if (state.fatal) return stop(state.fatal, 'error')
  if (complete && observableEvidenceClosed(state)) return stop('all obligations and public roles complete', 'complete')
  if (counters.calls >= OBLIGATION_CAPS.maxCalls || counters.tokens >= OBLIGATION_CAPS.tokenBudget) return stop('official call/response budget reached', 'budget')
  const pending = continuation(state)
  if (pending) return pending.kind === 'call' ? admit(state, pending.request.name, pending.request.arguments) : pending
  const scope = state.scope
  const query = state.task.inputTarget.query
  const targets = declarations(state)
  const budget_tokens = 2000
  if (arm === 'compound' && state.responses.length === 0) return admit(state, 'find_symbols', {
    query, refs: 'explain', ...(state.task.family === 'note' ? { vaultId: scope.vaultId } : { repositoryId: scope.repositoryId }), budget_tokens,
  })
  if (state.task.family === 'symbol') {
    if (arm === 'control' && state.responses.length === 0) return admit(state, 'find_symbols', {
      repositoryId: scope.repositoryId, query, refs: 'callers', limit: 50, budget_tokens,
    })
    if (targets.length !== 1) return stop('symbol target is absent or ambiguous')
  }
  if (state.task.family === 'range') {
    const path = targetRangePath(state)
    if (!path) return stop('unsupported public range target')
    if (role(state, 'definitions') !== 'complete') {
      if (had(state, 'read_file', (a) => a.path === path && a.outline === true)) return stop('range outline did not prove complete membership')
      return admit(state, 'read_file', { repositoryId: scope.repositoryId, path, outline: true, budget_tokens })
    }
  }
  if (state.task.family === 'note' && role(state, 'backlinks') !== 'complete') {
    if (had(state, 'graph', (a) => a.neighborsOf === query)) return stop('note target/backlinks remain capped or unknown')
    return admit(state, 'graph', { vaultId: scope.vaultId, neighborsOf: query, depth: 1, edgeTypes: ['extracted'], budget_tokens })
  }
  for (const target of targets) if (target.endLine === undefined) {
    if (had(state, 'read_file', (a) => a.path === target.path && a.outline === true)) return stop('outline did not prove a unique declaration span')
    return admit(state, 'read_file', { repositoryId: scope.repositoryId, path: target.path, outline: true, budget_tokens })
  }
  for (const target of targets) for (const refs of ['callers', 'tests'] as const) if (role(state, refs, target) !== 'complete') {
    const args = { repositoryId: scope.repositoryId, query: target.name, path: target.path, refs, limit: 50, budget_tokens }
    if (had(state, 'find_symbols', (a) => a.query === target.name && a.path === target.path && a.refs === refs)) return stop('reference role remained capped or unknown')
    return admit(state, 'find_symbols', args)
  }
  for (const path of [...new Set(targets.map((d) => d.path))].sort(byteOrder)) if (role(state, 'cites', path) !== 'complete') {
    if (had(state, 'grep', (a) => a.pattern === literal(path))) return stop('code-citing note discovery remained capped or unknown')
    return admit(state, 'grep', { vaultId: scope.vaultId, pattern: literal(path), context: 0, budget_tokens })
  }
  for (const path of [...state.files.keys()].sort(byteOrder)) {
    const file = state.files.get(path)!
    const refs = [...state.references.values()].filter((r) => r.path === path)
    if (!hasHash(file.source?.sha256)) {
      if (file.bodyAttempted || file.bodyComplete) return stop('full visible file hash is unproved')
      return admit(state, 'read_file', { repositoryId: scope.repositoryId, path, outline: false, budget_tokens })
    }
    const missing = refs.filter((r) => r.column === undefined || r.callee === undefined)
    if (missing.length > 0) {
      const lines = [...new Set(missing.map((r) => r.line).filter((line) => !file.lines.has(line)))].sort((a, b) => a - b).slice(0, 20)
      if (lines.length === 0) return stop('observed source cannot uniquely bind callee/column')
      return admit(state, 'read_file', { repositoryId: scope.repositoryId, path, targets: lines.map((line) => ({ lines: String(line) })), budget_tokens })
    }
  }
  const notes = notesNeeded(state)
  if (notes.some((path) => !state.notes.get(path)?.source.id)) {
    if (had(state, 'graph', (a) => a.aggregate === 'none')) return stop('immutable note identities remain absent or ambiguous')
    return admit(state, 'graph', { vaultId: scope.vaultId, aggregate: 'none', budget_tokens })
  }
  if (had(state, 'graph', (a) => a.aggregate === 'none') && role(state, 'identities') !== 'complete') return stop('note identity listing remained capped or unknown')
  for (const path of notes) {
    const note = state.notes.get(path)
    const qualifiedCitations = [...state.citations.values()].filter((c) => c.sourcePath === path).every((c) => c.canonicalLine !== undefined && hasHash(c.source?.sha256))
    if (noteQualified(state, path) && qualifiedCitations) continue
    if (note?.bodyComplete || had(state, 'read_note', (a) => a.path === path)) return stop('visible note source/location remains unproved')
    return admit(state, 'read_note', { vaultId: scope.vaultId, path, budget_tokens })
  }
  return stop('no legal observable action proves the remaining obligations')
}
