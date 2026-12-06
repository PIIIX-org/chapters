import { estimateTokens } from './metrics.ts'
import type { CostEntry, CostTotals, QuestionContext, SchemaPrefix, ToolRequest } from './obligation-types.ts'

/** Compact JSON with recursively UTF-16-ordered object keys. */
export function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>()
  function serialize(item: unknown): string {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return JSON.stringify(item)
    if (typeof item === 'number' && Number.isFinite(item)) return JSON.stringify(item)
    if (typeof item !== 'object') throw new TypeError('Expected a JSON value')
    if (ancestors.has(item)) throw new TypeError('Cyclic JSON value')
    const prototype = Object.getPrototypeOf(item)
    if (!Array.isArray(item) && prototype !== Object.prototype && prototype !== null) throw new TypeError('Expected a JSON object')
    ancestors.add(item)
    try {
      if (Array.isArray(item)) {
        const values: string[] = []
        for (let i = 0; i < item.length; i++) {
          if (!Object.hasOwn(item, i)) throw new TypeError('Sparse arrays are not JSON values')
          values.push(serialize(item[i]))
        }
        return `[${values.join(',')}]`
      }
      const object = item as Record<string, unknown>
      const entries: string[] = []
      for (const key of Object.keys(object).sort()) {
        const child = object[key]
        if (child !== undefined) entries.push(`${JSON.stringify(key)}:${serialize(child)}`)
      }
      return `{${entries.join(',')}}`
    } finally {
      ancestors.delete(item)
    }
  }
  return serialize(value)
}

/** Supplementary estimate; the official response-only episode remains unchanged. */
export class ObligationCost {
  readonly questionPrefix: string
  readonly schemaPrefix: string
  private readonly Qchars: number
  private readonly Q: number
  private readonly Schars: number
  private readonly S: number
  private R = 0
  private A = 0
  private calls = 0

  constructor(question: QuestionContext, prefix: SchemaPrefix) {
    const q = canonicalJson(question)
    const s = canonicalJson(prefix)
    this.questionPrefix = q
    this.schemaPrefix = s
    this.Qchars = q.length
    this.Q = estimateTokens(q)
    this.Schars = s.length
    this.S = estimateTokens(s)
  }

  record(request: ToolRequest, visible: string): CostEntry {
    const serialized = canonicalJson({ name: request.name, arguments: request.arguments })
    const requestTokens = estimateTokens(serialized)
    const responseTokens = estimateTokens(visible)
    this.A += requestTokens
    this.R += responseTokens
    this.calls++
    return { request: serialized, requestChars: serialized.length, requestTokens, responseTokens }
  }

  totals(): CostTotals {
    const { R, Qchars, Q, Schars, S, A, calls } = this
    return { R, Qchars, Q, Schars, S, A, C: R + Q + S + A, calls }
  }
}
