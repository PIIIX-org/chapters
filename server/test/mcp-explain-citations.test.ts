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
import { createActiveUser, loginCookie } from './helpers.js'

const COMMIT = 'abcdef0123456789abcdef0123456789abcdef01'
let app: FastifyInstance
let client: Client
let cookie: string

type Cite = { vault: string; at: string; fresh: string; source: { vaultId: string; path: string; id: string; seq: string; sha256: string; format: string } }
type Answer = {
  cites: Cite[]
  callers?: Array<{ source: { repositoryId: string; path: string; sha256: string; tree: string } }>
  tests?: Array<{ source: { repositoryId: string; path: string; sha256: string; tree: string } }>
  filter?: { within: string; sections: Record<string, { scanned: number; matched: number; more: boolean }> }
  truncated: false | { level: string }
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
      files[`src/h${n}.ts`] = `import { persist } from './store'\nexport function caller${'x'.repeat(128)}${n}(): string {\n  return persist('${'y'.repeat(600)}')\n}\n`
    }
    for (let n = 1; n <= 3; n += 1) {
      files[`src/t${n}.test.ts`] = `import { persist } from './store'\ntest('persist', () => {\n  persist('${n}')\n})\n`
    }
    const repositoryId = await repository(name, files)
    const vaultIds = [await vault('explain-location-first'), await vault('explain-location-second')]
    for (const vaultId of vaultIds) await note(vaultId, 'same', `Decision: [[repo:${name}/src/store.ts]]\n`)

    await flushEmbeddings()
    const seen = new Set<string>()
    const seenVaults = new Set<string>()
    for (let budget = 256; budget <= 4096 && (seen.size < 3 || seenVaults.size < 2); budget += 32) {
      const { json } = await explain(repositoryId, 'persist', budget)
      const level = json.truncated === false ? 'full' : json.truncated.level
      if (!['full', 'no_context', 'locations'].includes(level)) continue
      expect(json.callers?.length).toBeGreaterThan(0)
      for (const cite of json.cites ?? []) {
        expect(vaultIds).toContain(cite.vault)
        expect(cite).toMatchObject({
          at: expect.stringMatching(/^docs\/same#L\d+/),
          source: { vaultId: cite.vault, path: 'docs/same', id: expect.stringMatching(/^[0-9a-f-]{36}$/), seq: expect.stringMatching(/^\d+$/), sha256: expect.stringMatching(/^[0-9a-f]{64}$/), format: 'okf-render-v1' },
        })
        seenVaults.add(cite.vault)
      }
      for (const item of [...(json.callers ?? []), ...(json.tests ?? [])]) {
        expect(item.source).toMatchObject({ repositoryId, path: expect.stringMatching(/^src\//), sha256: expect.stringMatching(/^[0-9a-f]{64}$/), tree: expect.any(String) })
        expect(files[item.source.path]).toBeDefined()
        expect(item.source.sha256).toBe(createHash('sha256').update(files[item.source.path]!).digest('hex'))
      }
      seen.add(level)
    }
    expect([...seen].sort()).toEqual(['full', 'locations', 'no_context'])
    expect([...seenVaults].sort()).toEqual([...vaultIds].sort())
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
