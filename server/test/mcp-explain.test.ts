import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { buildApp } from '../src/app.js'
import { resetRateLimits } from '../src/mcp/rate-limit.js'
import { syncRepositoryFiles } from '../src/repositories/store.js'
import { flushExtraction } from '../src/repositories/extraction-queue.js'
import { flushEmbeddings } from '../src/search/embedding-queue.js'
import { flushProjections } from '../src/notes/projector.js'
import { softDeleteNote, updateNote } from '../src/notes/store.js'
import { eq, sql } from 'drizzle-orm'
import { db } from '../src/db/client.js'
import { notes, repositories } from '../src/db/schema.js'
import { createActiveUser, loginCookie } from './helpers.js'

// #675: `find_symbols` with `refs: "explain"` answers where a symbol is, who calls it, which tests use it and which
// notes cite its file (and whether they are current) in one answer, packed into the budget by the response ladder.

const COMMIT = 'abcdef0123456789abcdef0123456789abcdef01'

let app: FastifyInstance
let port: number
let owner: Client
let stranger: Client
let pinned: Client
let repoId: string
let vaultId: string
let cookie: string

type Site = { at: string; in?: string; kind: string; confidence: string; context?: string }
type Answer = {
  refs: string
  lastSyncCommit?: string
  tree?: string
  symbol?: { at: string; name: string; kind: string; sig?: string; id: string; fallback?: boolean; source: { repositoryId: string; sha256: string; tree: string } }
  callers?: Array<Site | string>
  tests?: Array<Site | string>
  cites?: Array<{ vault: string; at: string; fresh: string; context?: string | null } | string>
  candidates?: unknown[]
  truncated: false | { level: string; shown: Record<string, number>; total: Record<string, number | string> }
}

