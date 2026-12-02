import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { sql } from 'drizzle-orm'
import { PostgresJsSession } from 'drizzle-orm/postgres-js/session'
import { buildApp } from '../src/app.js'
import { readEpochs } from '../src/cache/key.js'
import { db } from '../src/db/client.js'
import { config } from '../src/config.js'
import { flushProjections } from '../src/notes/projector.js'
import { createNote, purgeNote, readNote, softDeleteNote } from '../src/notes/store.js'
import { serializeNote } from '../src/notes/okf.js'
import { backfillNote, type BackfillReport } from '../src/notes/store-reconcile.js'
import { BACKFILL_MARKER, storeTransaction } from '../src/notes/store-tx.js'
import * as explanation from '../src/mcp/explain.js'
import * as handles from '../src/mcp/result-handle.js'
import * as explainData from '../src/repositories/explain.js'
import { resetRateLimits } from '../src/mcp/rate-limit.js'
import { flushEmbeddings } from '../src/search/embedding-queue.js'
import { syncRepositoryFiles } from '../src/repositories/store.js'
import { flushExtraction } from '../src/repositories/extraction-queue.js'
import { createActiveUser, loginCookie, toolText } from './helpers.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

let app: FastifyInstance
let client: Client
let vault: string
let cookie: string
let repo: string
const codeFiles: Record<string, string> = { 'src/target.ts': 'export function target(): number {\n  return 1\n}\n' }
for (let n = 1; n <= 5; n++) codeFiles[`src/caller${n}.ts`] = `import { target } from './target'\nexport function caller${n}() {\n  return target()\n}\n`

function backfillReport(): BackfillReport {
  return {
    kind: 'adr-003-store-backfill', startedAt: new Date().toISOString(), notes: 0, skipped: 0,
    file: { consistent: 0, missing: 0, unparseable: 0, differs: 0 },
    projection: { applied: 0, adopted: 0, pending: 0 }, revisions: { adopted: 0, inserted: 0 },
    conflicts: [], failed: [], tempFilesRemoved: 0,
  }
}

async function call(args: Record<string, unknown>) {
  resetRateLimits()
  const result = await client.callTool({ name: 'find_symbols', arguments: { ...(args.repositoryId === undefined ? { vaultId: vault } : {}), query: args.repositoryId === undefined ? 'docs/target' : 'target', refs: 'explain', ...args } })
  return { error: result.isError === true, text: toolText(result.content as unknown[]) }
}

async function continuation() {
  await flushProjections()
  for (const budget of [256, 384, 512, 640, 768, 1024, 1536, 2048]) {
    const first = await call({ repositoryId: repo, budget_tokens: budget })
    expect(first.error, first.text).toBe(false)
    const page = JSON.parse(first.text) as { truncated: false | { cursor: string | null } }
    if (page.truncated && page.truncated.cursor) return { budget, cursor: page.truncated.cursor }
  }
  throw new Error('the multi-section explanation fixture did not produce a continuation')
}

