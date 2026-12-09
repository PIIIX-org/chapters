import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { sql } from 'drizzle-orm'
import { db } from '../src/db/client.js'
import { noteLinks, notes, repositories, vaults } from '../src/db/schema.js'
import { ExplainWork } from '../src/mcp/explain-work.js'
import { loadCodeExplanation, loadNoteExplanation } from '../src/repositories/explain.js'
import { flushExtraction } from '../src/repositories/extraction-queue.js'
import { syncRepositoryFiles } from '../src/repositories/store.js'
import { explainAnswer } from '../src/mcp/explain.js'
import { render } from '../src/mcp/response.js'
import { resetRateLimits } from '../src/mcp/rate-limit.js'
import { renderNoteFile } from '../src/notes/projector.js'
import { createActiveUser, loginCookie, toolText } from './helpers.js'

let repositoryId: string
let vaultId: string
let app: FastifyInstance
let client: Client
const wideSource = `export function wideSignature(value: '${'s'.repeat(900)}'): string {\n  return value\n}\n`
const gap = 'export function first() {}\n\n\nexport function last() {}\n'
const longPath = `concept/${Array.from({ length: 7 }, () => 'a'.repeat(80)).join('/')}`

beforeAll(async () => {
  const owner = await createActiveUser()
  const [repo] = await db.insert(repositories).values({ ownerId: owner.id, name: 'compound-admission', ingestionMethod: 'agent_push' }).returning()
  const [vault] = await db.insert(vaults).values({ ownerId: owner.id, name: 'compound-admission' }).returning()
  repositoryId = repo!.id
  vaultId = vault!.id
  const files = [
    { path: 'gap.ts', content: gap }, { path: 'empty.txt', content: '' },
    { path: 'many.ts', content: Array.from({ length: 50 }, (_, n) => `export function f${n}() { return ${n} }\n`).join('') },
    { path: 'caller.ts', content: "import { f49 } from './many'\nexport function caller() { return f49() }\n" },
    { path: `${'p'.repeat(4097)}.ts`, content: 'export function legacyLongPath() {}\n' },
    { path: 'wide.ts', content: wideSource },
  ]
  await syncRepositoryFiles(repositoryId, files, files.map((file) => file.path))
  await flushExtraction()
  app = await buildApp()
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  const cookie = await loginCookie(app, owner.email)
  const mint = await app.inject({ method: 'POST', url: '/api/mcp-connections', headers: { cookie }, body: { name: 'admission-reader', scope: 'account', access: 'read', profile: 'reader' } })
  client = new Client({ name: 'admission-reader', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/mcp`), { requestInit: { headers: { authorization: `Bearer ${mint.json<{ token: string }>().token}` } } }))
}, 60_000)

afterAll(async () => {
  await client?.close()
  await app?.close()
})

async function sdkExplain(scope: Record<string, unknown>, query: string, budget: number, cursor?: string) {
  resetRateLimits()
  const result = await client.callTool({ name: 'find_symbols', arguments: { ...scope, query, refs: 'explain', budget_tokens: budget, ...(cursor === undefined ? {} : { cursor }) } })
  const text = toolText(result.content as unknown[])
  expect(Math.ceil(text.length / 4)).toBeLessThanOrEqual(budget)
  return { error: result.isError === true, json: JSON.parse(text), text }
}

const code = (target: Parameters<typeof loadCodeExplanation>[1]) => loadCodeExplanation(repositoryId, target, {}, [], new ExplainWork())
async function note(name: string, frontmatter: Record<string, unknown>, body = 'x\n') {
  const [row] = await db.insert(notes).values({ vaultId, type: 'concept', name, path: `concept/${name}`, frontmatter: { type: 'concept', ...frontmatter }, body }).returning()
  return row!
}

describe('compound source admission boundaries', () => {
  it('compacts an admitted large signature without dropping qualified identity or exceeding any requested budget', async () => {
    for (const budget of [256, 320, 768, 2048]) {
      const answer = await sdkExplain({ repositoryId }, 'wideSignature', budget)
      expect(answer.error, answer.text).toBe(false)
      expect(answer.json.symbol).toMatchObject({
        at: 'wide.ts#L1-L3',
        source: { repositoryId, path: 'wide.ts', sha256: createHash('sha256').update(wideSource).digest('hex'), tree: expect.any(String) },
      })
      if (budget <= 320) expect(answer.json.symbol).not.toHaveProperty('sig')
      if (budget === 2048) expect(answer.json.symbol.sig).toBe(wideSource.split('\n')[0])
    }
  })

  it('refuses a budget smaller than an admitted canonical note identity and retains that full identity when it fits', async () => {
    const segments = Array.from({ length: 8 }, (_, n) => String.fromCharCode(97 + n).repeat(62))
    const path = segments.join('/')
    const [row] = await db.insert(notes).values({ vaultId, type: segments[0]!, name: segments.slice(1).join('/'), path, frontmatter: { type: segments[0]! }, body: 'x\n' }).returning()
    const [revision] = await db.execute(sql`SELECT seq::text AS seq, frontmatter_src AS source FROM notes WHERE id = ${row!.id}`) as unknown as Array<{ seq: string; source: unknown }>
    const canonical = renderNoteFile({ frontmatter: row!.frontmatter, frontmatterSrc: revision!.source, body: row!.body })
    for (const budget of [256, 320, 512, 768, 1024]) {
      const answer = await sdkExplain({ vaultId }, path, budget)
      if (budget <= 320) {
        expect(answer.error).toBe(true)
        expect(answer.json.error).toMatchObject({ code: 'TOO_LARGE', rule: 'size-exceeded', retryable: false })
        expect(answer.json.error.message).toContain('minimum qualified response characters')
      } else {
        expect(answer.error, answer.text).toBe(false)
        expect(answer.json.note).toMatchObject({
          id: row!.id, at: expect.stringMatching(new RegExp(`^${path}#L1`)),
          source: { vaultId, path, id: row!.id, seq: revision!.seq, sha256: createHash('sha256').update(canonical).digest('hex'), format: 'okf-render-v1' },
        })
      }
    }
  })

  it('keeps a real compound continuation within the same declared wire budget', async () => {
    let continued = false
    for (const budget of [256, 384, 512, 640, 768, 1024]) {
      const first = await sdkExplain({ repositoryId }, 'many.ts:1-50', budget)
      expect(first.error, first.text).toBe(false)
      const cursor = first.json.truncated && first.json.truncated.cursor
      if (typeof cursor !== 'string') continue
      const next = await sdkExplain({ repositoryId }, 'many.ts:1-50', budget, cursor)
      expect(next.error, next.text).toBe(false)
      expect(next.json.range.source).toMatchObject({ repositoryId, path: 'many.ts', sha256: expect.stringMatching(/^[0-9a-f]{64}$/), tree: expect.any(String) })
      continued = true
      break
    }
    expect(continued).toBe(true)
  })

  it('clamps open and oversized ends while refusing empty or out-of-file new ranges', async () => {
    for (const end of [null, 999999999]) {
      expect((await code({ kind: 'range', path: 'gap.ts', start: 2, end })).target?.at).toBe('gap.ts#L2-L4')
    }
    await expect(code({ kind: 'range', path: 'gap.ts', start: 5, end: null })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(code({ kind: 'range', path: 'empty.txt', start: 1, end: null })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect((await code({ kind: 'line', path: 'gap.ts', line: 2 })).target).toMatchObject({ at: 'gap.ts#L1-L4', fallback: true })
  })

  it('emits explicit unlocated empty metadata instead of a fake L1 in the public response', async () => {
    const answer = await explainAnswer({ repositoryId, vaultIds: [] }, { query: 'empty.txt:999' }, new ExplainWork())
    const value = JSON.parse(render(answer, { tool: 'find_symbols', fingerprint: 'empty', budget: 2000, at: null }).text)
    expect(value.symbol).toMatchObject({ empty: true, fallback: true, source: { repositoryId, path: 'empty.txt', sha256: createHash('sha256').update('').digest('hex') } })
    expect(value.symbol).not.toHaveProperty('at')
  })

  it('uses the fiftieth definition in the inbound union despite only five display slots', async () => {
    const result = await code({ kind: 'range', path: 'many.ts', start: 1, end: 50 })
    expect(result.definitions).toHaveLength(50)
    expect(result.callers).toEqual([expect.objectContaining({ at: 'caller.ts:2', in: 'caller' })])
  })

  it('refuses a stored oversized code path before copying its key to the response', async () => {
    await expect(code({ kind: 'symbol', query: 'legacyLongPath' })).rejects.toMatchObject({ code: 'TOO_LARGE', extra: { rule: 'size-exceeded' } })
  })

  it('does not transfer or cite a stored note path outside the admitted key bound', async () => {
    await note('target', {})
    const [source] = await db.insert(notes).values({ vaultId, type: 'concept', name: longPath.slice(8), path: longPath, frontmatter: { type: 'concept' }, body: '[[concept/target]]\n' }).returning()
    await db.insert(noteLinks).values({ sourceNoteId: source!.id, targetPath: 'concept/target', startLine: 1, endLine: 1 })
    const result = await loadNoteExplanation(vaultId, 'concept/target', new ExplainWork())
    expect(result.incomplete).toBe(true)
    expect(result.cites).toEqual([])
    expect(JSON.stringify(result)).not.toContain(longPath)
  })

  it.each([
    ['map', Object.fromEntries(Array.from({ length: 65 }, (_, n) => [`k${n}`, null]))],
    ['key', { ['k'.repeat(129)]: null }],
    ['string', { value: 's'.repeat(1025) }],
    ['nodes', { value: Array.from({ length: 257 }, () => null) }],
    ['depth', { value: Array.from({ length: 17 }).reduce<unknown>((value) => ({ child: value }), null) }],
  ])('rejects bounded-datum %s violations before canonical rendering', async (name, frontmatter) => {
    const row = await note(`shape-${name}`, frontmatter as Record<string, unknown>)
    await expect(loadNoteExplanation(vaultId, row.path, new ExplainWork())).rejects.toMatchObject({ code: 'TOO_LARGE', extra: { rule: 'size-exceeded' } })
  })

  it('does not call a conservative numeric-domain rejection a proven byte oversize', async () => {
    const row = await note('compact-domain', {})
    for (const numeric of ['1e19', '1e308']) {
      await db.execute(sql`UPDATE notes SET frontmatter = jsonb_set(frontmatter, '{value}', ${numeric}::jsonb) WHERE id = ${row.id}`)
      await expect(loadNoteExplanation(vaultId, row.path, new ExplainWork())).rejects.toMatchObject({ code: 'CONFLICT', extra: { rule: 'presentation-unavailable', retryable: false } })
    }
  })
})