async function connect(email: string, name: string, body: Record<string, unknown> = {}): Promise<Client> {
  const login = await loginCookie(app, email)
  const minted = await app.inject({ method: 'POST', url: '/api/mcp-connections', headers: { cookie: login }, body: { name, scope: 'account', ...body } })
  const client = new Client({ name, version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${minted.json<{ token: string }>().token}` } } }))
  return client
}

async function ask(client: Client, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  resetRateLimits()
  const result = await client.callTool({ name: 'find_symbols', arguments: { refs: 'explain', repositoryId: repoId, ...args } })
  const content = result.content as Array<{ text?: string }>
  return { isError: result.isError === true, text: content.map((c) => c.text ?? '').join('') }
}

async function explain(args: Record<string, unknown>): Promise<Answer> {
  const r = await ask(owner, args)
  expect(r.isError, r.text.slice(0, 300)).toBe(false)
  const budget = typeof args.budget_tokens === 'number' ? args.budget_tokens : 2_000
  expect(Math.ceil(r.text.length / 4), 'within its budget').toBeLessThanOrEqual(budget)
  return JSON.parse(r.text) as Answer
}

const STORE = `export class Store {\n  save(id: string): string {\n    return id\n  }\n}\n\nexport function persist(id: string): string {\n  return id\n}\n`
const callerFile = (n: number) => `import { persist } from './store'\n\nexport function handler${n}(): string {\n  return persist('${n}')\n}\n`

beforeAll(async () => {
  app = await buildApp()
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  port = typeof address === 'object' && address ? address.port : 0
  const user = await createActiveUser()
  cookie = await loginCookie(app, user.email)
  owner = await connect(user.email, 'explain-owner')
  stranger = await connect((await createActiveUser()).email, 'explain-stranger')
  repoId = 'a675cafe-6f18-4b77-9b37-676988114300'
  await db.insert(repositories).values({ id: repoId, name: 'explain-repo', ownerId: user.id, ingestionMethod: 'agent_push' })
  pinned = await connect(user.email, 'explain-pinned', { scope: 'repository', repositoryId: repoId })
  const files: Record<string, string> = {
    'src/store.ts': STORE,
    'src/store.test.ts': `import { persist } from './store'\n\ntest('persist', () => {\n  persist('a')\n})\n`,
    'src/dup1.ts': 'export function twice(): number {\n  return 1\n}\n',
    'src/dup2.ts': 'export function twice(): number {\n  return 2\n}\n',
  }
  for (let i = 1; i <= 7; i += 1) files[`src/handler${i}.ts`] = callerFile(i)
  await syncRepositoryFiles(repoId, Object.entries(files).map(([path, content]) => ({ path, content })), Object.keys(files), { commit: COMMIT })
  await flushExtraction()
  vaultId = (await app.inject({ method: 'POST', url: '/api/vaults', headers: { cookie }, body: { name: 'explain-vault' } })).json<{ id: string }>().id
  const note = (type: string, name: string, body: string) => app.inject({ method: 'POST', url: `/api/vaults/${vaultId}/notes`, headers: { cookie }, body: { type, name, body } })
  await note('decisions', 'why-persist', 'Why persist exists.\n\nDecision: see [[repo:explain-repo/src/store.ts]] for the write path.\n')
  await note('docs', 'other-forms', 'Same file, other link forms: [[code:explain-repo/src/dup2.ts]] and [[repo:explain-repo:src/dup2.ts]] and again [[repo:explain-repo/src/dup2.ts]].\n')
  await note('docs', 'other', 'Unrelated, see [[repo:explain-repo/src/dup1.ts]].\n')
  await flushEmbeddings()
  await flushProjections()
}, 120_000)

afterAll(async () => {
  for (const c of [owner, stranger, pinned]) await c?.close().catch(() => {})
  await app?.close()
})

describe('find_symbols refs: explain', () => {
  it('locates the indexed source, lists ordered callers, tests and readable citing notes', async () => {
    const json = await explain({ query: 'persist' })
    expect(json.refs).toBe('explain')
    expect(json).not.toHaveProperty('commit')
    expect(json.lastSyncCommit).toBe(COMMIT)
    expect(json.symbol?.source).toMatchObject({ repositoryId: repoId, sha256: createHash('sha256').update(STORE).digest('hex'), tree: expect.any(String) })
    expect(json.symbol).toMatchObject({ at: 'src/store.ts#L7-L9', name: 'persist', kind: 'function', sig: 'export function persist(id: string): string {' })
    // Seven callers, five shown: path order (resolved before textual).
    expect((json.callers as Site[]).map((s) => s.at)).toEqual(['src/handler1.ts:4', 'src/handler2.ts:4', 'src/handler3.ts:4', 'src/handler4.ts:4', 'src/handler5.ts:4'])
    expect((json.callers as Site[])[0]).toMatchObject({ in: 'handler1', kind: 'call', confidence: 'resolved' })
    expect((json.tests as Site[]).map((s) => s.at)).toEqual(['src/store.test.ts:4'])
    expect(json.cites).toHaveLength(1)
    expect((json.cites as Array<{ at: string; fresh: string; context: string }>)[0]).toMatchObject({ vault: vaultId, fresh: 'current' })
    expect((json.cites as Array<{ at: string }>)[0]!.at).toMatch(/^decisions\/why-persist#L\d+/)
    expect((json.cites as Array<{ context: string }>)[0]!.context).toContain('Decision: see')
    expect(json.truncated).not.toBe(false)
  })

  it('`path:line` explains the symbol around the line', async () => {
    const json = await explain({ query: 'src/store.ts:3' })
    expect(json.symbol).toMatchObject({ at: 'src/store.ts#L2-L4', name: 'save', kind: 'method' })
    expect((await explain({ query: 'src/dup1.ts:99' })).symbol).toMatchObject({ at: 'src/dup1.ts#L1-L3', fallback: true })
  })

  it('a note written before the file changed is stale', async () => {
    // The note's last write, a day before the file changes (its row is touched by background indexing).
    await db.update(notes).set({ updatedAt: new Date(Date.now() - 24 * 3600 * 1000) }).where(eq(notes.vaultId, vaultId))
    await syncRepositoryFiles(repoId, [{ path: 'src/dup1.ts', content: 'export function twice(): number {\n  return 3\n}\n' }], ['src/store.ts', 'src/store.test.ts', 'src/dup1.ts', 'src/dup2.ts', ...Array.from({ length: 7 }, (_, i) => `src/handler${i + 1}.ts`)], { commit: COMMIT })
    await flushExtraction()
    const json = await explain({ query: 'src/dup1.ts:1' })
    expect((json.cites as Array<{ fresh: string }>)[0]!.fresh).toBe('stale')
    await updateNote(vaultId, 'docs/other', { body: (body) => `${body}\nRevisited after the code changed.\n` })
    await flushEmbeddings()
    await flushProjections()
    expect(((await explain({ query: 'src/dup1.ts:1' })).cites as Array<{ fresh: string }>)[0]!.fresh).toBe('current')
  })

  it('a name with several definitions answers its candidates and nothing else', async () => {
    const json = await explain({ query: 'twice' })
    expect(json.candidates).toHaveLength(2)
    expect(json.callers).toBeUndefined()
    expect((await explain({ query: 'twice', path: 'src/dup2.ts' })).symbol).toMatchObject({ at: 'src/dup2.ts#L1-L3' })
  })

  it('steps down the ladder under a small budget and says what it left out', async () => {
    const small = await explain({ query: 'persist', budget_tokens: 256 })
    expect(small.truncated).not.toBe(false)
    const full = await ask(owner, { query: 'persist', budget_tokens: 25_000 })
    expect(JSON.parse(full.text).symbol.at).toBe('src/store.ts#L7-L9')
  })

  it('refuses what it cannot answer: an unknown symbol, depth, no repository', async () => {
    expect((await ask(owner, { query: 'nothingHere' })).text).toMatch(/NOT_FOUND/)
    expect((await ask(owner, { query: 'persist', depth: 2 })).text).toMatch(/INVALID_ARGUMENT/)
    resetRateLimits()
    const none = await owner.callTool({ name: 'find_symbols', arguments: { query: 'persist', refs: 'explain' } })
    expect(none.isError).toBe(true)
  })

  it('cites a note once, whatever link form it uses (`code:`, `repo:name:path`, `repo:name/path`)', async () => {
    const json = await explain({ query: 'src/dup2.ts:1' })
    expect((json.cites as Array<{ at: string }>).map((c) => c.at.split('#')[0])).toEqual(['docs/other-forms'])
  })

  it('a repository shared without the vault shows no citing note; with the vault it does', async () => {
    const member = await createActiveUser()
    const reader = await connect(member.email, 'explain-member')
    await app.inject({ method: 'POST', url: `/api/repositories/${repoId}/shares`, headers: { cookie }, body: { granteeType: 'user', granteeId: member.id } })
    const before = await ask(reader, { query: 'persist' })
    expect(before.isError, before.text.slice(0, 200)).toBe(false)
    expect(JSON.parse(before.text).cites).toBeUndefined()
    expect(before.text).not.toContain('why-persist')
    expect(before.text).not.toContain(vaultId)
    await app.inject({ method: 'POST', url: `/api/vaults/${vaultId}/shares`, headers: { cookie }, body: { granteeType: 'user', granteeId: member.id, permission: 'read' } })
    expect((await ask(reader, { query: 'persist' })).text).toContain('decisions/why-persist')
    await reader.close()
  })

  it('refuses `limit`: the list sizes are fixed', async () => {
    expect((await ask(owner, { query: 'persist', limit: 3 })).text).toMatch(/INVALID_ARGUMENT/)
  })

  it('answers the same bytes twice', async () => {
    expect((await ask(owner, { query: 'persist' })).text).toBe((await ask(owner, { query: 'persist' })).text)
  })

  it('an account that cannot read the repository is refused as for a missing one; a repository-pinned token sees no notes', async () => {
    const missing = await ask(stranger, { query: 'persist', repositoryId: '00000000-0000-4000-8000-000000000000' })
    const repo = await ask(stranger, { query: 'persist' })
    expect(repo.isError).toBe(true)
    expect(repo.text).toBe(missing.text)
    const pin = await ask(pinned, { query: 'persist' })
    expect(pin.isError, pin.text.slice(0, 200)).toBe(false)
    expect(JSON.parse(pin.text).symbol.name).toBe('persist')
    expect(pin.text).not.toContain('why-persist')
  })

  it('does not resolve a bare name across the 50-definition boundary', async () => {
    const created = await app.inject({
      method: 'POST', url: '/api/repositories', headers: { cookie },
      body: { name: 'explain-overload-boundary', ingestionMethod: 'agent_push' },
    })
    expect(created.statusCode).toBe(200)
    const repositoryId = created.json<{ id: string }>().id
    const overloads = Array.from({ length: 50 }, (_, i) =>
      `  void hit(${Array.from({ length: i }, (_, j) => `int p${j}`).join(', ')}) {}`,
    )
    const files = [
      { path: 'a/A.java', content: `class A {\n${overloads.join('\n')}\n}\n` },
      { path: 'z/B.java', content: 'class B {\n  void hit() {}\n}\n' },
    ]
    await syncRepositoryFiles(repositoryId, files, files.map((file) => file.path))
    await flushExtraction()

    const rows = await db.execute(sql`
      SELECT b.id, b.inner_path AS "innerPath"
      FROM blocks b JOIN repository_files f ON f.id = b.owner_id
      WHERE b.container_id = ${repositoryId}::uuid AND b.owner_type = 'code'
        AND b.kind = 'symbol' AND b.inner_path IN ('A.hit', 'B.hit')
      ORDER BY f.path COLLATE "C", b.start_line
    `) as unknown as Array<{ id: string; innerPath: string }>
    expect(rows.filter((row) => row.innerPath === 'A.hit')).toHaveLength(50)
    expect(rows.filter((row) => row.innerPath === 'B.hit')).toHaveLength(1)

    const bare = await ask(owner, { repositoryId, query: 'hit', budget_tokens: 25000 })
    expect(bare.isError, bare.text).toBe(false)
    const answer = JSON.parse(bare.text)
    expect(answer.definitionOverflow).toBe(true)
    expect(answer.candidates).toHaveLength(1)
    expect(answer).not.toHaveProperty('symbol')
    expect(answer).not.toHaveProperty('callers')
    expect(answer).not.toHaveProperty('tests')

    for (const query of ['B.hit', rows.find((row) => row.innerPath === 'B.hit')!.id]) {
      const exact = await ask(owner, { repositoryId, query, budget_tokens: 25000 })
      expect(exact.isError, exact.text).toBe(false)
      expect(JSON.parse(exact.text).symbol).toMatchObject({ at: 'z/B.java#L2', name: 'hit' })
    }
  })

  it('continues an authorized account explanation using the same uppercase repository ID', async () => {
    const repositoryId = repoId.toUpperCase()
    for (const budget_tokens of [256, 384, 512, 640, 768, 1024, 1536, 2048]) {
      const args = { repositoryId, query: 'persist', budget_tokens }
      const first = await ask(owner, args)
      expect(first.isError, first.text).toBe(false)
      const page = JSON.parse(first.text)
      const cursor = page.truncated && page.truncated.cursor
      if (!cursor) continue
      const next = await ask(owner, { ...args, cursor })
      expect(next.isError, next.text).toBe(false)
      expect(JSON.parse(next.text).symbol.id).toBe(page.symbol.id)
      return
    }
    throw new Error('the explanation fixture did not produce a continuation')
  })

  it('includes a canonical UUID-linked citation for lowercase and uppercase account requests', async () => {
    try {
      const note = await app.inject({
        method: 'POST', url: `/api/vaults/${vaultId}/notes`, headers: { cookie },
        body: {
          type: 'docs', name: 'uuid-citation',
          body: `See [[repo:${repoId}/src/store.ts]].\n`,
        },
      })
      expect(note.statusCode).toBe(200)
      await flushEmbeddings()
      await flushProjections()
      for (const repositoryId of [repoId, repoId.toUpperCase()]) {
        const result = await ask(owner, { repositoryId, query: 'persist', budget_tokens: 25000 })
        expect(result.isError, result.text).toBe(false)
        const answer = JSON.parse(result.text) as Answer
        expect(answer.cites).toEqual(expect.arrayContaining([
          expect.objectContaining({ vault: vaultId, at: expect.stringMatching(/^docs\/uuid-citation#L\d+/) }),
        ]))
      }
    } finally {
      await softDeleteNote(vaultId, 'docs/uuid-citation')
      await flushEmbeddings()
      await flushProjections()
    }
  })
})
