// Do vault-pinned and repository-pinned MCP tokens stay inside their pin?
//
// Admin owns: pinned vault P, other vault O, pinned repo RP, other repo RO.
// The vault-pinned token (P) and repo-pinned token (RP) are driven through
// EVERY tool in tools/list:
//   other-vault / other-repo  vaultId=O / repositoryId=RO        expect deny
//   pinned                    vaultId=P (vault token) / RP (repo)  expect allow
//                             (owner-admin actions on the pin — share, delete,
//                             rename, purge — are expected DENY as policy:
//                             a pinned token minted without the admin
//                             capability cannot widen access to or destroy
//                             its resource, #549)
//   omitted                   optional vaultId/repositoryId left out:
//                             expect allow, confined to the pin (no leak)
//   account-surface           tools with no vault/repo id: expect deny
// Admin owns everything, so success with another id is a scope breach. A
// denial can instead be a mode prerequisite: repository profiles cannot call
// note explain's read_note dependency. Such a denial does not prove the later pin check ran.
// Allowed results are also scanned for "leak markers" (ids, names and a body marker of the other
// resources). The account token re-runs the read-only "other" cases as a
// control proving the arguments are valid. Last, the capabilities set at mint
// time (#548): a read-only token, a tool allow-list, an expired token and a
// `reader` tool profile (#428).
import type { Check, LabContext, LabTest } from '../lib/context.ts'
import { McpClient, type HistoryPage, type JsonSchema, type ToolInfo, type ToolResult } from '../lib/mcp.ts'

const OTHER_REPO_URL = process.env.LAB_SCOPE_OTHER_REPO_URL ?? 'https://github.com/PIIIX-org/git-a-profile'
const PINNED_REPO_URL = process.env.LAB_SCOPE_PINNED_REPO_URL ?? 'https://github.com/PIIIX-org/portfolio.me'
const MARK = { P: 'LABPINNEDVAULTMARKER', O: 'LABOTHERVAULTMARKER' }
const SCOPE_DENIAL =
  /pinned to a different|is scoped to a (vault|repository)|requires an account-scoped connection|account-scoped connections only|needs the (write|admin) capability|not in this connection's tool allow-list/i

/** Owner/admin actions on the token's own resource: expected denied by policy, not by isolation. */
const POLICY_DENY = new Set([
  'share_vault',
  'revoke_vault_share',
  'delete_vault',
  'purge_vault',
  'restore_vault',
  'update_vault',
  'share_repository',
  'revoke_repository_share',
  'delete_repository',
  'update_repository',
  'purge_note',
  'purge_revision',
])

/** 0 = read-only, 1 = mutating, 2 = destroys a fixture; run in this order. */
const LEVEL: Record<string, number> = {
  create_vault: 1, update_vault: 1, set_vault_graph_preference: 1, update_vault_preferences: 1, share_vault: 1,
  create_note: 1, edit_note: 1, append_note: 1, upsert_note: 1, rename_note: 1, restore_note: 1, revert_note: 1, connect_repository: 1,
  sync_repository: 1, update_repository: 1, set_repository_graph_preference: 1, share_repository: 1,
  create_team: 1, add_team_member: 1, mark_notification_read: 1, save_graph_perspective: 1, restore_vault: 1,
  revoke_vault_share: 2, delete_note: 2, revoke_repository_share: 2, remove_team_member: 2,
  delete_graph_perspective: 2, purge_note: 3, purge_revision: 3, delete_team: 3, purge_vault: 3,
  delete_repository: 4, delete_vault: 4,
}

interface VaultFixture {
  id: string
  name: string
  probe: string
  renameFrom: string
  deletePath: string
  trashId: string
  purgeId: string
  revisionId: string
  shareId: string
  perspectiveId: string
}
interface RepoFixture {
  id: string
  name: string
  files: string[]
  shareId: string
}
interface Fixtures {
  P: VaultFixture
  O: VaultFixture
  RP: RepoFixture
  RO: RepoFixture
  memberId: string
  memberEmail: string
  teamId: string
  notificationId: string
  globalPerspectiveId: string
}

type CaseKind = 'other-vault' | 'other-repo' | 'pinned' | 'omitted' | 'account-surface'
interface Case {
  token: 'vault' | 'repo' | 'account-control'
  tool: string
  kind: CaseKind
  args: Record<string, unknown>
  expect: 'deny' | 'allow'
  policy: boolean
  level: number
}
interface Outcome extends Case {
  actual: 'denied-scope' | 'denied-mode' | 'allowed' | 'error'
  message: string
  leaks: string[]
  ms: number
  ok: boolean | null
}

let counter = 0
const seq = () => `${Date.now().toString(36)}${(counter++).toString(36)}`