beforeAll(async () => {
  app = await buildApp()
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  const user = await createActiveUser()
  cookie = await loginCookie(app, user.email)
  vault = (await app.inject({ method: 'POST', url: '/api/vaults', headers: { cookie }, body: { name: 'compound races' } })).json<{ id: string }>().id
  const mint = await app.inject({ method: 'POST', url: '/api/mcp-connections', headers: { cookie }, body: { name: 'compound races', scope: 'account' } })
  client = new Client({ name: 'compound races', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/mcp`), { requestInit: { headers: { authorization: `Bearer ${mint.json<{ token: string }>().token}` } } }))
  repo = (await app.inject({ method: 'POST', url: '/api/repositories', headers: { cookie }, body: { name: 'compound-races-repo', ingestionMethod: 'agent_push' } })).json<{ id: string }>().id
  await syncRepositoryFiles(repo, Object.entries(codeFiles).map(([path, content]) => ({ path, content })), Object.keys(codeFiles))
  await flushExtraction()
  const codeLink = '[[repo:compound-races-repo/src/target.ts]]'
  for (const name of ['target', 'one', 'two', 'three', 'four', 'five', 'six']) {
    await app.inject({ method: 'POST', url: `/api/vaults/${vault}/notes`, headers: { cookie }, body: { type: 'docs', name, frontmatter: { title: name, status: 'draft' }, body: name === 'target' ? `Target.\n${codeLink}\n` : `${name} [[docs/target]] ${'context '.repeat(40)}\n${codeLink}\n` } })
  }
  await flushEmbeddings()
  await flushProjections()
}, 120_000)

afterAll(async () => {
  await client?.close()
  await app?.close()
})

describe('compound explanation snapshots', () => {
  it('refuses a first-page source change after assembly', async () => {
    const assembled = deferred()
    const gate = deferred()
    const original = explanation.explainAnswer
    const spy = vi.spyOn(explanation, 'explainAnswer').mockImplementation(async (...args) => {
      const answer = await original(...args)
      assembled.resolve()
      await gate.promise
      return answer
    })
    try {
      const pending = call({})
      await assembled.promise
      await db.execute(sql`UPDATE notes SET body = body || 'changed' WHERE vault_id = ${vault} AND path = 'docs/target'`)
      gate.resolve()
      const result = await pending
      expect(result.error).toBe(true)
      expect(result.text).toMatch(/BUSY|CURSOR_STALE/)
    } finally {
      gate.resolve()
      spy.mockRestore()
    }
  })

  it('refuses an unchanged-seq projector adoption racing the rendered answer', async () => {
    await flushProjections()
    const note = (await readNote(vault, 'docs/target'))!
    const reordered = serializeNote({ frontmatter: Object.fromEntries(Object.entries(note.frontmatter).reverse()) as typeof note.frontmatter, body: note.body })
    await writeFile(join(config.dataDir, 'vaults', vault, 'docs', 'target.md'), reordered)
    await db.execute(sql`DELETE FROM projected_files WHERE owner_id = ${note.row.id}`)
    await db.execute(sql`UPDATE note_projections SET applied_seq = 0 WHERE note_id = ${note.row.id}`)
    const [before] = await db.execute(sql`SELECT seq::text AS seq FROM notes WHERE id = ${note.row.id}`) as unknown as Array<{ seq: string }>
    const rendered = deferred()
    const gate = deferred()
    const original = explanation.explainAnswer
    const spy = vi.spyOn(explanation, 'explainAnswer').mockImplementation(async (...args) => {
      const answer = await original(...args)
      const callback = answer.rendered
      answer.rendered = async (...renderArgs) => {
        await callback?.(...renderArgs)
        rendered.resolve()
        await gate.promise
      }
      return answer
    })
    try {
      const pending = call({})
      await rendered.promise
      await flushProjections()
      const [after] = await db.execute(sql`SELECT seq::text AS seq FROM notes WHERE id = ${note.row.id}`) as unknown as Array<{ seq: string }>
      expect(after!.seq).toBe(before!.seq)
      gate.resolve()
      const result = await pending
      expect(result.error).toBe(true)
      expect(result.text).toMatch(/BUSY|CURSOR_STALE/)
    } finally {
      gate.resolve()
      spy.mockRestore()
    }
  })

  it('refuses an unchanged-seq reconciliation adoption racing the rendered answer', async () => {
    await flushProjections()
    const note = (await readNote(vault, 'docs/target'))!
    const reordered = serializeNote({ frontmatter: Object.fromEntries(Object.entries(note.frontmatter).reverse()) as typeof note.frontmatter, body: note.body })
    await writeFile(join(config.dataDir, 'vaults', vault, 'docs', 'target.md'), reordered)
    await db.execute(sql`DELETE FROM note_projections WHERE note_id = ${note.row.id} AND projection = ${BACKFILL_MARKER}`)
    const [before] = await db.execute(sql`SELECT seq::text AS seq FROM notes WHERE id = ${note.row.id}`) as unknown as Array<{ seq: string }>
    const report = backfillReport()
    const rendered = deferred()
    const gate = deferred()
    const original = explanation.explainAnswer
    const spy = vi.spyOn(explanation, 'explainAnswer').mockImplementation(async (...args) => {
      const answer = await original(...args)
      const callback = answer.rendered
      answer.rendered = async (...renderArgs) => {
        await callback?.(...renderArgs)
        rendered.resolve()
        await gate.promise
      }
      return answer
    })
    try {
      const pending = call({})
      await rendered.promise
      const adopted = await storeTransaction([note.row.id], (tx) => backfillNote(tx, note.row.id, report, '2000-01-01'))
      expect(adopted).toBe(true)
      expect(report.file.consistent).toBe(1)
      const [after] = await db.execute(sql`SELECT seq::text AS seq FROM notes WHERE id = ${note.row.id}`) as unknown as Array<{ seq: string }>
      expect(after!.seq).toBe(before!.seq)
      gate.resolve()
      const result = await pending
      expect(result.error).toBe(true)
      expect(result.text).toMatch(/BUSY|CURSOR_STALE/)
    } finally {
      gate.resolve()
      spy.mockRestore()
    }
  })


  it('continues an unchanged snapshot when raw selected vault IDs arrive in reverse order', async () => {
    const extra = (await app.inject({ method: 'POST', url: '/api/vaults', headers: { cookie }, body: { name: 'compound reverse order' } })).json<{ id: string }>().id
    try {
      let firstSelected: string[] | undefined
      let reverse = false
      let reversed = 0
      const original = PostgresJsSession.prototype.prepareQuery
      const spy = vi.spyOn(PostgresJsSession.prototype, 'prepareQuery').mockImplementation(function (this: typeof PostgresJsSession.prototype, ...args) {
        const prepared = original.apply(this, args)
        if (/\bpermission_epoch\b/.test(args[0].sql)) {
          const execute = prepared.execute.bind(prepared)
          prepared.execute = async (...executeArgs) => {
            const rows = await execute(...executeArgs)
            const row = (rows as Array<{ selected?: string[] }>)[0]
            if (row?.selected && row.selected.length > 1) {
              if (!reverse) firstSelected = [...row.selected]
              else {
                expect([...row.selected].sort()).toEqual([...firstSelected!].sort())
                row.selected = [...firstSelected!].reverse()
                reversed++
              }
            }
            return rows
          }
        }
        return prepared
      })
      try {
        const page = await continuation()
        expect(firstSelected).toBeDefined()
        const resources = { vaultIds: [vault, extra], repositoryIds: [repo] }
        const before = await readEpochs(resources)
        reverse = true
        const next = await call({ repositoryId: repo, budget_tokens: page.budget, cursor: page.cursor })
        expect(reversed).toBeGreaterThan(0)
        expect(next.error, next.text).toBe(false)
        expect(await readEpochs(resources)).toEqual(before)
      } finally {
        spy.mockRestore()
      }
    } finally {
      await db.execute(sql`DELETE FROM vaults WHERE id = ${extra}`)
    }
  })

  it('keeps a positive snapshot usable after an unchanged logical value is physically rewritten', async () => {
    const page = await continuation()
    const resources = { vaultIds: [vault], repositoryIds: [] }
    const epochs = await readEpochs(resources)
    const [before] = await db.execute(sql`SELECT ctid::text AS tuple, seq::text AS seq FROM notes WHERE vault_id = ${vault} AND path = 'docs/target'`) as unknown as Array<{ tuple: string; seq: string }>
    await db.execute(sql`UPDATE notes SET frontmatter = frontmatter || '{}'::jsonb WHERE vault_id = ${vault} AND path = 'docs/target'`)
    const [after] = await db.execute(sql`SELECT ctid::text AS tuple, seq::text AS seq FROM notes WHERE vault_id = ${vault} AND path = 'docs/target'`) as unknown as Array<{ tuple: string; seq: string }>
    expect(after!.tuple).not.toBe(before!.tuple)
    expect(after!.seq).toBe(before!.seq)
    expect(await readEpochs(resources)).toEqual(epochs)
    const next = await call({ repositoryId: repo, budget_tokens: page.budget, cursor: page.cursor })
    expect(next.error, next.text).toBe(false)
  })

  it('stales continuation snapshots after either unchanged-seq adoption producer', async () => {
    for (const producer of ['projector', 'backfill'] as const) {
      const page = await continuation()
      const note = (await readNote(vault, 'docs/target'))!
      const reordered = serializeNote({ frontmatter: Object.fromEntries(Object.entries(note.frontmatter).reverse()) as typeof note.frontmatter, body: note.body })
      await writeFile(join(config.dataDir, 'vaults', vault, 'docs', 'target.md'), reordered)
      const [before] = await db.execute(sql`SELECT seq::text AS seq FROM notes WHERE id = ${note.row.id}`) as unknown as Array<{ seq: string }>
      if (producer === 'projector') {
        await db.execute(sql`DELETE FROM projected_files WHERE owner_id = ${note.row.id}`)
        await db.execute(sql`UPDATE note_projections SET applied_seq = 0 WHERE note_id = ${note.row.id}`)
        await flushProjections()
      } else {
        await db.execute(sql`DELETE FROM note_projections WHERE note_id = ${note.row.id} AND projection = ${BACKFILL_MARKER}`)
        const report = backfillReport()
        expect(await storeTransaction([note.row.id], (tx) => backfillNote(tx, note.row.id, report, '2000-01-01'))).toBe(true)
        expect(report.file.consistent).toBe(1)
      }
      const [after] = await db.execute(sql`SELECT seq::text AS seq FROM notes WHERE id = ${note.row.id}`) as unknown as Array<{ seq: string }>
      expect(after!.seq).toBe(before!.seq)
      const next = await call({ repositoryId: repo, budget_tokens: page.budget, cursor: page.cursor })
      expect(next.error).toBe(true)
      expect(next.text).toMatch(/CURSOR_STALE|BUSY/)
    }
  })

  it('rejects a continuation after the target changes', async () => {
    const page = await continuation()
    codeFiles['src/target.ts'] = 'export function target(): number {\n  return 2\n}\n'
    await syncRepositoryFiles(repo, [{ path: 'src/target.ts', content: codeFiles['src/target.ts']! }], Object.keys(codeFiles))
    await flushExtraction()
    const next = await call({ repositoryId: repo, budget_tokens: page.budget, cursor: page.cursor })
    expect(next.error).toBe(true)
    expect(next.text).toMatch(/CURSOR_STALE|BUSY/)
  })

  it('does not reuse a snapshot for a purged and recreated note at the same path', async () => {
    const old = (await readNote(vault, 'docs/target'))!
    const first = await call({})
    expect(first.error, first.text).toBe(false)
    expect(first.text).toContain(old.row.id)
    await softDeleteNote(vault, 'docs/target', { type: 'mcp', id: randomUUID() })
    await purgeNote(vault, old.row.id)
    const replacement = await createNote(vault, { type: 'docs', name: 'target', body: 'Replacement.\n' })
    expect(replacement.id).not.toBe(old.row.id)
    await flushEmbeddings()
    await flushProjections()
    const next = await call({})
    expect(next.error, next.text).toBe(false)
    expect(next.text).toContain(replacement.id)
    expect(next.text).not.toContain(old.row.id)
  })
  it('does not snapshot unknown presentation availability and still applies literal filtering', async () => {
    await db.execute(sql`
      UPDATE notes SET frontmatter = frontmatter || jsonb_build_object('padding', repeat('z', 12000))
      WHERE vault_id = ${vault} AND path = 'docs/six'`)
    const [stored] = await db.execute(sql`
      SELECT pg_column_compression(frontmatter) AS compression FROM notes WHERE vault_id = ${vault} AND path = 'docs/six'
    `) as unknown as Array<{ compression: string | null }>
    expect(stored!.compression).not.toBeNull()
    const handle = vi.spyOn(handles, 'resultHandle')
    const targetLoads = vi.spyOn(explainData, 'loadNoteExplanation')
    try {
      const first = await call({ grep: 'docs/one', budget_tokens: 2000 })
      expect(first.error, first.text).toBe(false)
      const filtered = JSON.parse(first.text) as { cites?: Array<{ at: string }>; truncated?: { cursor?: string | null }; filter?: { sections: { cites: { more: boolean } } }; snapshot?: unknown; resultId?: unknown }
      expect(filtered.filter).toBeDefined()
      expect(filtered.cites?.some((item) => item.at.includes('docs/one'))).toBe(true)
      expect(filtered.cites?.some((item) => item.at.includes('docs/two'))).toBe(false)
      expect(filtered.filter?.sections.cites.more).toBe(true)
      expect(filtered.truncated?.cursor ?? null).toBeNull()
      expect(filtered.snapshot).toBeUndefined()
      expect(filtered.resultId).toBeUndefined()
      expect(handle).toHaveBeenCalled()
      expect(handle.mock.calls[0]![0]).toMatchObject({ transient: true })
      expect(handle.mock.results[0]!.value.snapshot).toBeUndefined()
      const direct = await call({ query: 'docs/six' })
      expect(direct.error).toBe(true)
      expect(direct.text).toMatch(/presentation-unavailable/)
      const again = await call({ query: 'docs/six' })
      expect(again.error).toBe(true)
      expect(again.text).toMatch(/presentation-unavailable/)
      expect(again.text).not.toMatch(/"cursor"\s*:\s*"|"snapshot"|"resultId"/)
      expect(targetLoads).toHaveBeenCalledTimes(3)
    } finally {
      targetLoads.mockRestore()
      handle.mockRestore()
    }
  })
})
