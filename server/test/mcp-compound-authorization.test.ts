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
    expect((await ask(pinnedVault, { query: 'alpha' })).error).toBe(true)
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
    const statements = vi.spyOn(PostgresJsSession.prototype, 'prepareQuery')
    try {
      for (const [repositoryId, query, expected] of [
        ['bad-id', 'alpha', 2],
        ['00000000-0000-4000-8000-000000000000', 'alpha', 3],
        [repo, 'symbol-that-does-not-exist', 4],
      ] as const) {
        statements.mockClear()
        const result = await ask(account, { repositoryId, query, refs: 'explain' })
        expect(result.error).toBe(true)
        const count = statements.mock.calls.filter(([statement]) => /\bpermission_epoch\b/.test(statement.sql)).length
        expect(count).toBe(expected)
      }
    } finally {
      statements.mockRestore()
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
    const cases = [[open, { vaultId: vault }], [open, { repositoryId: repo }], [open, { vaultId: vault, repositoryId: repo }], [vaultPin, {}], [repoPin, {}]] as const
    for (const [client, args] of cases) {
      const shared = await graph(client, args)
      expect(shared.error, shared.text).toBe(false)
    }
    const otherKind = await graph(vaultPin, { repositoryId: repo })
    expect(otherKind.error).toBe(true)
    expect(otherKind.text).not.toContain('compound-auth-repo')
    await app.inject({ method: 'DELETE', url: `/api/vaults/${vault}/shares/${vaultShare.json<{ id: string }>().id}`, headers: { cookie } })
    await app.inject({ method: 'DELETE', url: `/api/repositories/${repo}/shares/${repoShare.json<{ id: string }>().id}`, headers: { cookie } })
    for (const [client, args] of cases) {
      const revoked = await graph(client, args)
      expect(revoked.error).toBe(true)
      expect(revoked.text).toMatch(/NOT_FOUND|TOOL_NOT_ALLOWED/)
      expect(revoked.text).not.toMatch(/compound auth vault|compound-auth-repo/)
    }
  })
})