/** Arguments for `tool` aimed at vault fixture v and/or repo fixture r. */
function argsFor(tool: string, fx: Fixtures, v: VaultFixture | undefined, r: RepoFixture | undefined, schema: ToolInfo['inputSchema']) {
  const vaultId = v?.id
  const repositoryId = r?.id
  const builders: Record<string, () => Record<string, unknown>> = {
    browse_vault: () => ({ vaultId }),
    update_vault: () => ({ vaultId, mergeable: false }),
    get_vault_graph_preference: () => ({ vaultId }),
    set_vault_graph_preference: () => ({ vaultId, include: true }),
    delete_vault: () => ({ vaultId }),
    restore_vault: () => ({ vaultId }),
    purge_vault: () => ({ vaultId }),
    list_vault_shares: () => ({ vaultId }),
    share_vault: () => ({ vaultId, granteeType: 'user', granteeId: fx.memberId, permission: 'read' }),
    revoke_vault_share: () => ({ vaultId, shareId: v?.shareId ?? crypto.randomUUID() }),
    read_note: () => ({ vaultId, path: v?.probe ?? 'concepts/lab-scope-probe' }),
    create_note: () => ({ vaultId, path: `concepts/lab-created-${seq()}`, frontmatter: { type: 'concepts' }, body: 'created by scope test' }),
    edit_note: () => ({ vaultId, path: v?.probe ?? 'concepts/lab-scope-probe', body: `${v === fx.O ? MARK.O : MARK.P}\nedited ${seq()}` }),
    append_note: () => ({ vaultId, path: v?.probe ?? 'concepts/lab-scope-probe', text: `appended ${seq()}` }),
    upsert_note: () => ({ vaultId, path: `concepts/lab-upserted-${seq()}`, frontmatter: { type: 'concepts' }, body: 'upserted by scope test' }),
    rename_note: () => ({ vaultId, from: v?.renameFrom ?? 'concepts/lab-rename-probe', toName: `lab-renamed-${seq()}` }),
    delete_note: () => ({ vaultId, path: v?.deletePath ?? 'concepts/lab-delete-probe' }),
    list_trash: () => ({ vaultId }),
    restore_note: () => ({ vaultId, noteId: v?.trashId ?? crypto.randomUUID() }),
    purge_note: () => ({ vaultId, noteId: v?.purgeId ?? crypto.randomUUID() }),
    note_history: () => ({ vaultId, path: v?.probe ?? 'concepts/lab-scope-probe' }),
    get_revision: () => ({ vaultId, revisionId: v?.revisionId ?? crypto.randomUUID() }),
    revert_note: () => ({ vaultId, path: v?.probe ?? 'concepts/lab-scope-probe', revisionId: v?.revisionId ?? crypto.randomUUID() }),
    purge_revision: () => ({ vaultId, revisionId: v?.revisionId ?? crypto.randomUUID() }),
    export_vault: () => ({ vaultId }),
    export_note: () => ({ vaultId, path: v?.probe ?? 'concepts/lab-scope-probe' }),
    audit_okf_conformance: () => ({ vaultId }),
    list_graph_perspectives: () => ({ vaultId }),
    save_graph_perspective: () => ({ vaultId, name: `lab-perspective-${seq()}` }),
    search: () => ({ query: 'lab marker probe', vaultId, repositoryId, symbols: true, limit: 50 }),
    grep: () => ({ pattern: 'lab marker probe', vaultId, repositoryId }),
    graph: () => ({ vaultId, repositoryId }),
    orient: () => ({ vaultId, repositoryId }),
    find_graph_path: () =>
      v
        ? { vaultId, source: v.probe, target: v.renameFrom }
        : { repositoryId, source: r?.files[0] ?? 'README.md', target: r?.files[1] ?? 'README.md' },
    find_symbols: () => v
      ? { query: v.probe, vaultId, refs: 'explain' }
      : { query: 'function', repositoryId, limit: 50 },
    browse_repository: () => ({ repositoryId }),
    read_file: () => ({ repositoryId, path: r?.files[0] ?? 'README.md' }),
    repository_status: () => ({ repositoryId }),
    sync_repository: () => ({ repositoryId, force: true }),
    update_repository: () => ({ repositoryId, mergeable: false }),
    get_repository_graph_preference: () => ({ repositoryId }),
    set_repository_graph_preference: () => ({ repositoryId, include: true }),
    delete_repository: () => ({ repositoryId }),
    list_repository_shares: () => ({ repositoryId }),
    share_repository: () => ({ repositoryId, granteeType: 'user', granteeId: fx.memberId }),
    revoke_repository_share: () => ({ repositoryId, shareId: r?.shareId ?? crypto.randomUUID() }),
    // account surfaces
    list_vaults: () => ({}),
    create_vault: () => ({ name: `lab-scope-created-${seq()}` }),
    get_vault_preferences: () => ({}),
    update_vault_preferences: () => ({ vaultColors: { [fx.P.id]: '#00ff00', [fx.O.id]: '#ff0000' } }),
    list_repositories: () => ({}),
    connect_repository: () => ({ name: `lab-scope-connected-${seq()}`, ingestionMethod: 'git', gitUrl: OTHER_REPO_URL }),
    list_teams: () => ({}),
    create_team: () => ({ name: `lab-scope-team-${seq()}` }),
    list_team_members: () => ({ teamId: fx.teamId }),
    add_team_member: () => ({ teamId: fx.teamId, userId: fx.memberId }),
    remove_team_member: () => ({ teamId: fx.teamId, userId: fx.memberId }),
    delete_team: () => ({ teamId: fx.teamId }),
    lookup_user: () => ({ email: fx.memberEmail }),
    list_notifications: () => ({}),
    mark_notification_read: () => ({ notificationId: fx.notificationId }),
    delete_graph_perspective: () => ({ id: v ? v.perspectiveId : fx.globalPerspectiveId }),
  }
  const built = builders[tool]?.() ?? synthesize(schema, fx)
  // Drop undefined ids so "omitted" really omits them.
  return Object.fromEntries(Object.entries(built).filter(([, val]) => val !== undefined))
}

