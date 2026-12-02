import { sql } from 'drizzle-orm'
import { db } from '../db/client.js'
import type { McpAuth } from '../vaults/mcp-connection-routes.js'
import type { CacheResources, Epochs } from '../cache/key.js'
import { McpToolError } from './errors.js'
import { EXPLAIN_LIMITS, ExplainWork, explainTooLarge } from './explain-work.js'

/** One snapshot of the live caller, grants and requested resource epochs. */
export async function compoundPermissions(
  auth: McpAuth,
  work: ExplainWork,
  target?: { vaultId?: string; repositoryId?: string; citations: boolean },
  resources?: CacheResources,
  recovery?: { kind: 'vault' | 'repository'; given: string | null },
): Promise<{ permission: string; resources: CacheResources; epochs: Epochs; recovery?: { knownAccessible: boolean; suggestions: string[]; oversized: boolean } }> {
  const c = auth.connection
  const epochCount = (resources?.vaultIds.length ?? 0) + (resources?.repositoryIds.length ?? 0)
  if (epochCount > EXPLAIN_LIMITS.resources) explainTooLarge('resources', epochCount, EXPLAIN_LIMITS.resources)
  const selectedBound = target?.citations ? EXPLAIN_LIMITS.resources + 1 : target?.vaultId ? 1 : 0
  const wireBound = selectedBound * 40 + epochCount * 80 + 512 + (recovery ? 5 * (6 * EXPLAIN_LIMITS.text + 128) : 0)
  work.materialize(wireBound)
  work.visit(wireBound * 2)
  work.materialize(work.json(c.allowedTools))
  work.sql('permission')
  const readable = recovery?.kind === 'vault' ? sql`readable_vaults` : sql`readable_repos`
  const table = recovery?.kind === 'vault' ? sql`vaults` : sql`repositories`
  const pin = recovery && c.scope === recovery.kind ? (recovery.kind === 'vault' ? c.vaultId : c.repositoryId) : null
  const recoveryColumns = recovery ? sql`,
      (${recovery.given}::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM ${readable} WHERE id = ${recovery.given}::uuid)) AS known,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('id', h.id, 'name', h.name, 'bad', h.bad) ORDER BY h.sort_name COLLATE "C", h.id), '[]'::jsonb)
        FROM (SELECT r.id, r.name AS sort_name,
          CASE WHEN octet_length(r.name) <= ${EXPLAIN_LIMITS.text} THEN r.name END AS name,
          octet_length(r.name) > ${EXPLAIN_LIMITS.text} AS bad
          FROM ${table} r JOIN ${readable} a ON a.id = r.id
          WHERE (${pin}::uuid IS NULL OR r.id = ${pin}::uuid)
          ORDER BY r.name COLLATE "C", r.id LIMIT 5) h) AS hints` : sql``
  const [row] = await db.execute(sql`
    WITH caller AS (
      SELECT c.* FROM mcp_connections c JOIN users u ON u.id = c.user_id
      WHERE c.id = ${c.id} AND c.user_id = ${auth.user.id} AND u.status = 'active'
        AND c.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at > now())
        AND c.scope = ${c.scope} AND c.vault_id IS NOT DISTINCT FROM ${c.vaultId}::uuid
        AND c.repository_id IS NOT DISTINCT FROM ${c.repositoryId}::uuid
        AND c.access = ${c.access} AND c.profile = ${c.profile}
        AND coalesce(to_jsonb(c.allowed_tools), 'null'::jsonb) = ${JSON.stringify(c.allowedTools)}::jsonb
    ), readable_vaults AS (
      SELECT v.id FROM vaults v, caller c WHERE v.deleted_at IS NULL AND (
        v.owner_id = c.user_id OR EXISTS (SELECT 1 FROM vault_shares s
          WHERE s.vault_id = v.id AND ((s.grantee_type = 'user' AND s.grantee_id = c.user_id)
            OR (s.grantee_type = 'team' AND EXISTS (SELECT 1 FROM team_memberships m WHERE m.team_id = s.grantee_id AND m.user_id = c.user_id)))))
    ), readable_repos AS (
      SELECT r.id FROM repositories r, caller c WHERE r.owner_id = c.user_id OR EXISTS (
        SELECT 1 FROM repository_shares s WHERE s.repository_id = r.id AND
          ((s.grantee_type = 'user' AND s.grantee_id = c.user_id) OR
           (s.grantee_type = 'team' AND EXISTS (SELECT 1 FROM team_memberships m WHERE m.team_id = s.grantee_id AND m.user_id = c.user_id))))
    ), selected_vaults AS (
      SELECT id FROM readable_vaults WHERE ${target?.citations === true} OR id = ${target?.vaultId ?? null}::uuid ORDER BY id LIMIT 257
    )
    SELECT coalesce((SELECT permission_epoch::text FROM instance_state WHERE id = 'singleton'), '0') AS permission,
      EXISTS (SELECT 1 FROM caller c WHERE
        (c.scope = 'account' OR (c.scope = 'vault' AND EXISTS (SELECT 1 FROM readable_vaults v WHERE v.id = c.vault_id))
          OR (c.scope = 'repository' AND EXISTS (SELECT 1 FROM readable_repos r WHERE r.id = c.repository_id)))) AS live,
      (${target?.vaultId ?? null}::uuid IS NULL OR EXISTS (SELECT 1 FROM readable_vaults WHERE id = ${target?.vaultId ?? null}::uuid)) AS vault_ok,
      (${target?.repositoryId ?? null}::uuid IS NULL OR EXISTS (SELECT 1 FROM readable_repos WHERE id = ${target?.repositoryId ?? null}::uuid)) AS repo_ok,
      ARRAY(SELECT id::text FROM selected_vaults) AS selected,
      (SELECT coalesce(jsonb_object_agg(v.id, coalesce(e.epoch, 0)::text), '{}'::jsonb) FROM vaults v LEFT JOIN index_epochs e ON e.scope = 'vault' AND e.scope_id = v.id
        WHERE v.id = ANY(${`{${resources?.vaultIds.join(',') ?? ''}}`}::uuid[])) AS vaults,
      (SELECT coalesce(jsonb_object_agg(r.id, coalesce(e.epoch, 0)::text), '{}'::jsonb) FROM repositories r LEFT JOIN index_epochs e ON e.scope = 'repository' AND e.scope_id = r.id
        WHERE r.id = ANY(${`{${resources?.repositoryIds.join(',') ?? ''}}`}::uuid[])) AS repositories
      ${recoveryColumns}
  `) as unknown as Array<{ permission: string; live: boolean; vault_ok: boolean; repo_ok: boolean; selected: string[]; vaults: Record<string, string>; repositories: Record<string, string>; known?: boolean; hints?: Array<{ id: string; name: string | null; bad: boolean }> }>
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
    const suggestions = hints.filter((hint) => !hint.bad).map((hint) => `${hint.id} (${hint.name})`)
    work.json(suggestions, 2)
    return { permission: row.permission, resources: resolved, epochs, recovery: { knownAccessible: row.known === true, suggestions, oversized: hints.some((hint) => hint.bad) } }
  }
  return { permission: row.permission, resources: resolved, epochs }
}
