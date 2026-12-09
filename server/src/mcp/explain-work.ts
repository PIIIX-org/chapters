import { McpToolError } from './errors.js'

const PERMISSION_CONTROL_MATERIALIZED = 512
const PERMISSION_CONTROL_VISITED = 1024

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
  private permissionControls = 0

  private limits = { materialized: EXPLAIN_LIMITS.materialized as number, visited: EXPLAIN_LIMITS.visited as number, nodes: EXPLAIN_LIMITS.nodeVisits as number, permission: EXPLAIN_LIMITS.permissionStatements as number }

  /** Prepay one bounded permission check before protected source work starts. */
  reservePermission(): ExplainWork {
    const materialized = 128 * 1024
    const visited = 512 * 1024
    const nodes = 4096
    this.materialize(materialized - PERMISSION_CONTROL_MATERIALIZED)
    this.visit(visited - PERMISSION_CONTROL_VISITED, nodes)
    this.sql('permission')
    const reserved = new ExplainWork()
    reserved.limits = { materialized, visited, nodes, permission: 1 }
    return reserved
  }

  canMaterialize(bytes: number): boolean {
    return this.materialized + bytes <= this.limits.materialized
  }

  canVisit(bytes: number, nodes = 0): boolean {
    return this.visited + bytes <= this.limits.visited && this.nodes + nodes <= this.limits.nodes
  }

  materialize(bytes: number): void {
    const total = this.materialized + bytes
    if (total > this.limits.materialized) explainTooLarge('compound materialized bytes', total, this.limits.materialized)
    this.materialized = total
  }

  visit(bytes: number, nodes = 0): void {
    const total = this.visited + bytes
    const visits = this.nodes + nodes
    if (total > this.limits.visited) explainTooLarge('compound processing bytes', total, this.limits.visited)
    if (visits > this.limits.nodes) explainTooLarge('compound frontmatter node visits', visits, this.limits.nodes)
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
      if (total > this.limits.permission) explainTooLarge('compound permission/epoch statements', total, this.limits.permission)
      // BEGIN, SET LOCAL and COMMIT or ROLLBACK are prepaid for each snapshot.
      const controls = this.permissionControls + 3
      if (controls > this.limits.permission * 3) explainTooLarge('compound permission transaction controls', controls, this.limits.permission * 3)
      this.materialize(PERMISSION_CONTROL_MATERIALIZED)
      this.visit(PERMISSION_CONTROL_VISITED)
      this.permissionControls = controls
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