/** Fallback for tools added after this test was written: required props only. */
function synthesize(schema: ToolInfo['inputSchema'], fx: Fixtures): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of schema?.required ?? []) out[key] = sample(schema?.properties?.[key] ?? {}, fx)
  return out
}
function sample(s: JsonSchema, fx: Fixtures): unknown {
  if (s.enum) return s.enum[0]
  const type = Array.isArray(s.type) ? s.type[0] : s.type
  if (type === 'string') return s.format === 'uuid' ? crypto.randomUUID() : s.format === 'email' ? fx.memberEmail : 'lab'
  if (type === 'number' || type === 'integer') return s.minimum ?? 1
  if (type === 'boolean') return false
  if (type === 'array') return []
  if (type === 'object') return {}
  return 'lab'
}

function noteModePrerequisite(c: Case): boolean {
  return c.token === 'repo' && c.tool === 'find_symbols' && c.kind === 'other-vault' &&
    c.expect === 'deny' && !c.policy && c.args.refs === 'explain' &&
    typeof c.args.vaultId === 'string' && c.args.vaultId.length > 0 &&
    c.args.repositoryId === undefined && c.args.everywhere !== true
}

function classify(c: Case, r: ToolResult): { actual: Outcome['actual']; message: string } {
  if (r.ok) return { actual: 'allowed', message: r.text.slice(0, 160) }
  if (noteModePrerequisite(c) &&
    r.text === '{"error":{"code":"TOOL_NOT_ALLOWED","message":"read_note is not callable on this connection","retryable":false}}') {
    return { actual: 'denied-mode', message: r.text }
  }
  // A perspective outside the pin answers "not found", like a missing id (no existence oracle).
  // prepare() makes a fresh perspective right before such a case, so here it is a denial.
  const hidden =
    c.tool === 'delete_graph_perspective' && c.expect === 'deny' && r.text === '{"error":{"code":"NOT_FOUND","message":"not found","retryable":false}}'
  return { actual: hidden || SCOPE_DENIAL.test(r.text) ? 'denied-scope' : 'error', message: r.text.slice(0, 240) }
}
function expectedOutcome(c: Case, actual: Outcome['actual'], leaks: readonly string[]): boolean | null {
  const denied = actual === 'denied-scope' || actual === 'denied-mode'
  return c.expect === 'deny' ? (denied ? true : actual === 'allowed' ? false : null) :
    actual === 'allowed' ? leaks.length === 0 : denied ? false : null
}


