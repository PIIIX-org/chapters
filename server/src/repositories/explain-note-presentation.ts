import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { db } from '../db/client.js'
import { renderNoteFile } from '../notes/projector.js'
import { totalLines } from '../text/lines.js'
import { EXPLAIN_LIMITS as LIMIT, ExplainWork } from '../mcp/explain-work.js'

export interface ExplainNoteKey { id: string; vaultId: string }
export interface ExplainNotePresentation {
  id: string
  vaultId: string
  path: string
  seq: string
  updatedAt: Date
  body: string
  bodyStartLine: number
  lines: number
  bodyLines: number
  source: { vaultId: string; path: string; id: string; seq: string; sha256: string; format: 'okf-render-v1' }
}
export interface ExplainNoteFailure {
  kind: 'size' | 'presentation' | 'missing'
  what: string
  actual?: number
  limit?: number
}
interface NoteMeta extends ExplainNoteKey {
  path: string | null
  pathBytes: number
  seq: string
  updatedAt: string
  bodyBytes: number
  fmBytes: number
  srcBytes: number
  fmCompression: string | null
  srcCompression: string | null
}
interface Assessment {
  id: string
  nodes: number
  depth: number
  keys: number
  keyBytes: number
  stringBytes: number
  rootObject: boolean
  numberOk: boolean
}
interface Payload { id: string; frontmatter: unknown; frontmatterSrc: unknown; body: string }
interface JsonShape { nodes: number; failure?: ExplainNoteFailure }

const oversized = (what: string, actual: number, limit: number): ExplainNoteFailure => ({ kind: 'size', what, actual, limit })
const unavailable = (what: string): ExplainNoteFailure => ({ kind: 'presentation', what })
const selectedKeys = (keys: readonly ExplainNoteKey[]) => sql`(VALUES ${sql.join(keys.map((key) => sql`(${key.id}::uuid, ${key.vaultId}::uuid)`), sql`, `)}) AS k(id, vault_id)`
/** Raw JSON is already at most2KiB; stop before a deep/large value reaches normalization/YAML. */
function jsonShape(value: unknown): JsonShape {
  let nodes = 0
  let failure: ExplainNoteFailure | undefined
  const walk = (item: unknown, depth: number): void => {
    if (failure) return
    if (++nodes > LIMIT.nodes) { failure = oversized('frontmatter nodes', nodes, LIMIT.nodes); return }
    if (depth > LIMIT.depth) { failure = oversized('frontmatter depth', depth, LIMIT.depth); return }
    if (typeof item === 'number' && !Number.isFinite(item)) { failure = unavailable('non-finite raw JSON numeric'); return }
    if (typeof item === 'string') {
      const bytes = Buffer.byteLength(item)
      if (bytes > LIMIT.scalar) failure = oversized('frontmatter scalar bytes', bytes, LIMIT.scalar)
    } else if (Array.isArray(item)) {
      for (const entry of item) walk(entry, depth + 1)
    } else if (item !== null && typeof item === 'object') {
      let keys = 0
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue
        if (++keys > LIMIT.keys) { failure = oversized('frontmatter map keys', keys, LIMIT.keys); return }
        const bytes = Buffer.byteLength(key)
        if (bytes > LIMIT.key) { failure = oversized('frontmatter key bytes', bytes, LIMIT.key); return }
        walk((item as Record<string, unknown>)[key], depth + 1)
      }
    }
  }
  walk(value, 0)
  return { nodes, ...(failure ? { failure } : {}) }
}

