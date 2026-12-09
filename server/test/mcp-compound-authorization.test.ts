import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { PostgresJsSession } from 'drizzle-orm/postgres-js/session'
import { sql } from 'drizzle-orm'
import { db } from '../src/db/client.js'
import { buildApp } from '../src/app.js'
import * as cache from '../src/cache/key.js'
import * as permissions from '../src/mcp/compound-permissions.js'
import { resetRateLimits } from '../src/mcp/rate-limit.js'
import { syncRepositoryFiles } from '../src/repositories/store.js'
import * as explanation from '../src/mcp/explain.js'
import { EXPLAIN_LIMITS } from '../src/mcp/explain-work.js'
import { flushEmbeddings } from '../src/search/embedding-queue.js'
import { flushExtraction } from '../src/repositories/extraction-queue.js'
import { createActiveUser, loginCookie, toolText } from './helpers.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

let app: FastifyInstance
let url: string
let cookie: string
let vault: string
let repo: string
const clients: Client[] = []

async function connect(body: Record<string, unknown>, session = cookie): Promise<Client> {
  const response = await app.inject({ method: 'POST', url: '/api/mcp-connections', headers: { cookie: session }, body: { name: 'compound authorization', ...body } })
  expect(response.statusCode).toBe(200)
  const client = new Client({ name: 'compound authorization', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${response.json<{ token: string }>().token}` } } }))
  clients.push(client)
  return client
}

async function ask(client: Client, args: Record<string, unknown>) {
  resetRateLimits()
  const result = await client.callTool({ name: 'find_symbols', arguments: args })
  return { error: result.isError === true, text: toolText(result.content as unknown[]) }
}

let account: Client
let limited: Client
let pinnedVault: Client
let pinnedRepo: Client
beforeAll(async () => {
  app = await buildApp()
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/mcp`
  const user = await createActiveUser()
  cookie = await loginCookie(app, user.email)
  vault = (await app.inject({ method: 'POST', url: '/api/vaults', headers: { cookie }, body: { name: 'compound auth vault' } })).json<{ id: string }>().id
  repo = (await app.inject({ method: 'POST', url: '/api/repositories', headers: { cookie }, body: { name: 'compound-auth-repo', ingestionMethod: 'agent_push' } })).json<{ id: string }>().id
  await syncRepositoryFiles(repo, [{ path: 'src/a.ts', content: 'export function alpha() { return 1 }\n' }], ['src/a.ts'], { commit: 'abcdef0123456789abcdef0123456789abcdef01' })
  await flushExtraction()
  await app.inject({ method: 'POST', url: `/api/vaults/${vault}/notes`, headers: { cookie }, body: { type: 'docs', name: 'target', body: 'Target text.\n' } })
  await app.inject({ method: 'POST', url: `/api/vaults/${vault}/notes`, headers: { cookie }, body: { type: 'docs', name: 'citation', body: 'See [[docs/target]] and [[repo:compound-auth-repo/src/a.ts]].\n' } })
  await flushEmbeddings()
  account = await connect({ scope: 'account' })
  limited = await connect({ scope: 'account', allowedTools: ['find_symbols'] })
  pinnedVault = await connect({ scope: 'vault', vaultId: vault })
  pinnedRepo = await connect({ scope: 'repository', repositoryId: repo })
}, 120_000)

afterAll(async () => {
  for (const client of clients) await client.close().catch(() => {})
  await app?.close()
})

describe('compound explanation authorization', () => {
  it('allows a consented vault reader to explain notes but denies a find_symbols-only vault token', async () => {
    const consented = await connect({
      scope: 'vault', vaultId: vault, access: 'read', profile: 'reader',
      allowedTools: ['find_symbols', 'read_note'],
    })
    const symbolsOnly = await connect({
      scope: 'vault', vaultId: vault, access: 'read', profile: 'reader',
      allowedTools: ['find_symbols'],
    })

    const result = await ask(consented, { query: 'docs/target', refs: 'explain' })
    expect(result.error, result.text).toBe(false)
    expect(result.text).toContain('docs/target')
    expect(result.text).toContain('docs/citation')

    const denied = await ask(symbolsOnly, { query: 'docs/target', refs: 'explain' })
    expect(denied.error).toBe(true)
    expect(denied.text).toMatch(/TOOL_NOT_ALLOWED/)
    expect(denied.text).not.toContain('docs/target')
    expect(denied.text).not.toContain('docs/citation')

    const legacy = await ask(symbolsOnly, { query: 'alpha' })
    expect(legacy.error).toBe(true)
    expect(legacy.text).toMatch(/TOOL_NOT_ALLOWED/)
  })

  it('uses the selected vault for account and vault pins, and rejects mixed and code selectors', async () => {
    for (const client of [account, pinnedVault]) {
      const result = await ask(client, { vaultId: vault, query: 'docs/target', refs: 'explain' })
      expect(result.error, result.text).toBe(false)
      expect(result.text).toContain('docs/target')
      expect(result.text).toContain('docs/citation')
    }
    for (const args of [
      { vaultId: vault, repositoryId: repo, query: 'docs/target', refs: 'explain' },
      { vaultId: vault, query: 'docs/target' },
      { vaultId: vault, query: 'docs/target', refs: 'explain', path: 'src/a.ts' },
      { repositoryId: repo, query: 'alpha', refs: 'explain', everywhere: true },
    ]) expect((await ask(account, args)).text).toMatch(/INVALID_ARGUMENT/)
    expect((await ask(pinnedRepo, { vaultId: vault, query: 'docs/target', refs: 'explain' })).error).toBe(true)
    for (const args of [{ query: 'alpha' }, { query: 'alpha', repositoryId: repo }, { query: 'alpha', everywhere: true }]) {
      expect((await ask(pinnedVault, args)).text).toMatch(/TOOL_NOT_ALLOWED/)
    }
  })

  it('suppresses all note disclosures when read_note is not callable', async () => {
    const denied = await ask(limited, { vaultId: vault, query: 'docs/target', refs: 'explain' })
    expect(denied.text).toMatch(/TOOL_NOT_ALLOWED/)
    const code = await ask(limited, { repositoryId: repo, query: 'alpha', refs: 'explain' })
    expect(code.error, code.text).toBe(false)
    expect(code.text).not.toContain(vault)
    expect(code.text).not.toContain('docs/citation')
    expect(code.text).not.toContain('docs/target')
    const pin = await ask(pinnedRepo, { query: 'alpha', refs: 'explain' })
    expect(pin.error, pin.text).toBe(false)
    expect(pin.text).not.toContain(vault)
  })

  it('executes no note SQL or note-resource cache keys for a secondary-denied code explanation', async () => {
    const statements = vi.spyOn(PostgresJsSession.prototype, 'prepareQuery')
    const keys = vi.spyOn(cache, 'cacheKey')
    try {
      const result = await ask(limited, { repositoryId: repo, query: 'alpha', refs: 'explain' })
      expect(result.error, result.text).toBe(false)
      const queries = statements.mock.calls.map(([query]) => query.sql)
      expect(queries.some((query) => /\b(?:notes|note_links)\b/i.test(query))).toBe(false)
      expect(keys).toHaveBeenCalled()
      for (const [, , resources] of keys.mock.calls) {
        expect(resources.vaultIds).toEqual([])
        expect(resources.repositoryIds).toEqual([repo])
      }
      const answer = JSON.parse(result.text) as Record<string, unknown>
      expect(answer).not.toHaveProperty('cites')
      expect(result.text).not.toMatch(/unavailableCitations|unlocatedCitations|citationOverflow/)
    } finally {
      keys.mockRestore()
      statements.mockRestore()
    }
  })
  it('preserves account-wide search while rejecting an account-wide explain', async () => {
    const ordinary = await ask(account, { query: 'alpha' })
    expect(ordinary.error, ordinary.text).toBe(false)
    expect(ordinary.text).toContain('alpha')
    expect((await ask(account, { query: 'alpha', refs: 'explain' })).text).toMatch(/INVALID_ARGUMENT/)
    expect((await ask(account, { query: 'alpha', overlay: '' })).text).toMatch(/INVALID_ARGUMENT/)
  })

  it('preserves authorized malformed, missing and pin-mismatch ID hints', async () => {
    const malformedRepo = await ask(account, { repositoryId: 'bad-id', query: 'alpha', refs: 'explain' })
    expect(malformedRepo.text).toMatch(/INVALID_ARGUMENT/)
    expect(malformedRepo.text).toContain(`${repo} (compound-auth-repo)`)
    const malformedVault = await ask(account, { vaultId: 'bad-id', query: 'docs/target', refs: 'explain' })
    expect(malformedVault.text).toMatch(/INVALID_ARGUMENT/)
    expect(malformedVault.text).toContain(`${vault} (compound auth vault)`)
    const wrongPin = await ask(pinnedRepo, { repositoryId: 'bad-id', query: 'alpha', refs: 'explain' })
    expect(wrongPin.text).toMatch(/TOOL_NOT_ALLOWED/)
    expect(wrongPin.text).toContain(`${repo} (compound-auth-repo)`)
    const wrongVaultPin = await ask(pinnedVault, { vaultId: 'bad-id', query: 'docs/target', refs: 'explain' })
    expect(wrongVaultPin.text).toMatch(/TOOL_NOT_ALLOWED/)
    expect(wrongVaultPin.text).toContain(`${vault} (compound auth vault)`)
    const missing = await ask(account, { repositoryId: '00000000-0000-4000-8000-000000000000', query: 'alpha', refs: 'explain' })
    expect(missing.text).toMatch(/NOT_FOUND/)
    expect(missing.text).toContain(`${repo} (compound-auth-repo)`)
    const missingVault = await ask(account, { vaultId: '00000000-0000-4000-8000-000000000000', query: 'docs/target', refs: 'explain' })
    expect(missingVault.text).toMatch(/NOT_FOUND/)
    expect(missingVault.text).toContain(`${vault} (compound auth vault)`)
    const denied = await ask(limited, { vaultId: 'bad-id', query: 'docs/target', refs: 'explain' })
    expect(denied.text).toMatch(/TOOL_NOT_ALLOWED/)
    expect(denied.text).not.toMatch(/suggestions|compound auth vault/i)
  })

  it('does not mistake a readable ID beyond the first five suggestions for an unknown one', async () => {
    for (let index = 0; index < 6; index++) {
      const created = await app.inject({ method: 'POST', url: '/api/repositories', headers: { cookie }, body: { name: `aaa-hint-${index}`, ingestionMethod: 'agent_push' } })
      expect(created.statusCode).toBe(200)
    }
    const missingSymbol = await ask(account, { repositoryId: repo, query: 'symbol-that-does-not-exist', refs: 'explain' })
    expect(missingSymbol.text).toMatch(/NOT_FOUND/)
    expect(missingSymbol.text).not.toMatch(/suggestions|aaa-hint-/)
  })

  it('retains the SDK refs:at grammar without the explain location aliases', async () => {
    const plain = await ask(account, { repositoryId: repo, query: 'src/a.ts:1', refs: 'at' })
    expect(plain.error, plain.text).toBe(false)
    for (const query of ['src/a.ts:L1', 'src/a.ts:1-2', 'src/a.ts#L1']) {
      const result = await ask(account, { repositoryId: repo, query, refs: 'at' })
      expect(result.error, query).toBe(true)
      expect(result.text).toMatch(/INVALID_ARGUMENT/)
    }
  })

  it('deduplicates team grants before resource admission without losing later overflow', async () => {
    const member = await createActiveUser()
    const session = await loginCookie(app, member.email)
    const repoShare = await app.inject({ method: 'POST', url: `/api/repositories/${repo}/shares`, headers: { cookie }, body: { granteeType: 'user', granteeId: member.id } })
    expect(repoShare.statusCode).toBe(200)
    const teams = await db.execute(sql`INSERT INTO teams (name) SELECT 'compound-team-' || n FROM generate_series(1, 258) n RETURNING id`) as unknown as Array<{ id: string }>
    const teamIds = teams.map((team) => team.id)
    let vaultIds: string[] = []
    try {
      await db.execute(sql`INSERT INTO team_memberships (team_id, user_id) SELECT id, ${member.id}::uuid FROM unnest(${`{${teamIds.join(',')}}`}::uuid[]) id`)
      await db.execute(sql`INSERT INTO vault_shares (vault_id, grantee_type, grantee_id, permission)
        SELECT ${vault}::uuid, 'team', id, 'read' FROM unnest(${`{${teamIds.join(',')}}`}::uuid[]) id`)
      const guest = await connect({ scope: 'account' }, session)
      const small = await ask(guest, { repositoryId: repo, query: 'alpha', refs: 'explain', budget_tokens: 4000 })
      expect(small.error, small.text).toBe(false)
      expect(small.text).toContain('docs/citation')
      const hints = await ask(guest, { vaultId: 'not-a-uuid', query: 'docs/target', refs: 'explain' })
      expect(hints.text).toMatch(/INVALID_ARGUMENT/)
      expect(hints.text.split(`${vault} (compound auth vault)`)).toHaveLength(2)

      const inserted = await db.execute(sql`
        INSERT INTO vaults (name, owner_id)
        SELECT 'compound-team-overflow-' || n, owner_id FROM repositories CROSS JOIN generate_series(1, 256) n
        WHERE id = ${repo} RETURNING id`) as unknown as Array<{ id: string }>
      vaultIds = inserted.map((row) => row.id)
      await db.execute(sql`INSERT INTO vault_shares (vault_id, grantee_type, grantee_id, permission)
        SELECT id, 'team', ${teamIds[0]}::uuid, 'read' FROM unnest(${`{${vaultIds.join(',')}}`}::uuid[]) id`)
      const overflow = await ask(guest, { repositoryId: repo, query: 'alpha', refs: 'explain' })
      expect(overflow.error).toBe(true)
      expect(overflow.text).toMatch(/TOO_LARGE/)
      expect(overflow.text).not.toContain('docs/citation')
    } finally {
      await db.execute(sql`DELETE FROM vaults WHERE id = ANY(${`{${vaultIds.join(',')}}`}::uuid[])`)
      await db.execute(sql`DELETE FROM vault_shares WHERE grantee_type = 'team' AND grantee_id = ANY(${`{${teamIds.join(',')}}`}::uuid[])`)
      await db.execute(sql`DELETE FROM teams WHERE id = ANY(${`{${teamIds.join(',')}}`}::uuid[])`)
      await app.inject({ method: 'DELETE', url: `/api/repositories/${repo}/shares/${repoShare.json<{ id: string }>().id}`, headers: { cookie } })
    }
  })

  it('refuses resource overflow before accessing explanation data', async () => {
    const inserted = await db.execute(sql`
      INSERT INTO vaults (name, owner_id)
      SELECT 'compound-overflow-' || n, owner_id FROM repositories CROSS JOIN generate_series(1, 257) AS n
      WHERE id = ${repo} RETURNING id`) as unknown as Array<{ id: string }>
    const ids = inserted.map((row) => row.id)
    const data = vi.spyOn(explanation, 'explainAnswer')
    try {
      expect(ids).toHaveLength(257)
      const result = await ask(account, { repositoryId: repo, query: 'alpha', refs: 'explain' })
      expect(result.error).toBe(true)
      expect(result.text).toMatch(/TOO_LARGE/)
      expect(data).not.toHaveBeenCalled()
    } finally {
      data.mockRestore()
      await db.execute(sql`DELETE FROM vaults WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[])`)
    }
  })

  it('keeps ID recovery within the shared four-statement permission budget', async () => {
    let snapshots = 0
    const original = PostgresJsSession.prototype.prepareQuery
    const statements = vi.spyOn(PostgresJsSession.prototype, 'prepareQuery').mockImplementation(function (this: typeof PostgresJsSession.prototype, ...args) {
      const prepared = original.apply(this, args)
      const execute = prepared.execute.bind(prepared)
      prepared.execute = async (...executeArgs) => {
        const rows = await execute(...executeArgs)
        const row = Array.isArray(rows) ? rows[0] : undefined
        if (row && typeof row === 'object' && 'permission' in row && 'selected' in row && 'vault_ok' in row && 'repo_ok' in row) snapshots++
        return rows
      }
      return prepared
    })
    try {
      for (const [repositoryId, query, expected] of [
        ['bad-id', 'alpha', 2],
        ['00000000-0000-4000-8000-000000000000', 'alpha', 3],
        [repo, 'symbol-that-does-not-exist', 4],
      ] as const) {
        statements.mockClear()
        snapshots = 0
        const result = await ask(account, { repositoryId, query, refs: 'explain' })
        expect(result.error).toBe(true)
        expect(snapshots).toBe(expected)
        expect(statements.mock.calls.filter(([statement]) => /SET LOCAL statement_timeout = '5000ms'/.test(statement.sql))).toHaveLength(expected)
      }
    } finally {
      statements.mockRestore()
    }
  })

  it('survives a real permission statement timeout and serves a subsequent SDK request', async () => {
    const locked = deferred()
    const release = deferred()
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE instance_state IN ACCESS EXCLUSIVE MODE`)
      locked.resolve()
      await release.promise
    })
    try {
      await Promise.race([locked.promise, holder])
      const timedOut = await ask(account, { repositoryId: repo, query: 'alpha', refs: 'explain' })
      expect(timedOut.error).toBe(true)
      expect(timedOut.text).toMatch(/BUSY/)
    } finally {
      release.resolve()
      await holder
    }
    const next = await ask(account, { repositoryId: repo, query: 'alpha', refs: 'explain' })
    expect(next.error, next.text).toBe(false)
    expect(next.text).toContain('alpha')
  }, 30_000)

  it('reauthorizes real oversized and exhausted source failures for shared accounts and pins', async () => {
    const [note] = await db.execute(sql`SELECT id, body FROM notes WHERE vault_id = ${vault} AND path = 'docs/target'`) as unknown as Array<{ id: string; body: string }>
    try {
      for (const failure of ['oversized', 'exhausted'] as const) {
        await db.execute(sql`UPDATE notes SET body = ${failure === 'oversized' ? 'x'.repeat(65537) : note!.body} WHERE id = ${note!.id}`)
        for (const scope of ['account', 'vault'] as const) {
          const member = await createActiveUser()
          const session = await loginCookie(app, member.email)
          const share = await app.inject({ method: 'POST', url: `/api/vaults/${vault}/shares`, headers: { cookie }, body: { granteeType: 'user', granteeId: member.id, permission: 'read' } })
          const guest = await connect(scope === 'vault' ? { scope, vaultId: vault } : { scope }, session)
          const unchanged = await ask(guest, { vaultId: vault, query: 'docs/target', refs: 'explain' })
          if (failure === 'oversized') expect(unchanged.text).toMatch(/TOO_LARGE/)
          else expect(unchanged.error, unchanged.text).toBe(false)
          const reached = deferred()
          const gate = deferred()
          const original = explanation.explainAnswer
          let sourceFailure: unknown
          const spy = vi.spyOn(explanation, 'explainAnswer').mockImplementation(async (...args) => {
            try {
              const answer = await original(...args)
              if (failure === 'exhausted') args[2].visit(EXPLAIN_LIMITS.visited)
              return answer
            } catch (error) {
              sourceFailure = error
              reached.resolve()
              await gate.promise
              throw error
            }
          })
          try {
            const pending = ask(guest, { vaultId: vault, query: 'docs/target', refs: 'explain' })
            await reached.promise
            expect(sourceFailure).toMatchObject({ code: 'TOO_LARGE' })
            await app.inject({ method: 'DELETE', url: `/api/vaults/${vault}/shares/${share.json<{ id: string }>().id}`, headers: { cookie } })
            gate.resolve()
            const result = await pending
            expect(result.error).toBe(true)
            expect(result.text).toMatch(/TOOL_NOT_ALLOWED|BUSY/)
            for (const secret of [vault, note!.id, 'docs/target', 'compound auth vault', '65537', 'suggestions']) expect(result.text).not.toContain(secret)
          } finally {
            gate.resolve()
            spy.mockRestore()
          }
        }
        if (failure === 'oversized') {
          const control = await ask(account, { vaultId: vault, query: 'docs/target', refs: 'explain' })
          expect(control.text).toMatch(/TOO_LARGE/)
        }
      }
    } finally {
      await db.execute(sql`UPDATE notes SET body = ${note!.body} WHERE id = ${note!.id}`)
    }
  })

  it('rechecks a revoked pin between initial authorization and ID recovery', async () => {
    const member = await createActiveUser()
    const share = await app.inject({ method: 'POST', url: `/api/vaults/${vault}/shares`, headers: { cookie }, body: { granteeType: 'user', granteeId: member.id, permission: 'read' } })
    const guest = await connect({ scope: 'vault', vaultId: vault }, await loginCookie(app, member.email))
    const initial = deferred()
    const gate = deferred()
    const original = permissions.compoundPermissions
    let calls = 0
    const spy = vi.spyOn(permissions, 'compoundPermissions').mockImplementation(async (...args) => {
      const result = await original(...args)
      if (++calls === 1) {
        initial.resolve()
        await gate.promise
      }
      return result
    })
    try {
      const pending = ask(guest, { vaultId: 'bad-id', query: 'docs/target', refs: 'explain' })
      await initial.promise
      await app.inject({ method: 'DELETE', url: `/api/vaults/${vault}/shares/${share.json<{ id: string }>().id}`, headers: { cookie } })
      gate.resolve()
      const result = await pending
      expect(result.error).toBe(true)
      expect(result.text).toMatch(/TOOL_NOT_ALLOWED|BUSY/)
      expect(result.text).not.toMatch(/suggestions|compound auth vault/i)
      expect(result.text).not.toContain(vault)
    } finally {
      gate.resolve()
      spy.mockRestore()
    }
  })


  it('refuses a revoked pin before malformed IDs can reveal suggestions', async () => {
    const member = await createActiveUser()
    const share = await app.inject({ method: 'POST', url: `/api/vaults/${vault}/shares`, headers: { cookie }, body: { granteeType: 'user', granteeId: member.id, permission: 'read' } })
    expect(share.statusCode).toBe(200)
    const guest = await connect({ scope: 'vault', vaultId: vault }, await loginCookie(app, member.email))
    const before = await ask(guest, { query: 'docs/target', refs: 'explain' })
    expect(before.error, before.text).toBe(false)
    await app.inject({ method: 'DELETE', url: `/api/vaults/${vault}/shares/${share.json<{ id: string }>().id}`, headers: { cookie } })
    const revoked = await ask(guest, { vaultId: 'not-a-uuid', query: 'docs/target', refs: 'explain' })
    expect(revoked.text).toMatch(/TOOL_NOT_ALLOWED/)
    expect(revoked.text).not.toContain(vault)
    expect(revoked.text).not.toMatch(/suggestions/i)
  })

  it('preserves graph access across account and pinned shared resources and their revocation', async () => {
    const member = await createActiveUser()
    const session = await loginCookie(app, member.email)
    const vaultShare = await app.inject({ method: 'POST', url: `/api/vaults/${vault}/shares`, headers: { cookie }, body: { granteeType: 'user', granteeId: member.id, permission: 'read' } })
    const repoShare = await app.inject({ method: 'POST', url: `/api/repositories/${repo}/shares`, headers: { cookie }, body: { granteeType: 'user', granteeId: member.id } })
    expect(vaultShare.statusCode).toBe(200)
    expect(repoShare.statusCode).toBe(200)
    const open = await connect({ scope: 'account' }, session)
    const vaultPin = await connect({ scope: 'vault', vaultId: vault }, session)
    const repoPin = await connect({ scope: 'repository', repositoryId: repo }, session)
    const graph = async (client: Client, args: Record<string, unknown>) => {
      resetRateLimits()
      const result = await client.callTool({ name: 'graph', arguments: { aggregate: 'none', ...args } })
      return { error: result.isError === true, text: toolText(result.content as unknown[]) }
    }
    const noteRows = await db.execute(sql`SELECT id FROM notes WHERE vault_id = ${vault} AND deleted_at IS NULL ORDER BY id`) as unknown as Array<{ id: string }>
    const fileRows = await db.execute(sql`SELECT id FROM repository_files WHERE repository_id = ${repo} ORDER BY id`) as unknown as Array<{ id: string }>
    const noteIds = noteRows.map((row) => row.id)
    const fileIds = fileRows.map((row) => row.id)
    expect(noteIds).toHaveLength(2)
    expect(fileIds).toHaveLength(1)
    for (const client of [account, open]) {
      const omitted = await graph(client, {})
      expect(omitted.error).toBe(true)
      expect(omitted.text).toMatch(/INVALID_ARGUMENT/)
    }
    const cases = [
      [account, { vaultId: vault }, noteIds],
      [account, { repositoryId: repo }, fileIds],
      [account, { vaultId: vault, repositoryId: repo }, [...noteIds, ...fileIds]],
      [open, { vaultId: vault }, noteIds],
      [open, { repositoryId: repo }, fileIds],
      [open, { vaultId: vault, repositoryId: repo }, [...noteIds, ...fileIds]],
      [vaultPin, {}, noteIds],
      [repoPin, {}, fileIds],
    ] as const
    for (const [client, args, expected] of cases) {
      const result = await graph(client, { ...args, budget_tokens: 25000 })
      expect(result.error, result.text).toBe(false)
      const content = JSON.parse(result.text) as { nodes: Array<{ id: string }>; edges: Array<{ from: { path: string }; to: { path: string }; relation: string }> }
      expect(content.nodes.map((node) => node.id).sort()).toEqual([...expected].sort())
      const links = content.edges.filter((edge) => edge.relation === 'link').map((edge) => [edge.from.path, edge.to.path])
      expect(links).toEqual(expect.arrayContaining(expected === fileIds ? [] : [['docs/citation', 'docs/target']]))
      if (expected === fileIds) expect(links).toEqual([])
      if (expected.length === 3) expect(links).toContainEqual(['docs/citation', 'src/a.ts'])
    }
    for (const [client, field, id] of [[vaultPin, 'vaultId', vault], [repoPin, 'repositoryId', repo]] as const) {
      const omitted = JSON.parse((await graph(client, { budget_tokens: 25000 })).text)
      const explicit = JSON.parse((await graph(client, { [field]: id, budget_tokens: 25000 })).text)
      expect({ nodes: omitted.nodes, edges: omitted.edges }).toEqual({ nodes: explicit.nodes, edges: explicit.edges })
      resetRateLimits()
      const defaultView = await client.callTool({ name: 'graph', arguments: { budget_tokens: 25000 } })
      resetRateLimits()
      const explicitView = await client.callTool({ name: 'graph', arguments: { aggregate: 'community', budget_tokens: 25000 } })
      expect(defaultView.isError).not.toBe(true)
      expect(explicitView.isError).not.toBe(true)
      const defaultContent = JSON.parse(toolText(defaultView.content as unknown[]))
      const explicitContent = JSON.parse(toolText(explicitView.content as unknown[]))
      expect(defaultContent.aggregated).toBe(true)
      expect(explicitContent.aggregated).toBe(true)
      expect(defaultContent.nodes.length).toBeGreaterThan(0)
      expect(defaultContent.nodes.reduce((sum: number, node: { size: number }) => sum + node.size, 0)).toBe(field === 'vaultId' ? 2 : 1)
      expect(defaultContent.nodes.reduce((sum: number, node: { noteCount: number }) => sum + node.noteCount, 0)).toBe(field === 'vaultId' ? 2 : 0)
      expect(defaultContent.nodes.reduce((sum: number, node: { codeCount: number }) => sum + node.codeCount, 0)).toBe(field === 'repositoryId' ? 1 : 0)
      expect(Array.isArray(defaultContent.edges)).toBe(true)
      for (const node of defaultContent.nodes as Array<{ community: number; size: number; noteCount: number; codeCount: number }>) {
        const members = omitted.nodes.filter((member: { community: number }) => member.community === node.community)
        expect(node.size).toBe(members.length)
        expect(node.noteCount).toBe(members.filter((member: { id: string }) => noteIds.includes(member.id)).length)
        expect(node.codeCount).toBe(members.filter((member: { id: string }) => fileIds.includes(member.id)).length)
      }
      expect({ nodes: defaultContent.nodes, edges: defaultContent.edges }).toEqual({ nodes: explicitContent.nodes, edges: explicitContent.edges })
      for (const otherId of ['not-a-uuid', '00000000-0000-4000-8000-000000000000']) {
        const mismatch = await graph(client, { [field]: otherId })
        expect(mismatch.error).toBe(true)
        expect(mismatch.text).toMatch(/TOOL_NOT_ALLOWED/)
      }
    }
    for (const [client, args] of [[vaultPin, { repositoryId: repo }], [repoPin, { vaultId: vault }]] as const) {
      const denied = await graph(client, args)
      expect(denied.error).toBe(true)
      expect(denied.text).not.toMatch(/docs\/target|src\/a\.ts/)
    }
    const stranger = await createActiveUser()
    const unrelated = await connect({ scope: 'account' }, await loginCookie(app, stranger.email))
    for (const args of [{ vaultId: vault }, { repositoryId: repo }, { vaultId: 'not-a-uuid' }, { repositoryId: 'not-a-uuid' }]) {
      const denied = await graph(unrelated, args)
      expect(denied.error).toBe(true)
      for (const secret of [vault, repo, ...noteIds, ...fileIds, 'compound auth vault', 'compound-auth-repo']) expect(denied.text).not.toContain(secret)
    }
    await app.inject({ method: 'DELETE', url: `/api/vaults/${vault}/shares/${vaultShare.json<{ id: string }>().id}`, headers: { cookie } })
    await app.inject({ method: 'DELETE', url: `/api/repositories/${repo}/shares/${repoShare.json<{ id: string }>().id}`, headers: { cookie } })
    for (const [client, args] of cases.slice(3)) {
      const revoked = await graph(client, args)
      expect(revoked.error).toBe(true)
      expect(revoked.text).toMatch(/NOT_FOUND|TOOL_NOT_ALLOWED/)
      for (const secret of [vault, repo, ...noteIds, ...fileIds, 'compound auth vault', 'compound-auth-repo']) expect(revoked.text).not.toContain(secret)
      if (client === vaultPin || client === repoPin) expect(revoked.text).not.toMatch(/suggestions/i)
    }
    for (const [client, field] of [[vaultPin, 'vaultId'], [repoPin, 'repositoryId']] as const) {
      const denied = await graph(client, { [field]: 'not-a-uuid' })
      expect(denied.error).toBe(true)
      expect(denied.text).toMatch(/TOOL_NOT_ALLOWED/)
      expect(denied.text).not.toMatch(/suggestions/i)
      for (const secret of [vault, repo, ...noteIds, ...fileIds, 'compound auth vault', 'compound-auth-repo']) expect(denied.text).not.toContain(secret)
    }
    for (const [client, tool, args] of [
      [vaultPin, 'read_note', { vaultId: 'not-a-uuid', path: 'docs/target' }],
      [repoPin, 'browse_repository', { repositoryId: 'not-a-uuid' }],
    ] as const) {
      resetRateLimits()
      const result = await client.callTool({ name: tool, arguments: args })
      const text = toolText(result.content as unknown[])
      expect(result.isError).toBe(true)
      expect(text).toMatch(/TOOL_NOT_ALLOWED/)
      expect(text).not.toMatch(/suggestions/i)
      for (const secret of [vault, repo, ...noteIds, ...fileIds, 'compound auth vault', 'compound-auth-repo']) expect(text).not.toContain(secret)
    }
  })
})