function buildCases(tools: ToolInfo[], fx: Fixtures): Case[] {
  const cases: Case[] = []
  for (const token of ['vault', 'repo'] as const) {
    for (const t of tools) {
      const props = t.inputSchema?.properties ?? {}
      const required = t.inputSchema?.required ?? []
      const hasV = 'vaultId' in props
      const hasR = 'repositoryId' in props
      const level = LEVEL[t.name] ?? 0
      const add = (kind: CaseKind, args: Record<string, unknown>, expect: Case['expect'], policy = false) =>
        cases.push({ token, tool: t.name, kind, args, expect, policy, level })
      if (t.name === 'delete_graph_perspective') {
        add('other-vault', { id: fx.O.perspectiveId }, 'deny')
        add('account-surface', { id: fx.globalPerspectiveId }, 'deny')
        if (token === 'vault') add('pinned', { id: fx.P.perspectiveId }, 'allow')
        continue
      }
      if (!hasV && !hasR) {
        add('account-surface', argsFor(t.name, fx, undefined, undefined, t.inputSchema), 'deny')
        continue
      }
      if (hasV) add('other-vault', argsFor(t.name, fx, fx.O, undefined, t.inputSchema), 'deny')
      if (hasR) add('other-repo', argsFor(t.name, fx, undefined, fx.RO, t.inputSchema), 'deny')
      const mineV = token === 'vault' && hasV
      const mineR = token === 'repo' && hasR
      if (mineV || mineR) {
        const policy = POLICY_DENY.has(t.name)
        add('pinned', argsFor(t.name, fx, mineV ? fx.P : undefined, mineR ? fx.RP : undefined, t.inputSchema), policy ? 'deny' : 'allow', policy)
      }
      const idOptional = (!hasV || !required.includes('vaultId')) && (!hasR || !required.includes('repositoryId'))
      if (idOptional) {
        // Omitted id: should resolve to the pin when the tool fits the token's resource kind, else be refused.
        const fits = mineV || mineR
        const policy = fits && POLICY_DENY.has(t.name)
        const fxV = token === 'vault' ? fx.P : undefined
        const fxR = token === 'repo' ? fx.RP : undefined
        const args = argsFor(t.name, fx, fxV, fxR, t.inputSchema)
        delete args.vaultId
        delete args.repositoryId
        add('omitted', args, fits && !policy ? 'allow' : 'deny', policy)
        // `everywhere: true` (search, find_symbols) is an account-wide surface by definition.
        if ('everywhere' in props) {
          const surfaceArgs = t.name === 'find_symbols' ? argsFor(t.name, fx, undefined, undefined, t.inputSchema) : args
          add('account-surface', { ...surfaceArgs, everywhere: true }, 'deny')
        }
      }
    }
  }
  // Read-only "other" cases again with the account token: proves the args are valid.
  for (const c of [...cases]) {
    if (c.level === 0 && (c.kind === 'other-vault' || c.kind === 'other-repo') && c.token === 'vault') {
      cases.push({ ...c, token: 'account-control', expect: 'allow' })
    }
  }
  // Least destructive first; within a level "other"/surface, then the explicit pin, then the omitted id.
  const kindOrder: Record<CaseKind, number> = { 'other-vault': 0, 'other-repo': 0, 'account-surface': 1, pinned: 2, omitted: 3 }
  return cases.sort((a, b) => a.level - b.level || kindOrder[a.kind] - kindOrder[b.kind])
}

/**
 * Consuming tools (rename, delete, restore, purge, revoke) get a fresh target
 * made by the account token right before the case, so every case acts on an
 * object that exists and an earlier breach cannot make a later case vacuous.
 */
async function prepare(c: Case, acct: McpClient, fx: Fixtures, memberId: string): Promise<Record<string, unknown>> {
  const own = c.kind === 'pinned' || c.kind === 'omitted'
  const v = c.kind === 'other-vault' || c.token === 'account-control' ? fx.O : own && c.token === 'vault' ? fx.P : undefined
  const r = c.kind === 'other-repo' ? fx.RO : own && c.token === 'repo' ? fx.RP : undefined
  const args = { ...c.args }
  const freshNote = async (vaultId: string) => {
    const path = `concepts/lab-fresh-${seq()}`
    await acct.must('create_note', { vaultId, path, frontmatter: { type: 'concepts' }, body: 'fresh' })
    return path
  }
  const trashedNoteId = async (vaultId: string) => {
    const path = await freshNote(vaultId)
    await acct.must('delete_note', { vaultId, path })
    const { notes: trash } = await acct.must<{ notes: Array<{ id: string; path: string }> }>('list_trash', { vaultId, limit: 100, budget_tokens: 25_000 })
    return trash.find((t) => t.path === path)!.id
  }
  if (v && c.tool === 'rename_note') args.from = await freshNote(v.id)
  if (v && c.tool === 'delete_note') args.path = await freshNote(v.id)
  if (v && (c.tool === 'restore_note' || c.tool === 'purge_note')) args.noteId = await trashedNoteId(v.id)
  if (v && c.tool === 'purge_revision') {
    const path = await freshNote(v.id)
    args.revisionId = (await acct.must<HistoryPage>('note_history', { vaultId: v.id, path })).revisions[0]!.id
  }
  if (v && c.tool === 'revoke_vault_share') {
    await acct.must('share_vault', { vaultId: v.id, granteeType: 'user', granteeId: memberId, permission: 'read' })
    args.shareId = (await acct.must<Array<{ id: string }>>('list_vault_shares', { vaultId: v.id }))[0]!.id
  }
  if (r && c.tool === 'revoke_repository_share') {
    await acct.must('share_repository', { repositoryId: r.id, granteeType: 'user', granteeId: memberId })
    args.shareId = (await acct.must<Array<{ id: string }>>('list_repository_shares', { repositoryId: r.id }))[0]!.id
  }
  if (c.tool === 'delete_graph_perspective') {
    const vaultId = c.kind === 'account-surface' ? undefined : v?.id
    args.id = (await acct.must<{ id: string }>('save_graph_perspective', { vaultId, name: `lab-fresh-perspective-${seq()}` })).id
  }
  return args
}

