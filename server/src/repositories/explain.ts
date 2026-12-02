import { createHash } from 'node:crypto'
import { sql, type SQL } from 'drizzle-orm'
import { db } from '../db/client.js'
import { location, totalLines } from '../text/lines.js'
import { EXTRACTOR_VERSION } from './extraction.js'
import { CHUNK_VERSION } from '../search/embed-key.js'
import { SYMBOL_NAME } from './code-edges.js'
import { isSymbolId } from './code-queries.js'
import { McpToolError } from '../mcp/errors.js'
import { EXPLAIN_LIMITS, ExplainWork, explainTooLarge, explainUnavailable } from '../mcp/explain-work.js'
import type { ExplainCodeTarget } from '../mcp/explain-target.js'
import { linkTargetsOf, repoLinkTarget } from '../graph/assemble.js'
import { loadExplainNotePresentations, type ExplainNoteFailure, type ExplainNotePresentation } from './explain-note-presentation.js'

export type ExplainScope = { repositoryId: string; vaultIds: readonly string[] } | { vaultId: string }
export type ExplainSource =
  | { repositoryId: string; path: string; sha256: string; tree: string | null }
  | { vaultId: string; path: string; id: string; seq: string; sha256: string; format: 'okf-render-v1' }
export interface ExplainItem extends Record<string, unknown> {
  id: string
  at: string
  source: ExplainSource
  col?: number
}
export interface ExplainData {
  kind: 'symbol' | 'range' | 'note' | 'candidates' | 'empty'
  target: Record<string, unknown> | null
  candidates: ExplainItem[]
  definitions: ExplainItem[]
  callers: ExplainItem[]
  tests: ExplainItem[]
  cites: ExplainItem[]
  incomplete: boolean
  transient: boolean
  extra: Record<string, unknown>
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type FileKey = { id: string; path: string | null; bytes: number; current: boolean; tree: string | null; commit: string | null; badKey: boolean; updated: string }
type DefinitionKey = { id: string; fileId: string; blockId: string | null; path: string | null; name: string | null; symbol: string | null; kind: string | null; line: number; endLine: number; snippet: string | null; unsafe: boolean; current: boolean }
type FileSnapshot = { id: string; path: string; content: string; lines: number; source: Extract<ExplainSource, { repositoryId: string }>; updated: string }
type SiteKey = { fileId: string; line: number; col: number; kind: string; confidence: string; context: string | null; symbol: string | null; sourceBlock: string | null; targetFile: string | null; targetBlock: string | null; targetName: string | null; targetQualified: string | null; via: string | null; unsafe: boolean; overflow: boolean }

const blank = (kind: ExplainData['kind']): ExplainData => ({ kind, target: null, candidates: [], definitions: [], callers: [], tests: [], cites: [], incomplete: false, transient: false, extra: {} })
const idArray = (ids: readonly string[]) => sql`ARRAY[${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[]`
const reserve = (work: ExplainWork, bytes: number) => { work.materialize(bytes); work.visit(bytes) }
const definitionCapacity = 51 * (EXPLAIN_LIMITS.codePath + 5 * EXPLAIN_LIMITS.text + 256)
const siteCapacity = 10 * (EXPLAIN_LIMITS.text * 8 + 512) + 256
function checkRowCapacity(work: ExplainWork, capacity: number): void {
  if (!work.canMaterialize(capacity) || !work.canVisit(capacity * 2)) {
    work.materialize(capacity)
    work.visit(capacity * 2)
  }
}
function chargeRows(work: ExplainWork, rows: readonly unknown[], fields: readonly string[]): void {
  let bytes = rows.length * 256
  for (const row of rows) for (const field of fields) {
    const value = (row as Record<string, unknown>)[field]
    if (typeof value === 'string') bytes += Buffer.byteLength(value)
  }
  work.materialize(bytes)
  work.visit(bytes * 2)
}
function dataFailure(error: unknown): never {
  let current = error
  while (current && typeof current === 'object') {
    if ('code' in current && current.code === '57014') throw new McpToolError('BUSY', 'compound data query timed out', { retryable: false })
    current = 'cause' in current ? current.cause : null
  }
  throw error
}
const query = async <T>(tx: Tx, work: ExplainWork, statement: SQL): Promise<T[]> => {
  work.sql('data')
  try {
    return await tx.execute(statement) as unknown as T[]
  } catch (error) {
    const cause = error instanceof Error ? error.cause : null
    if (cause && typeof cause === 'object' && 'code' in cause && cause.code === '57014')
      throw new McpToolError('BUSY', 'compound data query timed out', { retryable: false })
    throw error
  }
}

const fileColumns = sql`
  f.id, CASE WHEN octet_length(f.path) <= ${EXPLAIN_LIMITS.codePath} THEN f.path END AS path,
  octet_length(f.content) AS bytes,
  (f.extracted_hash = f.content_hash AND f.extractor_version = ${EXTRACTOR_VERSION} AND f.chunk_version = ${CHUNK_VERSION}) AS current,
  CASE WHEN octet_length(r.tree_hash) <= ${EXPLAIN_LIMITS.text} THEN r.tree_hash END AS tree,
  CASE WHEN octet_length(r.last_synced_commit) <= ${EXPLAIN_LIMITS.text} THEN r.last_synced_commit END AS commit,
  (coalesce(octet_length(r.tree_hash) > ${EXPLAIN_LIMITS.text}, false) OR coalesce(octet_length(r.last_synced_commit) > ${EXPLAIN_LIMITS.text}, false)) AS "badKey",
  f.updated_at::text AS updated`

async function snapshots(tx: Tx, work: ExplainWork, repositoryId: string, keys: FileKey[], target: boolean): Promise<Map<string, FileSnapshot>> {
  const accepted: FileKey[] = []
  for (const key of keys) {
    if (!key.path || key.badKey || !key.current || key.bytes > EXPLAIN_LIMITS.code) {
      if (target) {
        if (!key.path || key.badKey) throw new McpToolError('TOO_LARGE', 'stored code identity exceeds compound limits', { rule: 'size-exceeded', retryable: false })
        if (key.bytes > EXPLAIN_LIMITS.code) explainTooLarge('code file bytes', key.bytes, EXPLAIN_LIMITS.code)
        throw new McpToolError('BUSY', 'code extraction is not current')
      }
      continue
    }
    // One transfer, UTF-8 decoding, line counting and SHA-256; all are reserved first.
    const visits = key.bytes * 3 + key.path.length * 3 + 256
    if (!work.canMaterialize(key.bytes) || !work.canVisit(visits)) {
      if (target) { work.materialize(key.bytes); work.visit(visits) }
      continue
    }
    work.materialize(key.bytes)
    work.visit(visits)
    accepted.push(key)
  }
  if (!accepted.length) return new Map()
  const rows = await query<{ id: string; content: string }>(tx, work, sql`
    SELECT f.id, CASE WHEN octet_length(f.content) <= ${EXPLAIN_LIMITS.code} THEN f.content END AS content
    FROM repository_files f WHERE f.id = ANY(${idArray(accepted.map((k) => k.id))})`)
  const contents = new Map(rows.map((r) => [r.id, r.content]))
  const result = new Map<string, FileSnapshot>()
  for (const key of accepted) {
    const content = contents.get(key.id)
    if (content === undefined || content === null || !key.path) continue
    result.set(key.id, { id: key.id, path: key.path, content, lines: totalLines(content), updated: key.updated,
      source: { repositoryId, path: key.path, sha256: createHash('sha256').update(content, 'utf8').digest('hex'), tree: key.tree } })
  }
  return result
}

async function fileKeys(tx: Tx, work: ExplainWork, repositoryId: string, where: SQL, max: number): Promise<FileKey[]> {
  reserve(work, max * (EXPLAIN_LIMITS.codePath + 2 * EXPLAIN_LIMITS.text + 256))
  return query<FileKey>(tx, work, sql`SELECT ${fileColumns} FROM repository_files f JOIN repositories r ON r.id = f.repository_id
    WHERE f.repository_id = ${repositoryId} AND ${where} LIMIT ${max}`)
}

async function definitionKeys(tx: Tx, work: ExplainWork, repositoryId: string, match: SQL, order: SQL): Promise<DefinitionKey[]> {
  checkRowCapacity(work, definitionCapacity)
  const rows = await query<DefinitionKey>(tx, work, sql`
    WITH keys AS MATERIALIZED (
      SELECT b.id, b.owner_id, b.block_id, f.path, b.inner_path, ${SYMBOL_NAME} AS name, b.symbol_kind,
        b.start_line, b.end_line, b.snippet, (b.owner_version = f.content_hash) AS current,
        row_number() OVER (ORDER BY ${order}) AS n
      FROM blocks b JOIN repository_files f ON f.id = b.owner_id
      WHERE b.owner_type = 'code' AND b.container_id = ${repositoryId} AND b.kind = 'symbol' AND ${match}
      ORDER BY ${order} LIMIT 51
    )
    SELECT id, owner_id AS "fileId", start_line AS line, end_line AS "endLine", current,
      CASE WHEN n <= 50 AND octet_length(block_id) <= ${EXPLAIN_LIMITS.text} THEN block_id END AS "blockId",
      CASE WHEN n <= 50 AND octet_length(path) <= ${EXPLAIN_LIMITS.codePath} THEN path END AS path,
      CASE WHEN n <= 50 AND octet_length(name) <= ${EXPLAIN_LIMITS.text} THEN name END AS name,
      CASE WHEN n <= 50 AND octet_length(inner_path) <= ${EXPLAIN_LIMITS.text} THEN inner_path END AS symbol,
      CASE WHEN n <= 50 AND octet_length(symbol_kind) <= ${EXPLAIN_LIMITS.text} THEN symbol_kind END AS kind,
      CASE WHEN n <= 50 AND octet_length(snippet) <= ${EXPLAIN_LIMITS.text} THEN snippet END AS snippet,
      (n <= 50 AND (octet_length(block_id) > ${EXPLAIN_LIMITS.text} OR octet_length(path) > ${EXPLAIN_LIMITS.codePath}
        OR octet_length(name) > ${EXPLAIN_LIMITS.text} OR octet_length(inner_path) > ${EXPLAIN_LIMITS.text}
        OR octet_length(symbol_kind) > ${EXPLAIN_LIMITS.text} OR octet_length(snippet) > ${EXPLAIN_LIMITS.text})) AS unsafe
    FROM keys ORDER BY n`)
  chargeRows(work, rows, ['blockId', 'path', 'name', 'symbol', 'kind', 'snippet'])
  return rows
}

function definitionItem(key: DefinitionKey, file: FileSnapshot): ExplainItem {
  const sig = key.snippet?.split('\n').find((line) => line.trim())?.trim()
  return { id: key.id, at: location(file.path, key.line, key.endLine), source: file.source,
    name: key.name, kind: key.kind, ...(sig ? { sig } : {}) }
}

async function siteKeys(tx: Tx, work: ExplainWork, repositoryId: string, definitions: DefinitionKey[]): Promise<SiteKey[]> {
  if (!definitions.length) return []
  checkRowCapacity(work, siteCapacity)
  const rows = await query<SiteKey>(tx, work, sql`
    WITH selected AS MATERIALIZED (SELECT id, owner_id, block_id, inner_path,
        CASE WHEN symbol_parent IS NULL THEN inner_path ELSE substr(inner_path, length(symbol_parent) + 2) END AS name
      FROM blocks WHERE id = ANY(${idArray(definitions.map((d) => d.id))}) ),
    matched AS MATERIALIZED (
      SELECT e.*, sf.path, sb.inner_path AS symbol,
        row_number() OVER (PARTITION BY e.kind ORDER BY (e.confidence = 'resolved') DESC, sf.path COLLATE "C", e.line, e.col, e.kind,
          e.source_file_id, e.source_block_id COLLATE "C" NULLS FIRST, e.target_file_id, e.target_block_id COLLATE "C" NULLS FIRST,
          e.target_name COLLATE "C", e.target_qualified COLLATE "C" NULLS FIRST, e.via COLLATE "C" NULLS FIRST) AS n
      FROM code_edges e JOIN repository_files sf ON sf.id = e.source_file_id
      LEFT JOIN blocks sb ON sb.owner_type = 'code' AND sb.owner_id = e.source_file_id AND sb.block_id = e.source_block_id
      WHERE e.repository_id = ${repositoryId} AND e.kind IN ('call', 'test')
        AND NOT (e.confidence = 'textual' AND e.member AND e.kind = 'call')
        AND NOT (e.confidence = 'textual' AND e.via IS NOT NULL AND sf.language IN ('typescript','javascript')
          AND NOT EXISTS (SELECT 1 FROM repository_file_imports i WHERE i.source_file_id = e.source_file_id AND i.target_path = e.via AND i.resolved_target_file_id IS NOT NULL))
        AND EXISTS (SELECT 1 FROM selected d WHERE
          (e.target_file_id = d.owner_id AND (e.target_block_id = d.block_id OR EXISTS
            (SELECT 1 FROM blocks tb WHERE tb.owner_type = 'code' AND tb.owner_id = d.owner_id AND tb.block_id = e.target_block_id AND tb.inner_path = d.inner_path)))
          OR (e.target_file_id IS NULL AND e.target_name = d.name AND (e.target_qualified IS NULL OR e.target_qualified = d.inner_path)))
    )
    SELECT source_file_id AS "fileId", line, col, kind, confidence,
      (n > CASE WHEN kind = 'call' THEN 6 ELSE 4 END) AS overflow,
      CASE WHEN n <= CASE WHEN kind = 'call' THEN 6 ELSE 4 END AND octet_length(context) <= ${EXPLAIN_LIMITS.text} THEN context END AS context,
      CASE WHEN n <= CASE WHEN kind = 'call' THEN 6 ELSE 4 END AND octet_length(symbol) <= ${EXPLAIN_LIMITS.text} THEN symbol END AS symbol,
      CASE WHEN n <= CASE WHEN kind = 'call' THEN 6 ELSE 4 END AND octet_length(source_block_id) <= ${EXPLAIN_LIMITS.text} THEN source_block_id END AS "sourceBlock",
      CASE WHEN n <= CASE WHEN kind = 'call' THEN 6 ELSE 4 END THEN target_file_id END AS "targetFile",
      CASE WHEN n <= CASE WHEN kind = 'call' THEN 6 ELSE 4 END AND octet_length(target_block_id) <= ${EXPLAIN_LIMITS.text} THEN target_block_id END AS "targetBlock",
      CASE WHEN n <= CASE WHEN kind = 'call' THEN 6 ELSE 4 END AND octet_length(target_name) <= ${EXPLAIN_LIMITS.text} THEN target_name END AS "targetName",
      CASE WHEN n <= CASE WHEN kind = 'call' THEN 6 ELSE 4 END AND octet_length(target_qualified) <= ${EXPLAIN_LIMITS.text} THEN target_qualified END AS "targetQualified",
      CASE WHEN n <= CASE WHEN kind = 'call' THEN 6 ELSE 4 END AND octet_length(via) <= ${EXPLAIN_LIMITS.text} THEN via END AS via,
      CASE WHEN n <= CASE WHEN kind = 'call' THEN 6 ELSE 4 END THEN
        coalesce(octet_length(context) > ${EXPLAIN_LIMITS.text}, false) OR coalesce(octet_length(symbol) > ${EXPLAIN_LIMITS.text}, false)
        OR coalesce(octet_length(source_block_id) > ${EXPLAIN_LIMITS.text}, false) OR coalesce(octet_length(target_block_id) > ${EXPLAIN_LIMITS.text}, false)
        OR coalesce(octet_length(target_name) > ${EXPLAIN_LIMITS.text}, false) OR coalesce(octet_length(target_qualified) > ${EXPLAIN_LIMITS.text}, false)
        OR coalesce(octet_length(via) > ${EXPLAIN_LIMITS.text}, false) ELSE false END AS unsafe
    FROM matched WHERE (kind = 'call' AND n <= 7) OR (kind = 'test' AND n <= 5) ORDER BY kind, n`)
  chargeRows(work, rows, ['context', 'symbol', 'sourceBlock', 'targetBlock', 'targetName', 'targetQualified', 'via'])
  return rows
}

export async function loadCodeExplanation(repositoryId: string, target: ExplainCodeTarget, selectors: { kind?: string; path?: string }, vaultIds: readonly string[], work: ExplainWork): Promise<ExplainData> {
  return db.transaction(async (tx) => {
    work.sql('data')
    await tx.execute(sql`SET LOCAL statement_timeout = '1000ms'`)
    const data = blank(target.kind === 'range' ? 'range' : 'symbol')
    let keys: DefinitionKey[] = []
    let fileKey: FileKey | undefined
    let targetFile: FileSnapshot | undefined
    if (target.kind !== 'symbol') {
      if (selectors.path !== undefined || selectors.kind !== undefined) throw new McpToolError('INVALID_ARGUMENT', 'located query cannot use path or kind')
      ;[fileKey] = await fileKeys(tx, work, repositoryId, sql`f.path = ${target.path}`, 1)
      if (!fileKey) throw new McpToolError('NOT_FOUND', 'code file not found')
      targetFile = (await snapshots(tx, work, repositoryId, [fileKey], true)).get(fileKey.id)
      if (!targetFile) explainUnavailable('code file presentation')
      const lines = targetFile.lines
      if (target.kind === 'range' && (lines === 0 || target.start > lines)) throw new McpToolError('NOT_FOUND', 'range outside code file')
      const start = target.kind === 'range' ? target.start : target.line
      const end = target.kind === 'range' ? Math.min(target.end ?? lines, lines) : start
      if (Number.isSafeInteger(start) && start > 0 && start <= lines) {
        keys = await definitionKeys(tx, work, repositoryId, sql`b.owner_id = ${fileKey.id} AND b.start_line <= ${end} AND b.end_line >= ${start}`,
          target.kind === 'line' ? sql`b.end_line - b.start_line, b.start_line DESC, b.block_id COLLATE "C"` : sql`b.start_line, b.end_line, ${SYMBOL_NAME} COLLATE "C", b.block_id COLLATE "C"`)
        if (target.kind === 'line') keys = keys.slice(0, 1)
      }
      reserve(work, targetFile.path.length * 3 + 64)
      const at = target.kind === 'range' ? location(targetFile.path, start, end) : lines ? location(targetFile.path, 1, lines) : undefined
      data.target = { source: targetFile.source, ...(at ? { at } : {}), ...(target.kind === 'line' && !keys.length ? { fallback: true } : {}) }
      if (target.kind === 'line' && !lines) data.kind = 'empty'
    } else {
      const match = isSymbolId(target.query)
        ? (/^b_/.test(target.query) ? sql`b.block_id = ${target.query}` : sql`b.id = ${target.query}::uuid`)
        : sql`(${SYMBOL_NAME} = ${target.query} OR b.inner_path = ${target.query})`
      keys = await definitionKeys(tx, work, repositoryId, sql`${match} ${selectors.path === undefined ? sql`` : sql`AND f.path = ${selectors.path}`} ${selectors.kind === undefined ? sql`` : sql`AND b.symbol_kind = ${selectors.kind}`}`,
        sql`f.path COLLATE "C", b.inner_path COLLATE "C", b.start_line, b.end_line, b.id`)
      if (!keys.length) throw new McpToolError('NOT_FOUND', 'symbol not found')
    }
    const overflow = keys.length > 50
    keys = keys.slice(0, 50)
    const ambiguous = target.kind === 'symbol' && new Set(keys.map((key) => `${key.fileId}\0${key.symbol ?? key.id}`)).size > 1
    const referenceDefinitions = target.kind === 'range' || ambiguous
    if (referenceDefinitions) {
      keys = keys.filter((key) => {
        const usable = !key.unsafe && !!key.path && !!key.blockId && !!key.symbol && key.line > 0 && key.endLine >= key.line && key.current
        if (!usable) {
          data.incomplete = true
          data.extra.unavailableDefinitions = Number(data.extra.unavailableDefinitions ?? 0) + 1
          if (!key.current) data.transient = true
        }
        return usable
      })
    } else {
      if (keys.some((key) => key.unsafe || !key.path || !key.blockId || !key.symbol))
        throw new McpToolError('TOO_LARGE', 'stored definition exceeds compound limits', { rule: 'size-exceeded', retryable: false })
      if (keys.some((key) => key.line < 1 || key.endLine < key.line)) explainUnavailable('definition location')
      if (keys.some((key) => !key.current)) throw new McpToolError('BUSY', 'code extraction is not current')
    }
    const missingIds = [...new Set(keys.map((key) => key.fileId).filter((id) => id !== targetFile?.id))]
    const definitionFileBound = missingIds.length * (EXPLAIN_LIMITS.codePath + 2 * EXPLAIN_LIMITS.text + 256)
    const canLoadFiles = work.canMaterialize(definitionFileBound) && work.canVisit(definitionFileBound)
    if (!canLoadFiles && !referenceDefinitions) reserve(work, definitionFileBound)
    const files = missingIds.length && canLoadFiles ? await fileKeys(tx, work, repositoryId, sql`f.id = ANY(${idArray(missingIds)})`, missingIds.length) : []
    const snapshotsById = await snapshots(tx, work, repositoryId, files, !referenceDefinitions)
    if (targetFile) snapshotsById.set(targetFile.id, targetFile)
    const items: ExplainItem[] = []
    const groups = new Map<string, ExplainItem>()
    const unionKeys: DefinitionKey[] = []
    for (const key of keys) {
      const file = snapshotsById.get(key.fileId)
      if (file && key.endLine <= file.lines) unionKeys.push(key)
      const bound = file ? file.path.length * 3 + (key.snippet?.length ?? 0) * 6 + 128 : 0
      const usable = !!file && key.endLine <= file.lines && work.canMaterialize(bound) && work.canVisit(bound)
      if (!usable) {
        if (!referenceDefinitions) {
          if (!file) explainUnavailable('definition file')
          if (key.endLine > file.lines) explainUnavailable('definition location outside file')
          reserve(work, bound)
        }
        data.incomplete = true
        data.extra.unavailableDefinitions = Number(data.extra.unavailableDefinitions ?? 0) + 1
        const meta = files.find((entry) => entry.id === key.fileId)
        if (!file && canLoadFiles && (!meta || !meta.current)) data.transient = true
        continue
      }
      if (!file) continue
      reserve(work, bound)
      const item = definitionItem(key, file)
      items.push(item)
      const group = `${key.fileId}\0${key.symbol}`
      if (!groups.has(group)) groups.set(group, item)
    }
    if (ambiguous) {
      data.kind = 'candidates'
      data.candidates = [...groups.values()]
      data.incomplete ||= overflow
      if (overflow) data.extra.definitionOverflow = true
      return data
    }
    keys = unionKeys
    if (target.kind === 'symbol') data.target = items[0] ?? null
    else if (target.kind === 'line' && items[0]) data.target = items[0]
    data.definitions = items
    data.incomplete ||= overflow
    if (overflow) data.extra.definitionOverflow = true
    const canSites = work.canMaterialize(siteCapacity) && work.canVisit(siteCapacity * 2)
    const sites = keys.length && canSites ? await siteKeys(tx, work, repositoryId, keys) : []
    if (keys.length && !canSites) { data.incomplete = true; data.extra.siteBudget = true }
    const siteFileIds = [...new Set(sites.filter((site) => !site.overflow).map((site) => site.fileId).filter((id) => !snapshotsById.has(id)))]
    const fileBound = siteFileIds.length * (EXPLAIN_LIMITS.codePath + 2 * EXPLAIN_LIMITS.text + 256)
    const canFiles = work.canMaterialize(fileBound) && work.canVisit(fileBound)
    const siteFiles = siteFileIds.length && canFiles
      ? await fileKeys(tx, work, repositoryId, sql`f.id = ANY(${idArray(siteFileIds)})`, siteFileIds.length) : []
    for (const [id, file] of await snapshots(tx, work, repositoryId, siteFiles, false)) snapshotsById.set(id, file)
    for (const site of sites) {
      if (site.overflow) { data.incomplete = true; data.extra[`${site.kind}Overflow`] = true; continue }
      const file = snapshotsById.get(site.fileId)
      if (!file || site.unsafe || site.line < 1 || site.col < 1 || site.line > file.lines) {
        data.incomplete = true
        if (!file && canFiles && !siteFiles.find((key) => key.id === site.fileId)?.current) data.transient = true
        data.extra.unavailableSites = Number(data.extra.unavailableSites ?? 0) + 1
        continue
      }
      const identity = [repositoryId, site.fileId, site.sourceBlock, site.targetFile, site.targetBlock, site.targetName, site.targetQualified, site.via, site.kind, site.line, site.col]
      const identityBound = identity.reduce<number>((size, part) => size + (typeof part === 'string' ? part.length * 6 + 4 : 32), 2)
      const outputBound = identityBound + file.path.length * 3 + 128
      if (!work.canMaterialize(outputBound) || !work.canVisit(outputBound + identityBound)) { data.incomplete = true; data.extra.unavailableSites = Number(data.extra.unavailableSites ?? 0) + 1; continue }
      reserve(work, outputBound)
      work.visit(identityBound)
      const id = createHash('sha256').update(JSON.stringify(identity), 'utf8').digest('hex')
      const item: ExplainItem = { id, at: `${file.path}:${site.line}`, source: file.source,
        col: site.col, kind: site.kind, confidence: site.confidence, context: site.context, ...(site.symbol ? { in: site.symbol } : {}) }
      ;(site.kind === 'call' ? data.callers : data.tests).push(item)
    }
    data.extra.tree = fileKey?.tree ?? files[0]?.tree ?? null
    data.extra.lastSyncCommit = fileKey?.commit ?? files[0]?.commit ?? null
    if (vaultIds.length) {
      const file = targetFile ?? snapshotsById.get(keys[0]?.fileId ?? '')
      if (file) await codeCitations(tx, work, data, repositoryId, file, vaultIds)
    }
    return data
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' }).catch(dataFailure)
}

type CitationKey = { id: string; vaultId: string }
type CitationLink = { id: string; startLine: number; endLine: number; context: string | null; unsafe: boolean }

/** Select distinct source identities before fetching any note or link payload. */
async function citationKeys(tx: Tx, work: ExplainWork, data: ExplainData, predicate: SQL): Promise<CitationKey[]> {
  const keyBound = 257 * (EXPLAIN_LIMITS.notePath + 128)
  const scanAllowance = 512 * 1024
  if (!work.canMaterialize(keyBound) || !work.canVisit(keyBound + scanAllowance)) {
    data.incomplete = true
    data.extra.citationBudget = true
    return []
  }
  reserve(work, keyBound)
  work.visit(scanAllowance)
  const rows = await query<{ id: string | null; vaultId: string | null; scanned: number; bounded: boolean; unavailable: boolean; unlocated: boolean }>(tx, work, sql`
    WITH discovered AS MATERIALIZED (
      SELECT n.id, n.vault_id, n.path
      FROM notes n
      WHERE n.deleted_at IS NULL AND EXISTS (
        SELECT 1 FROM note_links l WHERE l.source_note_id = n.id AND ${predicate}
      )
      ORDER BY n.path COLLATE "C", n.vault_id, n.id LIMIT 257
    ), candidates AS MATERIALIZED (
      SELECT d.id, d.vault_id, d.path, octet_length(d.path) AS path_bytes, octet_length(n.body) AS body_bytes
      FROM discovered d JOIN notes n ON n.id = d.id
      ORDER BY d.path COLLATE "C", d.vault_id, d.id LIMIT 256
    ), planned AS MATERIALIZED (
      SELECT *, sum(CASE WHEN path_bytes <= ${EXPLAIN_LIMITS.notePath} AND body_bytes <= ${EXPLAIN_LIMITS.body}
        THEN body_bytes::bigint * 3 + path_bytes::bigint * 3 + 512 ELSE 512 END)
        OVER (ORDER BY path COLLATE "C", vault_id, id ROWS UNBOUNDED PRECEDING) AS spent
      FROM candidates
    ), assessed AS MATERIALIZED (
      SELECT p.*, CASE WHEN p.spent <= ${scanAllowance} AND p.path_bytes <= ${EXPLAIN_LIMITS.notePath}
          AND p.body_bytes <= ${EXPLAIN_LIMITS.body} THEN
          CASE WHEN n.body = '' THEN 0 ELSE regexp_count(n.body, E'\\n')
            + CASE WHEN right(n.body, 1) = E'\\n' THEN 0 ELSE 1 END END
          ELSE NULL END AS lines
      FROM planned p JOIN notes n ON n.id = p.id
    ), located AS MATERIALIZED (
      SELECT a.id, a.vault_id, a.path FROM assessed a
      JOIN notes n ON n.id = a.id
      WHERE a.lines IS NOT NULL AND EXISTS (
        SELECT 1 FROM note_links l WHERE l.source_note_id = n.id
          AND l.start_line > 0 AND l.end_line >= l.start_line AND l.end_line <= a.lines AND ${predicate}
      )
    ), selected AS MATERIALIZED (
      SELECT id, vault_id, path FROM located ORDER BY path COLLATE "C", vault_id, id LIMIT 51
    ), summary AS (
      SELECT coalesce(max(CASE WHEN a.spent <= ${scanAllowance} THEN a.spent END), 0)::int AS scanned,
        (coalesce(bool_or(a.spent > ${scanAllowance}), false) OR (SELECT count(*) FROM discovered) > 256) AS bounded,
        coalesce(bool_or(a.spent <= ${scanAllowance} AND (a.path_bytes > ${EXPLAIN_LIMITS.notePath} OR a.body_bytes > ${EXPLAIN_LIMITS.body})), false) AS unavailable,
        coalesce(bool_or(a.lines IS NOT NULL AND NOT EXISTS (SELECT 1 FROM located z WHERE z.id = a.id)), false) AS unlocated
      FROM assessed a
    )
    SELECT s.id, s.vault_id AS "vaultId", summary.scanned, summary.bounded, summary.unavailable, summary.unlocated
    FROM summary LEFT JOIN selected s ON true ORDER BY s.path COLLATE "C", s.vault_id, s.id`)
  const summary = rows[0]
  if (summary) {
    if (summary.bounded) { data.incomplete = true; data.extra.citationBudget = true }
    if (summary.unavailable) { data.incomplete = true; data.extra.unavailableCitations = true }
    if (summary.unlocated) { data.incomplete = true; data.extra.unlocatedCitations = true }
  }
  return rows.flatMap((row) => row.id && row.vaultId ? [{ id: row.id, vaultId: row.vaultId }] : [])
}

async function citationLinks(tx: Tx, work: ExplainWork, data: ExplainData, predicate: SQL, notes: ExplainNotePresentation[]): Promise<Map<string, CitationLink> | null> {
  if (!notes.length) return new Map()
  const bound = notes.length * (EXPLAIN_LIMITS.text + 128)
  if (!work.canMaterialize(bound) || !work.canVisit(bound)) { data.incomplete = true; data.extra.citationBudget = true; return null }
  reserve(work, bound)
  const bounds = sql.join(notes.map((note) => sql`(${note.id}::uuid, ${note.bodyLines}::integer)`), sql`, `)
  const links = await query<CitationLink>(tx, work, sql`
    WITH selected AS MATERIALIZED (
      SELECT DISTINCT ON (n.id) n.id, l.target_path, l.start_line, l.end_line
      FROM (VALUES ${bounds}) AS bounds(id, lines)
      JOIN notes n ON n.id = bounds.id
      JOIN note_links l ON l.source_note_id = n.id
      WHERE n.deleted_at IS NULL AND l.start_line > 0 AND l.end_line >= l.start_line AND l.end_line <= bounds.lines AND ${predicate}
      ORDER BY n.id, l.start_line, l.target_path COLLATE "C"
    )
    SELECT s.id, s.start_line AS "startLine", s.end_line AS "endLine",
      CASE WHEN octet_length(l.context) <= ${EXPLAIN_LIMITS.text} THEN l.context END AS context,
      coalesce(octet_length(l.context) > ${EXPLAIN_LIMITS.text}, false) AS unsafe
    FROM selected s JOIN note_links l ON l.source_note_id = s.id AND l.target_path = s.target_path AND l.start_line = s.start_line`)
  return new Map(links.map((link) => [link.id, link]))
}

function targetFailure(failure: ExplainNoteFailure | undefined): never {
  if (!failure || failure.kind === 'missing') throw new McpToolError('NOT_FOUND', 'note not found')
  if (failure.kind === 'size') {
    if (failure.actual !== undefined && failure.limit !== undefined) explainTooLarge(failure.what, failure.actual, failure.limit)
    throw new McpToolError('TOO_LARGE', failure.what, { rule: 'size-exceeded', retryable: false })
  }
  explainUnavailable(failure.what)
}

async function addCitations(tx: Tx, work: ExplainWork, data: ExplainData, keys: CitationKey[], predicate: SQL, targetUpdated: Date): Promise<void> {
  if (keys.length > EXPLAIN_LIMITS.citations) {
    data.incomplete = true
    data.extra.citationOverflow = true
  }
  const selected = keys.slice(0, EXPLAIN_LIMITS.citations)
  if (!selected.length) return
  const metadataBound = selected.length * 1536
  if (!work.canMaterialize(metadataBound) || !work.canVisit(metadataBound)) {
    data.incomplete = true
    data.extra.unavailableCitations = selected.length
    data.extra.citationBudget = true
    return
  }
  const loaded = await loadExplainNotePresentations(tx, selected, work)
  const links = await citationLinks(tx, work, data, predicate, [...loaded.notes.values()])
  if (!links) { data.extra.unavailableCitations = selected.length; return }
  let unavailable = 0
  let unlocated = 0
  for (const key of selected) {
    const note = loaded.notes.get(key.id)
    if (!note) {
      unavailable++
      const failure = loaded.unavailable.get(key.id)
      if (!failure || failure.kind !== 'size') data.transient = true
      continue
    }
    const link = links.get(key.id)
    if (!link) { unlocated++; continue }
    if (link.unsafe) { unavailable++; continue }
    const locationBound = note.path.length * 3 + 64
    if (!work.canMaterialize(locationBound) || !work.canVisit(locationBound)) { unavailable++; continue }
    reserve(work, locationBound)
    const start = note.bodyStartLine + link.startLine - 1
    const end = note.bodyStartLine + link.endLine - 1
    data.cites.push({
      id: note.id, at: location(note.path, start, end), source: note.source,
      vault: note.vaultId, fresh: note.updatedAt >= targetUpdated ? 'current' : 'stale', context: link.context,
    })
  }
  if (unavailable) data.extra.unavailableCitations = Number(data.extra.unavailableCitations ?? 0) + unavailable
  if (unlocated) data.extra.unlocatedCitations = Number(data.extra.unlocatedCitations ?? 0) + unlocated
  if (unavailable || unlocated) data.incomplete = true
}

async function codeCitations(tx: Tx, work: ExplainWork, data: ExplainData, repositoryId: string, file: FileSnapshot, vaultIds: readonly string[]): Promise<void> {
  if (!work.canMaterialize(EXPLAIN_LIMITS.text + 64) || !work.canVisit(EXPLAIN_LIMITS.text + 64)) { data.incomplete = true; data.extra.citationBudget = true; return }
  reserve(work, EXPLAIN_LIMITS.text + 64)
  const [repository] = await query<{ name: string | null; tooLarge: boolean }>(tx, work, sql`
    SELECT CASE WHEN octet_length(name) <= ${EXPLAIN_LIMITS.text} THEN name END AS name,
      octet_length(name) > ${EXPLAIN_LIMITS.text} AS "tooLarge"
    FROM repositories WHERE id = ${repositoryId}`)
  if (!repository) throw new McpToolError('NOT_FOUND', 'repository not found')
  if (repository.tooLarge || repository.name === null) { data.incomplete = true; data.extra.unavailableCitations = true; return }
  const bound = 8 * (file.path.length * 3 + repository.name.length * 3 + 128)
  if (!work.canMaterialize(bound) || !work.canVisit(bound)) { data.incomplete = true; data.extra.citationBudget = true; return }
  reserve(work, bound)
  const resolvable = new Map([[repository.name, repositoryId]])
  const targets = ['repo', 'code']
    .flatMap((scheme) => [repository.name!, repositoryId].flatMap((name) => [`${scheme}:${name}/${file.path}`, `${scheme}:${name}:${file.path}`]))
    .filter((value) => repoLinkTarget(value, resolvable, [repositoryId])?.path === file.path)
  if (!targets.length) return
  const targetArray = sql`ARRAY[${sql.join(targets.map((value) => sql`${value}`), sql`, `)}]::text[]`
  const predicate = sql`n.vault_id = ANY(${idArray(vaultIds)}) AND l.target_path = ANY(${targetArray})`
  const keys = await citationKeys(tx, work, data, predicate)
  await addCitations(tx, work, data, keys, predicate, new Date(file.updated))
}

export async function loadNoteExplanation(vaultId: string, canonicalPath: string, work: ExplainWork): Promise<ExplainData> {
  return db.transaction(async (tx) => {
    work.sql('data')
    await tx.execute(sql`SET LOCAL statement_timeout = '1000ms'`)
    reserve(work, 64)
    const [key] = await query<{ id: string }>(tx, work, sql`
      SELECT id FROM notes WHERE vault_id = ${vaultId} AND path = ${canonicalPath} AND deleted_at IS NULL`)
    if (!key) throw new McpToolError('NOT_FOUND', 'note not found')
    const targetLoaded = await loadExplainNotePresentations(tx, [{ id: key.id, vaultId }], work)
    const target: ExplainNotePresentation = targetLoaded.notes.get(key.id) ?? targetFailure(targetLoaded.unavailable.get(key.id))
    const data = blank('note')
    reserve(work, target.path.length * 3 + 64)
    data.target = { id: target.id, at: location(target.path, 1, target.lines), source: target.source }

    const aliasBound = 8 * (canonicalPath.length * 3 + 16)
    if (!work.canMaterialize(aliasBound) || !work.canVisit(aliasBound)) { data.incomplete = true; data.extra.citationBudget = true; return data }
    reserve(work, aliasBound)
    const aliases = linkTargetsOf(canonicalPath)
    const targetArray = sql`ARRAY[${sql.join(aliases.map((alias) => sql`${alias}`), sql`, `)}]::text[]`
    const clean = sql`regexp_replace(regexp_replace(a.alias, '^/', ''), '\\.md$', '')`
    const [longPath] = await query<{ exists: boolean }>(tx, work, sql`
      SELECT EXISTS (SELECT 1 FROM notes p WHERE p.vault_id = ${vaultId} AND p.deleted_at IS NULL
        AND octet_length(p.path) > ${EXPLAIN_LIMITS.notePath}) AS exists`)
    if (longPath?.exists) { data.incomplete = true; data.extra.unavailableAliases = true }
    const resolved = await query<{ alias: string }>(tx, work, sql`
      SELECT a.alias FROM unnest(${targetArray}) AS a(alias)
      WHERE ${longPath?.exists ? sql`${clean} = ${canonicalPath} AND` : sql``}
        (SELECT p.path FROM notes p WHERE p.vault_id = ${vaultId} AND p.deleted_at IS NULL
          AND CASE WHEN octet_length(p.path) <= ${EXPLAIN_LIMITS.notePath} THEN
            (p.path = ${clean} OR CASE WHEN position('/' in p.path) > 0 THEN substr(p.path, position('/' in p.path) + 1) ELSE p.path END = ${clean})
            ELSE false END
          ORDER BY (p.path = ${clean}) DESC, p.path COLLATE "C" DESC LIMIT 1) = ${canonicalPath}`)
    const resolvedArray = sql`ARRAY[${sql.join(resolved.map(({ alias }) => sql`${alias}`), sql`, `)}]::text[]`
    const predicate = sql`n.vault_id = ${vaultId} AND n.id <> ${key.id} AND l.target_path = ANY(${resolvedArray})`
    const keys = await citationKeys(tx, work, data, predicate)
    await addCitations(tx, work, data, keys, predicate, target.updatedAt)
    return data
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' }).catch(dataFailure)
}
