import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { sql as client } from '../db/client.js'
import type { McpAuth } from '../vaults/mcp-connection-routes.js'
import type { CacheResources, Epochs } from '../cache/key.js'
import { McpToolError } from './errors.js'
import { EXPLAIN_LIMITS, ExplainWork, explainTooLarge } from './explain-work.js'

export type CompoundRecovery = { knownAccessible: boolean; suggestions: string[]; oversized: boolean; overflow: boolean }
const dialect = new PgDialect()

/** One snapshot of the live caller, grants and requested resource epochs. */
export async function compoundPermissions(
  auth: McpAuth,
  work: ExplainWork,
  target?: { vaultId?: string; repositoryId?: string; citations: boolean },
  resources?: CacheResources,
  recovery?: { kind: 'vault' | 'repository'; given: string | null },
): Promise<{ permission: string; resources: CacheResources; epochs: Epochs; recovery?: CompoundRecovery }> {
  const c = auth.connection
  const epochCount = (resources?.vaultIds.length ?? 0) + (resources?.repositoryIds.length ?? 0)
  if (epochCount > EXPLAIN_LIMITS.resources) explainTooLarge('resources', epochCount, EXPLAIN_LIMITS.resources)
  const selectedBound = target?.citations ? EXPLAIN_LIMITS.resources + 1 : target?.vaultId ? 1 : 0
  const wireBound = selectedBound * 40 + epochCount * 80 + 512 + (recovery ? 5 * (6 * EXPLAIN_LIMITS.text + 128) : 0)
  work.materialize(wireBound)
  work.visit(wireBound * 2)
  work.materialize(work.json(c.allowedTools))
  work.sql('permission')

  const access = (kind: 'vault' | 'repository', id: string | null) => {
    const table = kind === 'vault' ? sql`vaults` : sql`repositories`
    const shares = kind === 'vault' ? sql`vault_shares` : sql`repository_shares`
    const resourceId = kind === 'vault' ? sql`s.vault_id` : sql`s.repository_id`
    const active = kind === 'vault' ? sql`AND r.deleted_at IS NULL` : sql``
    return sql`EXISTS (SELECT 1 FROM ${table} r, caller c WHERE r.id = ${id}::uuid ${active} AND
      (r.owner_id = c.user_id OR EXISTS (SELECT 1 FROM ${shares} s WHERE ${resourceId} = r.id AND
        ((s.grantee_type = 'user' AND s.grantee_id = c.user_id) OR
         (s.grantee_type = 'team' AND EXISTS (SELECT 1 FROM team_memberships m WHERE m.team_id = s.grantee_id AND m.user_id = c.user_id))))))`
  }
  // Each indexed grant source is bounded independently before the union; duplicates cannot hide overflow.
  const candidates = (kind: 'vault' | 'repository') => {
    const table = kind === 'vault' ? sql`vaults` : sql`repositories`
    const shares = kind === 'vault' ? sql`vault_shares` : sql`repository_shares`
    const resourceId = kind === 'vault' ? sql`s.vault_id` : sql`s.repository_id`
    const earlierResourceId = kind === 'vault' ? sql`earlier.vault_id` : sql`earlier.repository_id`
    const active = kind === 'vault' ? sql`AND r.deleted_at IS NULL` : sql``
    return sql`
      (SELECT r.id FROM ${table} r JOIN caller c ON r.owner_id = c.user_id WHERE true ${active} LIMIT 257)
      UNION
      (SELECT r.id FROM ${shares} s JOIN caller c ON s.grantee_type = 'user' AND s.grantee_id = c.user_id
        JOIN ${table} r ON r.id = ${resourceId} WHERE true ${active} LIMIT 257)
      UNION
      (SELECT r.id FROM team_memberships m JOIN caller c ON m.user_id = c.user_id
        JOIN ${shares} s ON s.grantee_type = 'team' AND s.grantee_id = m.team_id
        JOIN ${table} r ON r.id = ${resourceId}
        WHERE true ${active} AND NOT EXISTS (
          SELECT 1 FROM ${shares} earlier
          JOIN team_memberships em ON em.team_id = earlier.grantee_id AND em.user_id = c.user_id
          WHERE ${earlierResourceId} = r.id AND earlier.grantee_type = 'team' AND earlier.grantee_id < s.grantee_id
        ) LIMIT 257)`
  }
  const selected = target?.citations
    ? sql`SELECT id FROM (${candidates('vault')}) candidates LIMIT 257`
    : target?.vaultId ? sql`SELECT ${target.vaultId}::uuid AS id WHERE ${access('vault', target.vaultId)}` : sql`SELECT NULL::uuid AS id WHERE false`
  const pin = recovery && c.scope === recovery.kind ? (recovery.kind === 'vault' ? c.vaultId : c.repositoryId) : null
  const recoveryCandidates = recovery ? (pin
    ? sql`SELECT ${pin}::uuid AS id WHERE ${access(recovery.kind, pin)}`
    : candidates(recovery.kind)) : sql``
  const recoveryColumns = recovery ? sql`,
    ${access(recovery.kind, recovery.given)} AS known,
    (SELECT count(*) > 256 FROM (SELECT id FROM recovery_candidates LIMIT 257) bounded) AS hints_overflow,
    (SELECT coalesce(bool_or(h.bad), false) FROM recovery_names h) AS hints_oversized,
    (SELECT coalesce(jsonb_agg(jsonb_build_object('id', h.id, 'name', h.name) ORDER BY h.name COLLATE "C", h.id), '[]'::jsonb)
      FROM (SELECT id, name FROM recovery_names WHERE NOT bad ORDER BY name COLLATE "C", id LIMIT 5) h) AS hints` : sql``
  const livePin = c.scope === 'vault' ? access('vault', c.vaultId) : c.scope === 'repository' ? access('repository', c.repositoryId) : sql`true`
  const statement = sql`
    WITH caller AS (
      SELECT c.* FROM mcp_connections c JOIN users u ON u.id = c.user_id
      WHERE c.id = ${c.id} AND c.user_id = ${auth.user.id} AND u.status = 'active'
        AND c.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at > now())
        AND c.scope = ${c.scope} AND c.vault_id IS NOT DISTINCT FROM ${c.vaultId}::uuid
        AND c.repository_id IS NOT DISTINCT FROM ${c.repositoryId}::uuid
        AND c.access = ${c.access} AND c.profile = ${c.profile}
        AND coalesce(to_jsonb(c.allowed_tools), 'null'::jsonb) = ${JSON.stringify(c.allowedTools)}::jsonb
    ), selected_vaults AS (${selected}) ${recovery ? sql`,
      recovery_candidates AS MATERIALIZED (SELECT id FROM (${recoveryCandidates}) bounded LIMIT 257),
      recovery_names AS MATERIALIZED (
        SELECT r.id, CASE WHEN octet_length(r.name) <= ${EXPLAIN_LIMITS.text} THEN r.name END AS name,
          octet_length(r.name) > ${EXPLAIN_LIMITS.text} AS bad
        FROM recovery_candidates c JOIN ${recovery.kind === 'vault' ? sql`vaults` : sql`repositories`} r ON r.id = c.id
      )` : sql``}
    SELECT coalesce((SELECT permission_epoch::text FROM instance_state WHERE id = 'singleton'), '0') AS permission,
      EXISTS (SELECT 1 FROM caller) AND ${livePin} AS live,
      ${target?.vaultId ? access('vault', target.vaultId) : sql`true`} AS vault_ok,
      ${target?.repositoryId ? access('repository', target.repositoryId) : sql`true`} AS repo_ok,
      ARRAY(SELECT id::text FROM selected_vaults) AS selected,
      (SELECT coalesce(jsonb_object_agg(v.id, coalesce(e.epoch, 0)::text), '{}'::jsonb) FROM vaults v LEFT JOIN index_epochs e ON e.scope = 'vault' AND e.scope_id = v.id
        WHERE v.id = ANY(${`{${resources?.vaultIds.join(',') ?? ''}}`}::uuid[])) AS vaults,
      (SELECT coalesce(jsonb_object_agg(r.id, coalesce(e.epoch, 0)::text), '{}'::jsonb) FROM repositories r LEFT JOIN index_epochs e ON e.scope = 'repository' AND e.scope_id = r.id
        WHERE r.id = ANY(${`{${resources?.repositoryIds.join(',') ?? ''}}`}::uuid[])) AS repositories
      ${recoveryColumns}`
  const compiled = dialect.sqlToQuery(statement)
  const query = client.unsafe(compiled.sql, compiled.params as never[])
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new McpToolError('BUSY', 'permission check timed out; retry'))
      try {
        void Promise.resolve(query.cancel()).catch(() => {
          console.error('permission query cancellation failed')
        })
      } catch {
        console.error('permission query cancellation failed')
      }
    }, 5000)
  })
  let rows: Array<{ permission: string; live: boolean; vault_ok: boolean; repo_ok: boolean; selected: string[]; vaults: Record<string, string>; repositories: Record<string, string>; known?: boolean; hints_overflow?: boolean; hints_oversized?: boolean; hints?: Array<{ id: string; name: string }> }>
  try {
    rows = await Promise.race([query, deadline]) as unknown as typeof rows
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  const [row] = rows
  if (!row?.live) throw new McpToolError('TOOL_NOT_ALLOWED', 'connection or pinned resource is no longer authorized')
  if (!row.vault_ok || !row.repo_ok) throw new McpToolError('NOT_FOUND', 'not found')
  const vaultIds = row.selected
  for (const id of vaultIds) work.string(id, 36, 'vault id')
  if (target?.repositoryId) work.string(target.repositoryId, 36, 'repository id')
  if (vaultIds.length + (target?.repositoryId ? 1 : 0) > EXPLAIN_LIMITS.resources) explainTooLarge('resources', vaultIds.length + (target?.repositoryId ? 1 : 0), EXPLAIN_LIMITS.resources)
  const resolved = resources ?? { vaultIds, repositoryIds: target?.repositoryId ? [target.repositoryId] : [] }
  const epochs = { permission: row.permission, vaults: row.vaults, repositories: row.repositories }
  work.json(epochs, 2)
  if (recovery) {
    const hints = row.hints ?? []
    const suggestions = hints.map((hint) => `${hint.id} (${hint.name})`)
    work.json(suggestions, 2)
    return { permission: row.permission, resources: resolved, epochs, recovery: { knownAccessible: row.known === true, suggestions, oversized: row.hints_oversized === true, overflow: row.hints_overflow === true } }
  }
  return { permission: row.permission, resources: resolved, epochs }
}
