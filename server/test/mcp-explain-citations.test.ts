import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { and, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { buildApp } from '../src/app.js'
import { resetRateLimits } from '../src/mcp/rate-limit.js'
import { syncRepositoryFiles } from '../src/repositories/store.js'
import { flushExtraction } from '../src/repositories/extraction-queue.js'
import { flushEmbeddings } from '../src/search/embedding-queue.js'
import { flushProjections } from '../src/notes/projector.js'
import { db } from '../src/db/client.js'
import { codeEdges, noteLinks, notes, repositoryFiles } from '../src/db/schema.js'
import { renderNoteFile } from '../src/notes/projector.js'
import { createActiveUser, loginCookie } from './helpers.js'

const COMMIT = 'abcdef0123456789abcdef0123456789abcdef01'
let app: FastifyInstance
let client: Client
let cookie: string

type Cite = { vault: string; at: string; fresh: string; source: { vaultId: string; path: string; id: string; seq: string; sha256: string; format: string } }
type Answer = {
  cites: Cite[]
  callers?: Array<{ id: string; at: string; col: number; source: { repositoryId: string; path: string; sha256: string; tree: string } }>
  tests?: Array<{ id: string; at: string; col: number; source: { repositoryId: string; path: string; sha256: string; tree: string } }>
  filter?: { within: string; sections: Record<string, { scanned: number; matched: number; more: boolean }> }
  truncated: false | { level: string }
  snapshot?: string
}

async function post<T>(url: string, body: Record<string, unknown>, as = cookie): Promise<T> {
  const response = await app.inject({ method: 'POST', url, headers: { cookie: as }, body })
  if (response.statusCode >= 400) throw new Error(`fixture POST ${url}: ${response.statusCode}`)
  return response.json<T>()
}

async function repository(name: string, files: Record<string, string>): Promise<string> {
  const { id } = await post<{ id: string }>('/api/repositories', { name, ingestionMethod: 'agent_push' })
  await syncRepositoryFiles(id, Object.entries(files).map(([path, content]) => ({ path, content })), Object.keys(files), { commit: COMMIT })
  await flushExtraction()
  return id
}

async function vault(name: string, as = cookie): Promise<string> {
  return (await post<{ id: string }>('/api/vaults', { name }, as)).id
}

async function note(vaultId: string, name: string, body: string, as = cookie): Promise<void> {
  await post(`/api/vaults/${vaultId}/notes`, { type: 'docs', name, body }, as)
  await flushProjections()
}

async function explain(repositoryId: string, query: string, budget_tokens = 2_000, grep?: string): Promise<{ text: string; json: Answer }> {
  resetRateLimits()
  const result = await client.callTool({ name: 'find_symbols', arguments: { repositoryId, query, refs: 'explain', budget_tokens, grep } })
  const text = (result.content as Array<{ text?: string }>).map((part) => part.text ?? '').join('')
  if (result.isError) throw new Error(text)
  expect(Math.ceil(text.length / 4)).toBeLessThanOrEqual(budget_tokens)
  return { text, json: JSON.parse(text) as Answer }
}

beforeAll(async () => {
  app = await buildApp()
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  cookie = await loginCookie(app, (await createActiveUser()).email)
  const { token } = await post<{ token: string }>('/api/mcp-connections', { name: 'explain-citation-reader', scope: 'account' })
  client = new Client({ name: 'explain-citations', version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
}, 120_000)

afterAll(async () => {
  try {
    await client?.close()
  } finally {
    await app?.close()
  }
})

describe('compound explanation citation provenance', () => {
  it('reports unknown filtered citation coverage without caching a sparse negative', async () => {
    const name = 'explain-sparse-coverage'
    const repositoryId = await repository(name, { 'src/sparse.ts': 'export function sparseTarget() { return 1 }\n' })
    const vaultId = await vault('explain-sparse-coverage-vault')
    await db.insert(notes).values(Array.from({ length: 270 }, (_, i) => ({
      vaultId, type: 'docs', name: `sparse-${i}`,
      path: `sparse/${String(i).padStart(3, '0')}-${'x'.repeat(280)}`,
      frontmatter: { type: 'docs' }, body: 'unrelated\n',
    })))
    const first = await explain(repositoryId, 'sparseTarget', 6000, 'fresh-evidence')
    expect(first.json.cites).toEqual([])
    expect(first.json.filter?.sections.cites).toMatchObject({ scanned: 0, matched: 0, more: true })
    expect(first.json.snapshot).toBeUndefined()

    await db.delete(notes).where(eq(notes.vaultId, vaultId))
    const [source] = await db.insert(notes).values({
      vaultId, type: 'docs', name: 'fresh', path: 'docs/fresh',
      frontmatter: { type: 'docs' }, body: `fresh-evidence [[repo:${name}/src/sparse.ts]]\n`,
    }).returning()
    await db.insert(noteLinks).values({
      sourceNoteId: source!.id, targetPath: `repo:${name}/src/sparse.ts`, startLine: 1, endLine: 1,
      context: 'fresh-evidence',
    })
    const second = await explain(repositoryId, 'sparseTarget', 6000, 'fresh-evidence')
    expect(second.json.cites).toEqual([expect.objectContaining({ vault: vaultId, at: expect.stringMatching(/^docs\/fresh#L\d+/) })])
  })

  it('finds citations written with symbol and line fragments', async () => {
    const name = 'explain-fragment-citations'
    const repositoryId = await repository(name, { 'src/fragment.ts': 'export function fragmentTarget() { return 1 }\n' })
    const vaultId = await vault('explain-fragment-citation-vault')
    await note(vaultId, 'symbol', `[[repo:${name}/src/fragment.ts#fragmentTarget]]\n`)
    await note(vaultId, 'line', `[[code:${name}:src/fragment.ts#L1]]\n`)
    await flushEmbeddings()
    const { json } = await explain(repositoryId, 'fragmentTarget', 6000)
    expect(json.cites.map((cite) => cite.at.split('#')[0])).toEqual(['docs/line', 'docs/symbol'])
  })

  it('repeated links and an invalid alias cannot hide the next distinct readable note', async () => {
    const name = 'explain-distinct-citations'
    const path = 'src/a:b.ts'
    const repositoryId = await repository(name, { [path]: 'export function distinctTarget(): number {\n  return 1\n}\n' })
    const vaultId = await vault('explain-distinct-citation-vault')
    // The slash form does not resolve a path containing a colon; the colon form does.
    const link = `[[repo:${name}:${path}]]`
    await note(vaultId, 'a-many', `[[code:${name}/${path}]]\n${Array.from({ length: 51 }, () => link).join('\n')}\n`)
    await note(vaultId, 'b-once', `A second decision: ${link}\n`)
    const otherCookie = await loginCookie(app, (await createActiveUser()).email)
    const hiddenVault = await vault('explain-hidden-citations', otherCookie)
    await note(hiddenVault, '0-hidden', `Private decision: ${link}\n`, otherCookie)

    const { text, json } = await explain(repositoryId, 'distinctTarget')
    expect(json.cites).toEqual([
      expect.objectContaining({ vault: vaultId, at: expect.stringMatching(/^docs\/a-many#L\d+/) }),
      expect.objectContaining({ vault: vaultId, at: expect.stringMatching(/^docs\/b-once#L\d+/) }),
    ])
    expect(text).not.toContain(hiddenVault)
    expect(text).not.toContain('docs/0-hidden')
  })

  it('retains qualified sources for every returned row across all three item forms', async () => {
    const name = 'explain-located-citations'
    const files: Record<string, string> = {
      'src/store.ts': 'export function persist(id: string): string {\n  return id\n}\n',
    }
    for (let n = 1; n <= 7; n += 1) {
      files[`src/h${n}.ts`] = `import { persist } from './store'\nexport function caller${'x'.repeat(512)}${n}(): string {\n  return persist('${'y'.repeat(600)}')\n}\n`
    }
    for (let n = 1; n <= 3; n += 1) {
      files[`src/t${n}.test.ts`] = `import { persist } from './store'\ntest('persist', () => {\n  persist('${n}')\n})\n`
    }
    const repositoryId = await repository(name, files)
    // Exercise valid long stored contexts using the actual indexed source lines.
    const contexts = sql.join(Array.from({ length: 7 }, (_, n) => {
      const path = `src/h${n + 1}.ts`
      return sql`(${path}, ${files[path]!.split('\n')[2]!.trim()})`
    }), sql`, `)
    await db.execute(sql`UPDATE code_edges e SET context = c.context
      FROM repository_files f, (VALUES ${contexts}) AS c(path, context)
      WHERE e.repository_id = ${repositoryId} AND e.kind = 'call' AND e.line = 3
        AND f.id = e.source_file_id AND f.path = c.path`)
    const vaultIds = [await vault('explain-location-first'), await vault('explain-location-second')]
    for (const vaultId of vaultIds) await note(vaultId, 'same', `Decision: [[repo:${name}/src/store.ts]] ${'d'.repeat(1500)}\n`)
    await db.execute(sql`UPDATE note_links l SET context = rtrim(n.body, E'\n')
      FROM notes n WHERE l.source_note_id = n.id AND n.vault_id IN (${vaultIds[0]}::uuid, ${vaultIds[1]}::uuid)`)

    const notes = await db.execute(sql`SELECT id, vault_id AS "vaultId", path, seq::text AS seq,
      frontmatter, frontmatter_src AS "frontmatterSrc", body FROM notes WHERE vault_id IN (${vaultIds[0]}::uuid, ${vaultIds[1]}::uuid)`) as unknown as Array<{
        id: string; vaultId: string; path: string; seq: string; frontmatter: Record<string, unknown>; frontmatterSrc: Record<string, unknown> | null; body: string
      }>
    const sources = new Map(notes.map((row) => [row.id, {
      vaultId: row.vaultId, path: row.path, id: row.id, seq: row.seq,
      sha256: createHash('sha256').update(renderNoteFile(row)).digest('hex'), format: 'okf-render-v1',
    }]))
    const edges = await db.execute(sql`SELECT json_build_array(repository_id::text, source_file_id::text, source_block_id,
      target_file_id::text, target_block_id, target_name, target_qualified, via, kind, line, col) AS identity
      FROM code_edges WHERE repository_id = ${repositoryId} AND kind IN ('call', 'test')`) as unknown as Array<{ identity: Array<string | number | null> }>
    const edgeIds = new Set(edges.map(({ identity }) => createHash('sha256').update(JSON.stringify(identity)).digest('hex')))

    await flushEmbeddings()
    const seen = new Set<string>()
    const seenVaults = new Set<string>()
    const seenKinds = new Set<string>()
    for (let budget = 256; budget <= 6000 && (seen.size < 3 || seenVaults.size < 2 || seenKinds.size < 2); budget += 32) {
      const { json } = await explain(repositoryId, 'persist', budget)
      const level = json.truncated === false ? 'full' : json.truncated.level
      if (!['full', 'no_context', 'locations'].includes(level)) continue
      for (const cite of json.cites ?? []) {
        expect(vaultIds).toContain(cite.vault)
        expect(cite.at).toMatch(/^docs\/same#L\d+/)
        expect(sources.has(cite.source.id)).toBe(true)
        expect(cite.source).toEqual(sources.get(cite.source.id))
        expect(cite.vault).toBe(cite.source.vaultId)
        seenVaults.add(cite.vault)
      }
      for (const [kind, items] of [['call', json.callers ?? []], ['test', json.tests ?? []]] as const) {
        for (const item of items) {
          expect(edgeIds.has(item.id)).toBe(true)
          expect(item.source).toMatchObject({ repositoryId, path: expect.stringMatching(/^src\//), tree: expect.any(String) })
          expect(files[item.source.path]).toBeDefined()
          expect(item.source.sha256).toBe(createHash('sha256').update(files[item.source.path]!).digest('hex'))
          seenKinds.add(kind)
        }
      }
      if ((json.cites ?? []).length > 0) seen.add(level)
    }
    expect([...seen].sort()).toEqual(['full', 'locations', 'no_context'])
    expect([...seenVaults].sort()).toEqual([...vaultIds].sort())
    expect([...seenKinds].sort()).toEqual(['call', 'test'])
  })

  it('applies global caller and test limits before display and literal filtering', async () => {
    const source = Array.from({ length: 7 }, (_, i) => `hit(); // ${i >= 4 ? `overflow-${i}` : `site-${i}`}`).join('\n') + '\n'
    const repositoryId = await repository('explain-global-union', {
      'src/union.ts': 'export class A { hit() {} }\nexport class B { hit() {} }\n',
      'src/sites.txt': source,
    })
    const [file] = await db.select({ id: repositoryFiles.id }).from(repositoryFiles)
      .where(and(eq(repositoryFiles.repositoryId, repositoryId), eq(repositoryFiles.path, 'src/sites.txt')))
    const rows = ['call', 'test'].flatMap((kind) => Array.from({ length: kind === 'call' ? 7 : 5 }, (_, index) => ({
      repositoryId, sourceFileId: file!.id, line: index + 1, col: 1, kind, targetName: 'hit',
      confidence: 'textual', context: source.split('\n')[index]!,
    })))
    await db.insert(codeEdges).values(rows)
    const id = (kind: string, line: number) => createHash('sha256').update(JSON.stringify([
      repositoryId, file!.id, null, null, null, 'hit', null, null, kind, line, 1,
    ])).digest('hex')
    const { json } = await explain(repositoryId, 'src/union.ts#L1-L2', 6000)
    expect(json.callers?.map((item) => [item.at, item.col, item.id])).toEqual(
      Array.from({ length: 5 }, (_, i) => [`src/sites.txt:${i + 1}`, 1, id('call', i + 1)]))
    expect(json.tests?.map((item) => [item.at, item.col, item.id])).toEqual(
      Array.from({ length: 3 }, (_, i) => [`src/sites.txt:${i + 1}`, 1, id('test', i + 1)]))
    const callOverflow = await explain(repositoryId, 'src/union.ts#L1-L2', 6000, 'overflow-6')
    expect(callOverflow.json.callers ?? []).toEqual([])
    expect(callOverflow.json.filter?.sections.callers).toMatchObject({ scanned: 6, matched: 0 })
    const testOverflow = await explain(repositoryId, 'src/union.ts#L1-L2', 6000, 'overflow-4')
    expect(testOverflow.json.tests ?? []).toEqual([])
    expect(testOverflow.json.filter?.sections.tests).toMatchObject({ scanned: 4, matched: 0 })
    const computed = await explain(repositoryId, 'src/union.ts#L1-L2', 6000, 'overflow-5')
    expect(computed.json.callers?.map((item) => item.id)).toEqual([id('call', 6)])
    expect(computed.json.filter?.sections.callers).toMatchObject({ scanned: 6, matched: 1 })
  })

  it('literal filtering can still select a computed note beyond the five displayed citations', async () => {
    const name = 'explain-filter-citations'
    const repositoryId = await repository(name, { 'src/filter.ts': 'export function filterTarget(): number {\n  return 1\n}\n' })
    const vaultId = await vault('explain-filter-citation-vault')
    for (let n = 1; n <= 7; n += 1) {
      await note(vaultId, `n-${n}`, `${n === 7 ? 'late-evidence' : 'ordinary'}: [[repo:${name}/src/filter.ts]]\n`)
    }
    await flushEmbeddings()

    const { json } = await explain(repositoryId, 'filterTarget', 2_000, 'late-evidence')
    expect(json.cites).toEqual([expect.objectContaining({ vault: vaultId, at: expect.stringMatching(/^docs\/n-7#L\d+/) })])
    expect(json.filter).toMatchObject({ within: 'computed', sections: { cites: { scanned: 7, matched: 1 } } })
  })
})