/** The executor must belong to the caller's single read-only REPEATABLE READ transaction. */
export async function loadExplainNotePresentations(
  executor: Pick<typeof db, 'execute'>,
  keys: readonly ExplainNoteKey[],
  work: ExplainWork,
): Promise<{ notes: Map<string, ExplainNotePresentation>; unavailable: Map<string, ExplainNoteFailure> }> {
  const notes = new Map<string, ExplainNotePresentation>()
  const failures = new Map<string, ExplainNoteFailure>()
  if (keys.length === 0) return { notes, unavailable: failures }
  if (keys.length > LIMIT.citations) {
    for (const key of keys) failures.set(key.id, oversized('note payload count', keys.length, LIMIT.citations))
    return { notes, unavailable: failures }
  }
  // Scope and keys are small; no body/jsonb output or conversion happens in this pass.
  work.materialize(keys.length * 1536)
  work.visit(keys.length * 1536)
  work.sql('data')
  const metadata = await executor.execute(sql`
    SELECT n.id, n.vault_id AS "vaultId",
      CASE WHEN octet_length(n.path) <= ${LIMIT.notePath} THEN n.path ELSE NULL END AS path,
      octet_length(n.path) AS "pathBytes", n.seq::text AS seq, n.updated_at::text AS "updatedAt",
      octet_length(n.body) AS "bodyBytes", pg_column_size(n.frontmatter) AS "fmBytes",
      coalesce(pg_column_size(n.frontmatter_src), 0) AS "srcBytes",
      pg_column_compression(n.frontmatter) AS "fmCompression",
      pg_column_compression(n.frontmatter_src) AS "srcCompression"
    FROM notes n JOIN ${selectedKeys(keys)} ON n.id = k.id AND n.vault_id = k.vault_id
    WHERE n.deleted_at IS NULL`) as unknown as NoteMeta[]
  const metadataById = new Map(metadata.map((row) => [row.id, row]))
  const eligible: NoteMeta[] = []
  for (const key of keys) {
    const row = metadataById.get(key.id)
    let failure: ExplainNoteFailure | undefined
    if (!row) failure = { kind: 'missing', what: 'note no longer exists' }
    else if (row.pathBytes > LIMIT.notePath) failure = oversized('note path bytes', row.pathBytes, LIMIT.notePath)
    else if (row.bodyBytes > LIMIT.body) failure = oversized('note body bytes', row.bodyBytes, LIMIT.body)
    else if (row.fmCompression !== null || row.srcCompression !== null) failure = unavailable('compressed frontmatter eligibility is unknown')
    else if (row.fmBytes > LIMIT.frontmatter) failure = oversized('frontmatter datum bytes', row.fmBytes, LIMIT.frontmatter)
    else if (row.srcBytes > LIMIT.frontmatter) failure = oversized('frontmatter_src datum bytes', row.srcBytes, LIMIT.frontmatter)
    else if (!work.canVisit(row.fmBytes * 18 + 512, LIMIT.nodes + 1) || !work.canMaterialize(512)) failure = { kind: 'size', what: 'compound metadata work reservation exceeds remaining budget' }
    if (failure) failures.set(key.id, failure)
    else {
      eligible.push(row!)
      work.visit(row!.fmBytes * 18 + 512, LIMIT.nodes + 1)
      work.materialize(512)
    }
  }
  if (eligible.length === 0) return { notes, unavailable: failures }

  work.sql('data')
  const assessments = await executor.execute(sql`
    SELECT n.id, a.* FROM notes n JOIN ${selectedKeys(eligible)} ON n.id = k.id AND n.vault_id = k.vault_id
    CROSS JOIN LATERAL (
      WITH RECURSIVE walk(value, depth) AS (
        SELECT CASE WHEN pg_column_compression(n.frontmatter) IS NULL
          AND pg_column_size(n.frontmatter) <= ${LIMIT.frontmatter}
          THEN n.frontmatter ELSE NULL::jsonb END, 0
        UNION ALL
        SELECT child.value, w.depth + 1 FROM walk w
        CROSS JOIN LATERAL (
          SELECT e.value FROM jsonb_each(CASE WHEN jsonb_typeof(w.value) = 'object' THEN w.value ELSE '{}'::jsonb END) e
          UNION ALL
          SELECT e.value FROM jsonb_array_elements(CASE WHEN jsonb_typeof(w.value) = 'array' THEN w.value ELSE '[]'::jsonb END) e
        ) child
        WHERE w.depth < ${LIMIT.depth + 1}
      ), bounded AS (SELECT * FROM walk LIMIT ${LIMIT.nodes + 1})
      SELECT count(*)::int AS nodes, coalesce(max(depth), 0)::int AS depth,
        coalesce(max((SELECT count(*) FROM jsonb_object_keys(CASE WHEN jsonb_typeof(value) = 'object' THEN value ELSE '{}'::jsonb END))), 0)::int AS keys,
        coalesce(max((SELECT max(octet_length(key)) FROM jsonb_object_keys(CASE WHEN jsonb_typeof(value) = 'object' THEN value ELSE '{}'::jsonb END) key)), 0)::int AS "keyBytes",
        coalesce(max(CASE WHEN jsonb_typeof(value) = 'string' THEN octet_length(value #>> '{}') ELSE 0 END), 0)::int AS "stringBytes",
        coalesce(bool_or(depth = 0 AND jsonb_typeof(value) = 'object'), false) AS "rootObject",
        coalesce(bool_and(CASE WHEN jsonb_typeof(value) = 'number'
          THEN abs(value::numeric) < 1000000000000000000::numeric AND scale(value::numeric) <= 12
          ELSE true END), false) AS "numberOk"
      FROM bounded
    ) a
    WHERE n.deleted_at IS NULL`) as unknown as Assessment[]

  const admitted: NoteMeta[] = []
  const assessmentById = new Map<string, Assessment>()
  for (const assessment of assessments) {
    const row = metadataById.get(assessment.id)!
    let failure: ExplainNoteFailure | undefined
    if (!assessment.rootObject) failure = unavailable('unsupported frontmatter shape')
    else if (!assessment.numberOk) failure = unavailable('numeric expansion is outside the admitted domain')
    else {
      for (const [what, actual, limit] of [
        ['frontmatter nodes', assessment.nodes, LIMIT.nodes],
        ['frontmatter depth', assessment.depth, LIMIT.depth],
        ['frontmatter map keys', assessment.keys, LIMIT.keys],
        ['frontmatter key bytes', assessment.keyBytes, LIMIT.key],
        ['frontmatter scalar bytes', assessment.stringBytes, LIMIT.scalar],
      ] as const) {
        if (actual > limit) { failure = oversized(what, actual, limit); break }
      }
    }
    const wire = 6 * row.fmBytes + 40 * assessment.nodes + 1024
    const payload = row.bodyBytes + wire + row.srcBytes + 1024
    const validationNodes = assessment.nodes + (row.srcBytes === 0 ? 0 : LIMIT.nodes + 1)
    const validationWork = 3 * (wire + row.srcBytes) + validationNodes * 16
    if (!failure && wire > LIMIT.frontmatterWire) failure = oversized('frontmatter wire reservation', wire, LIMIT.frontmatterWire)
    if (!failure && (!work.canMaterialize(payload) || !work.canVisit(payload * 2 + validationWork, validationNodes))) {
      failure = { kind: 'size', what: 'compound payload reservation exceeds remaining budget' }
    }
    if (failure) failures.set(row.id, failure)
    else {
      work.materialize(payload)
      work.visit(payload * 2 + validationWork, validationNodes)
      admitted.push(row)
      assessmentById.set(row.id, assessment)
    }
  }
  if (admitted.length === 0) return { notes, unavailable: failures }

  work.sql('data')
  const payloads = await executor.execute(sql`
    SELECT n.id,
      CASE WHEN pg_column_compression(n.frontmatter) IS NULL AND pg_column_size(n.frontmatter) <= ${LIMIT.frontmatter}
        THEN n.frontmatter ELSE NULL::jsonb END AS frontmatter,
      CASE WHEN pg_column_compression(n.frontmatter_src) IS NULL AND pg_column_size(n.frontmatter_src) <= ${LIMIT.frontmatter}
        THEN n.frontmatter_src ELSE NULL::json END AS "frontmatterSrc",
      CASE WHEN octet_length(n.body) <= ${LIMIT.body} THEN n.body ELSE NULL END AS body
    FROM notes n JOIN ${selectedKeys(admitted)} ON n.id = k.id AND n.vault_id = k.vault_id
    WHERE n.deleted_at IS NULL`) as unknown as Payload[]
  for (const payload of payloads) {
    const row = metadataById.get(payload.id)!
    const assessment = assessmentById.get(payload.id)!
    const source: JsonShape = payload.frontmatterSrc === null ? { nodes: 0 } : jsonShape(payload.frontmatterSrc)
    let failure = source.failure
    // YAML block scalars also pay indentation at every physical line, unlike JSON strings.
    const yamlUpper = (6 + 2 * assessment.depth) * row.fmBytes + 64 * assessment.nodes + 1024
    const canonicalUpper = yamlUpper + row.bodyBytes + 8
    const renderNodes = (assessment.nodes + source.nodes) * 5
    const renderWork = canonicalUpper * 6 + (row.fmBytes + row.srcBytes) * 12 + renderNodes * 16
    if (!failure && canonicalUpper > LIMIT.canonical) failure = unavailable('canonical YAML upper bound cannot be admitted')
    if (!failure && (!work.canMaterialize(canonicalUpper) || !work.canVisit(renderWork, renderNodes))) {
      failure = { kind: 'size', what: 'compound canonical rendering reservation exceeds remaining budget' }
    }
    if (failure) { failures.set(row.id, failure); continue }
    work.materialize(canonicalUpper)
    work.visit(renderWork, renderNodes)
    const canonical = renderNoteFile(payload)
    const bytes = Buffer.byteLength(canonical)
    if (bytes > LIMIT.canonical) {
      failures.set(row.id, oversized('canonical note bytes', bytes, LIMIT.canonical))
      continue
    }
    const prefix = canonical.slice(0, canonical.length - payload.body.length)
    const headerLines = totalLines(prefix)
    const bodyLines = totalLines(payload.body)
    const sha256 = createHash('sha256').update(canonical).digest('hex')
    notes.set(row.id, {
      id: row.id, vaultId: row.vaultId, path: row.path!, seq: row.seq, updatedAt: new Date(row.updatedAt),
      body: payload.body, bodyStartLine: headerLines + 1,
      lines: headerLines + bodyLines, bodyLines,
      source: { vaultId: row.vaultId, path: row.path!, id: row.id, seq: row.seq, sha256, format: 'okf-render-v1' },
    })
  }
  return { notes, unavailable: failures }
}
