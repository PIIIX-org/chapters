import { resolveNotePath } from '../notes/okf/paths.js'
import { parseLineSpec } from '../text/targets.js'
import { McpToolError } from './errors.js'
import { EXPLAIN_LIMITS, ExplainWork } from './explain-work.js'

export type ExplainCodeTarget =
  | { kind: 'symbol'; query: string }
  | { kind: 'line'; path: string; line: number }
  | { kind: 'range'; path: string; start: number; end: number | null }

/** Plain path:digits retains legacy semantics, including zero and lines beyond EOF. */
export function explainCodeTarget(query: string, work: ExplainWork): ExplainCodeTarget {
  work.string(query, EXPLAIN_LIMITS.codePath, 'compound code query')
  const legacy = /^(.+):(\d+)$/.exec(query)
  if (legacy) return { kind: 'line', path: legacy[1]!, line: Number(legacy[2]) }

  const colon = query.lastIndexOf(':')
  const hash = query.lastIndexOf('#')
  const suffix = query.slice(Math.max(colon, hash) + 1)
  const hashLocation = hash > colon && /^\s*L/i.test(suffix)
  // Reserve location-looking suffixes, not ordinary namespace names such as type:List.
  const colonLocation = colon > hash && /^\s*(?:L(?=\d|[-+\s]|$)|[-+]?\d)/i.test(suffix)
  if (hashLocation || colonLocation) {
    const at = hashLocation ? hash : colon
    const path = query.slice(0, at)
    const range = parseLineSpec(suffix)
    if (!path || !range) throw new McpToolError('INVALID_ARGUMENT', 'invalid compound file range', { field: 'query' })
    return { kind: 'range', path, ...range }
  }

  work.string(query, EXPLAIN_LIMITS.text, 'compound symbol query')
  return { kind: 'symbol', query }
}

export function explainNoteTarget(query: string, work: ExplainWork): string {
  work.string(query, EXPLAIN_LIMITS.notePath, 'compound note query')
  return resolveNotePath(query).fullPath
}
