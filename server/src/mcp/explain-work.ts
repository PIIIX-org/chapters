import { McpToolError } from './errors.js'

export const EXPLAIN_LIMITS = {
  codePath: 4096,
  notePath: 512,
  text: 2048,
  code: 1024 * 1024,
  body: 64 * 1024,
  frontmatter: 2048,
  frontmatterWire: 24 * 1024,
  nodes: 256,
  depth: 16,
  keys: 64,
  key: 128,
  scalar: 1024,
  canonical: 96 * 1024,
  resources: 256,
  definitions: 50,
  citations: 50,
  materialized: 2 * 1024 * 1024,
  visited: 2 * 1024 * 1024,
  nodeVisits: 65_536,
  dataStatements: 16,
  permissionStatements: 4,
} as const

export function explainTooLarge(what: string, actual: number, limit: number): never {
  throw new McpToolError('TOO_LARGE', `${what}: ${actual} exceeds ${limit}`, { rule: 'size-exceeded', retryable: false })
}

export function explainUnavailable(what: string): never {
  throw new McpToolError('CONFLICT', `presentation-unavailable: ${what}`, { rule: 'presentation-unavailable', retryable: false })
}

/** Shared by scope selection, bounded reads and every subsequent render/hash pass. */
export class ExplainWork {
  private materialized = 0
  private visited = 0
  private nodes = 0
  private dataStatements = 0
  private permissionStatements = 0

  canMaterialize(bytes: number): boolean {
    return this.materialized + bytes <= EXPLAIN_LIMITS.materialized
  }

  canVisit(bytes: number, nodes = 0): boolean {
    return this.visited + bytes <= EXPLAIN_LIMITS.visited && this.nodes + nodes <= EXPLAIN_LIMITS.nodeVisits
  }

  materialize(bytes: number): void {
    const total = this.materialized + bytes
    if (total > EXPLAIN_LIMITS.materialized) explainTooLarge('compound materialized bytes', total, EXPLAIN_LIMITS.materialized)
    this.materialized = total
  }

  visit(bytes: number, nodes = 0): void {
    const total = this.visited + bytes
    const visits = this.nodes + nodes
    if (total > EXPLAIN_LIMITS.visited) explainTooLarge('compound processing bytes', total, EXPLAIN_LIMITS.visited)
    if (visits > EXPLAIN_LIMITS.nodeVisits) explainTooLarge('compound frontmatter node visits', visits, EXPLAIN_LIMITS.nodeVisits)
    this.visited = total
    this.nodes = visits
  }

  sql(kind: 'data' | 'permission'): void {
    if (kind === 'data') {
      const total = this.dataStatements + 1
      if (total > EXPLAIN_LIMITS.dataStatements) explainTooLarge('compound data statements', total, EXPLAIN_LIMITS.dataStatements)
      this.dataStatements = total
    } else {
      const total = this.permissionStatements + 1
      if (total > EXPLAIN_LIMITS.permissionStatements) explainTooLarge('compound permission/epoch statements', total, EXPLAIN_LIMITS.permissionStatements)
      this.permissionStatements = total
    }
  }

  /** Reserve before the UTF-8 scan; the length check itself cannot visit an unbounded string. */
  string(value: string, limit: number, what: string): number {
    this.visit(value.length * 3)
    const bytes = Buffer.byteLength(value)
    if (bytes > limit) explainTooLarge(`${what} UTF-8 bytes`, bytes, limit)
    return bytes
  }

  /** Reserve JSON encoding/packing work before serialization, including repeated passes. */
  json(value: unknown, copies = 1): number {
    const size = (item: unknown): number => {
      this.visit(16)
      if (item === null) return 4
      if (typeof item === 'string') return item.length * 6 + 2
      if (typeof item === 'number') {
        if (!Number.isFinite(item)) explainUnavailable('non-finite numeric presentation')
        return 32
      }
      if (typeof item === 'boolean') return 5
      if (item === undefined) return 0
      let bytes = 2
      if (Array.isArray(item)) {
        for (const entry of item) bytes += size(entry) + 1
      } else {
        for (const key in item as Record<string, unknown>) {
          bytes += key.length * 6 + 4 + size((item as Record<string, unknown>)[key])
        }
      }
      return bytes
    }
    const bytes = size(value)
    this.visit(bytes * copies)
    return bytes
  }
}