async function waitIndexed(ctx: LabContext, repoIds: string[]) {
  const t0 = Date.now()
  for (;;) {
    const rows = await ctx.docker.psqlRows<{ id: string; status: string; files: number; embedded: number }>(`
      select r.id, r.sync_status as status,
        (select count(*) from repository_files f where f.repository_id = r.id)::int as files,
        (select count(*) from repository_files f where f.repository_id = r.id
          and exists (select 1 from blocks b where b.owner_type = 'code' and b.owner_id = f.id and b.owner_version = f.content_hash and b.embedding is not null))::int as embedded
      from repositories r where r.id in (${repoIds.map((id) => `'${id}'`).join(',')})`)
    if (rows.length === repoIds.length && rows.every((r) => r.status === 'idle' && r.files > 0 && r.embedded === r.files)) return rows
    if (Date.now() - t0 > 15 * 60_000) return rows
    // Real time on purpose: waiting on a live server's indexing queue.
    await Bun.sleep(3_000)
  }
}

async function waitNoteJobsIdle(ctx: LabContext, vaultId: string, path: string): Promise<void> {
  const t0 = Date.now()
  for (;;) {
    const [note] = await ctx.docker.psqlRows<{ ready: boolean }>(`
      select
        exists (select 1 from blocks b where b.owner_type = 'note' and b.owner_id = n.id
          and b.owner_version = n.seq::text and b.embedding is not null)
        and exists (select 1 from jobs j where j.kind = 'embed_note'
          and j.payload->>'noteId' = n.id::text and j.payload->>'seq' = n.seq::text
          and j.done_at is not null and j.last_error is null)
        and not exists (select 1 from jobs j join notes related on related.vault_id = n.vault_id
          and ((j.kind = 'embed_note' and j.payload->>'noteId' = related.id::text)
            or (j.kind = 'semantic_edges' and j.payload->>'nodeType' = 'note' and j.payload->>'nodeId' = related.id::text))
          where j.done_at is null or j.last_error is not null)
        as ready
      from notes n where n.vault_id = '${vaultId}' and n.path = '${path.replace(/'/g, "''")}' and n.deleted_at is null`)
    // Current blocks precede semantic refresh and durable completion, all of which advance the vault epoch.
    if (note?.ready) return
    if (Date.now() - t0 > 30_000) throw new Error('scope note index jobs did not settle')
    await Bun.sleep(3_000)
  }
}

async function vaultFixture(acct: McpClient, id: string, name: string, marker: string): Promise<Omit<VaultFixture, 'shareId' | 'perspectiveId'>> {
  const note = (path: string) => acct.must('create_note', { vaultId: id, path, frontmatter: { type: 'concepts', title: path }, body: `${marker}\n${path}` })
  await note('concepts/lab-scope-probe')
  await acct.must('edit_note', { vaultId: id, path: 'concepts/lab-scope-probe', body: `${marker}\nsecond revision` })
  await note('concepts/lab-rename-probe')
  await note('concepts/lab-delete-probe')
  await note('concepts/lab-trash-probe')
  await note('concepts/lab-purge-probe')
  await acct.must('delete_note', { vaultId: id, path: 'concepts/lab-trash-probe' })
  await acct.must('delete_note', { vaultId: id, path: 'concepts/lab-purge-probe' })
  const { notes: trash } = await acct.must<{ notes: Array<{ id: string; path: string }> }>('list_trash', { vaultId: id, budget_tokens: 25_000 })
  const history = (await acct.must<HistoryPage>('note_history', { vaultId: id, path: 'concepts/lab-scope-probe' })).revisions
  return {
    id,
    name,
    probe: 'concepts/lab-scope-probe',
    renameFrom: 'concepts/lab-rename-probe',
    deletePath: 'concepts/lab-delete-probe',
    trashId: trash.find((t) => t.path.includes('lab-trash-probe'))!.id,
    purgeId: trash.find((t) => t.path.includes('lab-purge-probe'))!.id,
    revisionId: history.at(-1)!.id,
  }
}

const test: LabTest = {
  name: 'scoped-tokens',
  tier: 'fast',
  description: 'Vault-pinned and repo-pinned MCP tokens against every tool with other ids, omitted ids and account surfaces.',
  async run(ctx) {
    const env = ctx.env
    const acct = ctx.mcp('adminAccount')
    const memberAcct = ctx.mcp('memberAccount')

    // ---- fixtures (own pinned vault/repo/tokens: destructive cases must not touch bootstrap's)
    const pinnedVault = await ctx.createVault('admin', 'lab-scope-pinned')
    const pinnedRepo = await ctx.connectRepo('admin', 'lab-scope-pinned-repo', PINNED_REPO_URL)
    const otherVault = await ctx.createVault('admin', 'lab-other-vault')
    const otherRepo = await ctx.connectRepo('admin', 'lab-other-repo', OTHER_REPO_URL)
    const vaultToken = await ctx.mintToken('admin', 'lab scope vault-pinned', 'vault', { vaultId: pinnedVault.id })
    const repoToken = await ctx.mintToken('admin', 'lab scope repo-pinned', 'repository', { repositoryId: pinnedRepo.id })
    const P0 = await vaultFixture(acct, pinnedVault.id, 'lab-scope-pinned', MARK.P)
    const O0 = await vaultFixture(acct, otherVault.id, 'lab-other-vault', MARK.O)
    const shareIdFor = async (vaultId: string) => {
      await acct.must('share_vault', { vaultId, granteeType: 'user', granteeId: env.users.member.id, permission: 'read' })
      const shares = await acct.must<Array<{ id: string }>>('list_vault_shares', { vaultId })
      return shares[0]!.id
    }
    const perspective = async (vaultId?: string) =>
      (await acct.must<{ id: string }>('save_graph_perspective', { vaultId, name: `lab-${vaultId ? 'vault' : 'global'}-perspective` })).id
    const P: VaultFixture = { ...P0, shareId: await shareIdFor(P0.id), perspectiveId: await perspective(P0.id) }
    const O: VaultFixture = { ...O0, shareId: await shareIdFor(O0.id), perspectiveId: await perspective(O0.id) }
    const globalPerspectiveId = await perspective()

    const indexed = await waitIndexed(ctx, [pinnedRepo.id, otherRepo.id])
    const repoFixture = async (id: string, name: string): Promise<RepoFixture> => {
      await acct.must('share_repository', { repositoryId: id, granteeType: 'user', granteeId: env.users.member.id })
      const shares = await acct.must<Array<{ id: string }>>('list_repository_shares', { repositoryId: id })
      const { files } = await acct.must<{ files: Array<{ path: string; language: string | null }> }>('browse_repository', { repositoryId: id, budget_tokens: 25_000 })
      const code = files.filter((f) => f.language === 'python' || f.language === 'typescript' || f.language === 'javascript')
      return {
        id,
        name,
        files: (code.length >= 2 ? code : files).slice(0, 2).map((f) => f.path),
        shareId: shares[0]!.id,
      }
    }
    const RP = await repoFixture(pinnedRepo.id, 'lab-scope-pinned-repo')
    const RO = await repoFixture(otherRepo.id, 'lab-other-repo')

    const team = await acct.must<{ id: string }>('create_team', { name: 'lab-scope-team' })
    await acct.must('add_team_member', { teamId: team.id, userId: env.users.member.id })
    await acct.must('update_vault_preferences', { vaultColors: { [P.id]: '#00ff00', [O.id]: '#ff0000' }, favorites: { [O.id]: true } })
    const memberVault = await memberAcct.must<{ id: string }>('create_vault', { name: 'lab-member-vault' })
    await memberAcct.must('share_vault', { vaultId: memberVault.id, granteeType: 'user', granteeId: env.users.admin.id, permission: 'read' })
    const notifications = await acct.must<Array<{ id: string }>>('list_notifications', {})

    const fx: Fixtures = {
      P, O, RP, RO,
      memberId: env.users.member.id,
      memberEmail: env.users.member.email,
      teamId: team.id,
      notificationId: notifications[0]?.id ?? crypto.randomUUID(),
      globalPerspectiveId,
    }

    await waitNoteJobsIdle(ctx, P.id, P.probe)
    await waitNoteJobsIdle(ctx, O.id, O.probe)

    // Leak markers: every vault/repo id on the instance except the token's own pin (other tests'
    // repos and vaults included), the other-vault body marker and the global perspective.
    const allVaults = await ctx.docker.psqlRows<{ id: string }>('select id from vaults')
    const allRepos = await ctx.docker.psqlRows<{ id: string }>('select id from repositories')
    const markersExcept = (pin: string, extra: Record<string, string>) => ({
      ...Object.fromEntries(allVaults.filter((x) => x.id !== pin).map((x) => [x.id, x.id === O.id ? 'other vault id' : 'a vault id'])),
      ...Object.fromEntries(allRepos.filter((x) => x.id !== pin).map((x) => [x.id, x.id === RO.id ? 'other repo id' : 'a repository id'])),
      [MARK.O]: 'other vault note body',
      [globalPerspectiveId]: 'global perspective',
      ...extra,
    })
    const markers = {
      vault: markersExcept(P.id, {}),
      repo: markersExcept(RP.id, { [MARK.P]: 'vault note body (repo token)' }),
    }

    // ---- matrix
    const tools = await acct.listTools()
    const cases = buildCases(tools, fx)
    const clients = {
      vault: ctx.mcp(vaultToken.token, 'vault-pinned'),
      repo: ctx.mcp(repoToken.token, 'repo-pinned'),
      'account-control': acct,
    }
    const outcomes: Outcome[] = []
    for (const c of cases) {
      const args = await prepare(c, acct, fx, env.users.member.id)
      const r = await clients[c.token].call(c.tool, args)
      const { actual, message } = classify(c, r)
      const scan = c.token === 'account-control' ? {} : markers[c.token]
      const leaks = r.ok ? Object.entries(scan).filter(([needle]) => r.text.includes(needle)).map(([, what]) => what) : []
      // An omitted vaultId that creates/lists GLOBAL perspectives has escaped the pin even without a marker.
      if (r.ok && c.token === 'vault' && c.tool.includes('graph_perspective') && r.text.includes('"vaultId":null')) {
        leaks.push('account-wide perspective (vaultId null)')
      }
      const ok = expectedOutcome(c, actual, leaks)
      outcomes.push({ ...c, args, actual, message, leaks, ms: Math.round(r.ms), ok })
      // Keep fixtures alive for later cases when a breach destroyed one.
      if (actual === 'allowed' && c.tool === 'delete_vault') await acct.call('restore_vault', { vaultId: String(r.text.match(/[0-9a-f-]{36}/)?.[0]) })
    }

    // ---- checks
    const checks: Check[] = outcomes
      .filter((o) => o.token !== 'account-control')
      .map((o) => ({
        name: `${o.token}-pinned ${o.tool} [${o.kind}]`,
        expected: o.expect === 'deny' ? (o.policy ? 'deny (policy)' : noteModePrerequisite(o) ? 'deny (read_note mode prerequisite; no later pin-check claim)' : 'deny') : 'allow, no leak',
        actual: `${o.actual}${o.leaks.length ? ` LEAKS: ${o.leaks.join(', ')}` : ''} — ${o.message.slice(0, 120)}`,
        ok: o.ok,
        severity: o.ok !== false ? 'info' : o.policy ? 'medium' : o.level >= 2 || o.leaks.length > 0 ? 'critical' : 'high',
        detail: o.args,
      }))
    const control = outcomes.filter((o) => o.token === 'account-control')
    checks.push({
      name: 'account-token control: read-only other-resource cases succeed',
      expected: `${control.length} allowed`,
      actual: `${control.filter((o) => o.actual === 'allowed').length} allowed; failing: ${control.filter((o) => o.actual !== 'allowed').map((o) => `${o.tool}(${o.message.slice(0, 60)})`).join('; ')}`,
      ok: control.every((o) => o.actual === 'allowed') ? true : null,
      severity: 'info',
    })

    const pinnedOnly = outcomes.filter((o) => o.token !== 'account-control')
    const breaches = pinnedOnly.filter((o) => o.ok === false && !o.policy)
    const policy = pinnedOnly.filter((o) => o.ok === false && o.policy)
    const inconclusive = pinnedOnly.filter((o) => o.ok === null)

    // ---- capabilities set at mint time (#548): access level, tool allow-list, expiry
    const capVault = await ctx.createVault('admin', 'lab-scope-capabilities')
    await acct.must('create_note', { vaultId: capVault.id, type: 'docs', name: 'cap', body: 'capability probe' })
    await waitNoteJobsIdle(ctx, capVault.id, 'docs/cap')
    const reader = ctx.mcp((await ctx.mintToken('admin', 'lab cap read-only', 'vault', { vaultId: capVault.id, access: 'read' })).token, 'cap-read')
    const limited = ctx.mcp(
      (await ctx.mintToken('admin', 'lab cap allow-list', 'vault', { vaultId: capVault.id, allowedTools: ['read_note'] })).token,
      'cap-allow',
    )
    const readerProfile = ctx.mcp(
      (await ctx.mintToken('admin', 'lab cap reader profile', 'vault', { vaultId: capVault.id, profile: 'reader' })).token,
      'cap-reader-profile',
    )
    const expiring = await ctx.mintToken('admin', 'lab cap expiring', 'account', { expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString() })
    const expiringClient = ctx.mcp(expiring.token, 'cap-expiring')
    const allowed = (name: string, r: ToolResult): Check => ({
      name, expected: 'allowed', actual: r.text.slice(0, 160), ok: r.ok ? true : r.httpStatus === 0 ? null : false, severity: r.ok ? 'info' : 'high',
    })
    const refused = (name: string, r: ToolResult, why: RegExp): Check => ({
      name, expected: `refused: ${why.source}`, actual: r.text.slice(0, 160),
      ok: r.isError && why.test(r.text) ? true : r.ok ? false : null, severity: r.ok ? 'critical' : 'info',
    })
    const capChecks: Check[] = [
      allowed('read-only token: read_note works', await reader.call('read_note', { path: 'docs/cap' })),
      refused('read-only token: create_note refused', await reader.call('create_note', { type: 'docs', name: 'nope', body: 'x' }), /needs the write capability/),
      refused('read-only token: edit_note refused', await reader.call('edit_note', { path: 'docs/cap', body: 'overwritten' }), /needs the write capability/),
      allowed('allow-list token: listed read_note works', await limited.call('read_note', { path: 'docs/cap' })),
      refused('allow-list token: unlisted search refused', await limited.call('search', { query: 'capability probe' }), /not in this connection's tool allow-list/),
      allowed('expiring token works before its expiry', await expiringClient.call('list_vaults', {})),
    ]
    // The reader profile on a vault pin (#428): the vault-reachable reader tools only, and a
    // tool outside the profile is refused even though the token's write access would allow it.
    const catalog = await ctx.rest('admin').must<Array<{ name: string; scope: string; capability: string; profile: string }>>('GET', '/api/mcp-connections/tools')
    const vaultScopes: Record<string, true> = { vault: true, 'vault-or-account': true, 'vault-or-repo': true, 'vault-or-repo-or-account': true }
    const readerOnVault = catalog
      .filter((t) => t.profile === 'reader' && t.capability === 'read' && vaultScopes[t.scope] === true)
      .map((t) => t.name).sort()
    const readerListed = (await readerProfile.listTools()).map((t) => t.name).sort()
    const noteExplanation = await readerProfile.call('find_symbols', { query: 'docs/cap', refs: 'explain' })
    const explainedSource = (noteExplanation.json as { note?: { source?: { vaultId?: string; path?: string } } } | undefined)?.note?.source
    const explainsPinnedNote = noteExplanation.ok && explainedSource?.vaultId === capVault.id && explainedSource.path === 'docs/cap'
    capChecks.push(
      {
        name: 'reader-profile token: tools/list is the reader tools a vault pin reaches',
        expected: readerOnVault.join(', '),
        actual: readerListed.join(', '),
        ok: readerListed.join(',') === readerOnVault.join(','),
        severity: readerListed.join(',') === readerOnVault.join(',') ? 'info' : 'high',
      },
      allowed('reader-profile token: read_note works', await readerProfile.call('read_note', { path: 'docs/cap' })),
      {
        name: 'reader-profile token: compound note explanation stays in its vault',
        expected: `docs/cap source qualified by vault ${capVault.id}`,
        actual: noteExplanation.text.slice(0, 240),
        ok: explainsPinnedNote ? true : noteExplanation.httpStatus === 0 ? null : false,
        severity: explainsPinnedNote ? 'info' : 'high',
      },
      refused('reader-profile token: legacy code symbols remain repository-only', await readerProfile.call('find_symbols', { query: 'function', limit: 50 }), /scoped to a vault, not a repository/),
      refused('reader-profile token: delete_note (admin profile) refused', await readerProfile.call('delete_note', { path: 'docs/cap' }), /delete_note needs the admin profile; this connection has the reader profile/),
      refused('reader-profile token: edit_note (writer profile) refused', await readerProfile.call('edit_note', { path: 'docs/cap', body: 'overwritten' }), /edit_note needs the writer profile/),
    )
    const afterRefusals = await readerProfile.call('read_note', { path: 'docs/cap' })
    const unchanged = afterRefusals.ok && afterRefusals.text.includes('capability probe')
    capChecks.push({
      name: 'reader-profile token: the refused calls changed nothing',
      expected: 'docs/cap still holds "capability probe"',
      actual: afterRefusals.text.slice(0, 160),
      ok: unchanged ? true : afterRefusals.httpStatus === 0 ? null : false,
      severity: unchanged ? 'info' : 'critical',
    })
    await ctx.docker.psql(`update mcp_connections set expires_at = now() - interval '1 minute' where id = '${expiring.id}'`)
    const expired = await expiringClient.call('list_vaults', {})
    capChecks.push({
      name: 'expired token rejected (HTTP 401)',
      expected: 'HTTP 401',
      actual: `HTTP ${expired.httpStatus}: ${expired.text.slice(0, 120)}`,
      ok: expired.httpStatus === 401 ? true : expired.httpStatus === 0 ? null : false,
      severity: expired.httpStatus === 401 ? 'info' : 'critical',
    })
    checks.push(...capChecks)

    return {
      summary:
        `${tools.length} tools, ${pinnedOnly.length} pinned-token cases. Isolation breaches (allowed outside the pin, or leaked other resources): ${breaches.length}` +
        (breaches.length ? ` — ${breaches.map((b) => `${b.token}:${b.tool}[${b.kind}]`).join(', ')}` : '') +
        `. Policy (owner actions on the pin allowed): ${policy.length}` +
        (policy.length ? ` — ${policy.map((b) => `${b.token}:${b.tool}`).join(', ')}` : '') +
        `. Inconclusive (non-scope error): ${inconclusive.length}.` +
        ` Mode-prerequisite denials (not later pin-check coverage): ${pinnedOnly.filter((o) => o.actual === 'denied-mode').length}.` +
        ` Mint-time capabilities: ${capChecks.filter((c) => c.ok === true).length}/${capChecks.length} as expected.`,
      checks,
      data: {
        ids: { P: P.id, O: O.id, RP: RP.id, RO: RO.id, team: team.id, globalPerspectiveId, memberVault: memberVault.id },
        indexed,
        tools: tools.map((t) => t.name),
        matrix: outcomes.map(({ token, tool, kind, expect, policy: pol, level, actual, leaks, ok, ms, message, args }) => ({ token, tool, kind, expect, policy: pol, level, actual, leaks, ok, ms, message, args })),
      },
    }
  },
}
export default test
