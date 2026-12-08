import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { sql } from '../src/db/client.js'
import { flushEmbeddings } from '../src/search/embedding-queue.js'
import { createActiveUser, loginCookie } from './helpers.js'

let app: FastifyInstance
let ownerCookie: string
let strangerCookie: string
let vaultId: string

interface GraphResponse {
  nodes: Array<{ id: string; path: string; community: number }>
  edges: Array<{ source: string; target: string; kind: string }>
}

async function captureGraphFailure() {
  try {
    const snapshot = await sql.begin('isolation level repeatable read read only', async (tx) => {
      await tx`SET LOCAL statement_timeout = '1000ms'`
      const notes = await tx`
        SELECT id, path, seq::text FROM notes
        WHERE vault_id = ${vaultId} AND deleted_at IS NULL
        ORDER BY path LIMIT 8
      `
      const blocks = await tx`
        SELECT b.owner_id, b.block_id, b.kind, b.content_hash, b.owner_version,
               b.embed_key, b.embedding IS NULL AS embedding_missing
        FROM blocks b JOIN notes n ON b.owner_type = 'note' AND b.owner_id = n.id
        WHERE n.vault_id = ${vaultId} AND n.deleted_at IS NULL
        ORDER BY b.owner_id, b.block_id LIMIT 32
      `
      const edges = await tx`
        SELECT e.node_a_id, e.node_b_id, e.similarity
        FROM semantic_edges e
        JOIN notes a ON e.node_a_type = 'note' AND e.node_a_id = a.id
        JOIN notes b ON e.node_b_type = 'note' AND e.node_b_id = b.id
        WHERE a.vault_id = ${vaultId} AND b.vault_id = ${vaultId}
          AND a.deleted_at IS NULL AND b.deleted_at IS NULL
        ORDER BY e.node_a_id, e.node_b_id LIMIT 32
      `
      const jobs = await tx`
        SELECT id::text, kind, attempts, last_error IS NOT NULL AS has_error,
               lease_until, created_at, done_at
        FROM jobs
        WHERE payload->>'vaultId' = ${vaultId}
           OR payload->>'ownerId' IN (
             SELECT id::text FROM notes WHERE vault_id = ${vaultId}
           )
           OR payload->>'noteId' IN (
             SELECT id::text FROM notes WHERE vault_id = ${vaultId}
           )
        ORDER BY id LIMIT 32
      `
      const similarities = await tx`
        SELECT x.owner_id AS source, y.owner_id AS target,
               max(1 - (x.embedding <=> y.embedding)) AS similarity
        FROM blocks x
        JOIN notes a ON x.owner_type = 'note' AND x.owner_id = a.id
        JOIN blocks y ON y.owner_type = 'note' AND x.owner_id < y.owner_id
        JOIN notes b ON y.owner_id = b.id
        WHERE a.vault_id = ${vaultId} AND b.vault_id = ${vaultId}
          AND a.deleted_at IS NULL AND b.deleted_at IS NULL
          AND x.embedding IS NOT NULL AND y.embedding IS NOT NULL
        GROUP BY x.owner_id, y.owner_id
        ORDER BY x.owner_id, y.owner_id LIMIT 16
      `
      return { vaultId, notes, blocks, edges, jobs, similarities }
    })
    const record = JSON.stringify(snapshot)
    if (Buffer.byteLength(record) > 32768) throw new RangeError('graph diagnostic exceeds32KiB')
    console.error('GRAPH_SEARCH_DIAGNOSTIC ' + record)
  } catch (error) {
    console.error('GRAPH_SEARCH_DIAGNOSTIC_FAILED ' + (error instanceof Error ? 'Error' : 'UnknownError'))
  }
}

async function createNote(
  cookie: string,
  vault: string,
  type: string,
  name: string,
  body: string,
  frontmatter?: Record<string, unknown>,
) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/vaults/${vault}/notes`,
    headers: { cookie },
    body: { type, name, body, frontmatter: { type, ...frontmatter } },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as { id: string; path: string }
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const owner = await createActiveUser()
  const stranger = await createActiveUser()
  ownerCookie = await loginCookie(app, owner.email)
  strangerCookie = await loginCookie(app, stranger.email)
  vaultId = (
    (await app.inject({
      method: 'POST',
      url: '/api/vaults',
      headers: { cookie: ownerCookie },
      body: { name: 'Graph vault' },
    })).json() as { id: string }
  ).id

  await createNote(ownerCookie, vaultId, 'projects', 'apollo', 'Rocket engine design. See [[people/wernher]].')
  await createNote(ownerCookie, vaultId, 'people', 'wernher', 'Chief rocket engine designer for the apollo program.', { tags: ['engineering'] })
  await createNote(ownerCookie, vaultId, 'people', 'margaret', 'Software lead writing guidance software.', { tags: ['engineering'] })
  await createNote(ownerCookie, vaultId, 'notes', 'grocery', 'Buy milk and coffee beans tomorrow.')
  await flushEmbeddings()
})

afterAll(async () => app.close())

describe('graph', () => {
  it('assembles extracted, structural, and semantic edges with communities', async (context) => {
    context.onTestFailed(captureGraphFailure)
    const res = await app.inject({
      method: 'GET',
      url: `/api/vaults/${vaultId}/graph`,
      headers: { cookie: ownerCookie },
    })
    expect(res.statusCode).toBe(200)
    const graph = res.json() as GraphResponse
    expect(graph.nodes).toHaveLength(4)

    const byPath = new Map(graph.nodes.map((n) => [n.path, n.id]))
    const hasEdge = (a: string, b: string, kind: string) =>
      graph.edges.some(
        (e) =>
          e.kind === kind &&
          ((e.source === byPath.get(a) && e.target === byPath.get(b)) ||
            (e.source === byPath.get(b) && e.target === byPath.get(a))),
      )

    // Extracted from the wikilink.
    expect(hasEdge('projects/apollo', 'people/wernher', 'extracted')).toBe(true)
    // Structural: same type + shared tag.
    expect(hasEdge('people/wernher', 'people/margaret', 'structural')).toBe(true)
    // Semantic: apollo and wernher share heavy vocabulary (rocket/engine/apollo).
    expect(hasEdge('projects/apollo', 'people/wernher', 'semantic')).toBe(true)
    // Communities assigned to every node.
    expect(graph.nodes.every((n) => typeof n.community === 'number')).toBe(true)
  })

  it('filters by type', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/vaults/${vaultId}/graph?types=people`,
      headers: { cookie: ownerCookie },
    })
    const graph = res.json() as GraphResponse
    expect(graph.nodes).toHaveLength(2)
    expect(graph.nodes.every((n) => n.path.startsWith('people/'))).toBe(true)
  })

  it('rejects an unknown aggregate and a non-numeric community (#101)', async () => {
    const bad = [
      `/api/vaults/${vaultId}/graph?aggregate=bogus`,
      `/api/vaults/${vaultId}/graph?community=-1`,
      `/api/vaults/${vaultId}/graph?community=abc`,
      '/api/graph/merged?aggregate=bogus',
      '/api/graph/merged?community=1.5',
    ]
    for (const url of bad) {
      const res = await app.inject({ method: 'GET', url, headers: { cookie: ownerCookie } })
      expect(res.statusCode, url).toBe(400)
    }
    // Control: the accepted shape on the same routes.
    const ok = await app.inject({
      method: 'GET',
      url: `/api/vaults/${vaultId}/graph?aggregate=community&community=0`,
      headers: { cookie: ownerCookie },
    })
    expect(ok.statusCode).toBe(200)
  })

  it('is invisible to strangers', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/vaults/${vaultId}/graph`,
      headers: { cookie: strangerCookie },
    })
    expect(res.statusCode).toBe(404)
  })

  it('merged view honors mergeable gate + preference + live access', async () => {
    // Preference set but vault not mergeable → empty merged graph.
    await app.inject({
      method: 'PUT',
      url: `/api/vaults/${vaultId}/graph-preference`,
      headers: { cookie: ownerCookie },
      body: { include: true },
    })
    let merged = (
      await app.inject({ method: 'GET', url: '/api/graph/merged', headers: { cookie: ownerCookie } })
    ).json() as GraphResponse
    expect(merged.nodes).toHaveLength(0)

    // Owner flips mergeable on → nodes appear.
    await app.inject({
      method: 'PATCH',
      url: `/api/vaults/${vaultId}`,
      headers: { cookie: ownerCookie },
      body: { mergeable: true },
    })
    merged = (
      await app.inject({ method: 'GET', url: '/api/graph/merged', headers: { cookie: ownerCookie } })
    ).json() as GraphResponse
    expect(merged.nodes.length).toBeGreaterThan(0)
  })
})

describe('search', () => {
  beforeAll(async () => {
    await createNote(
      ownerCookie,
      vaultId,
      'notes',
      'zeppelin-log',
      'Zeppelin airship engineering log for launch scheduling.',
      { timestamp: '2026-03-01T00:00:00Z' },
    )
    await flushEmbeddings()
  })

  it('filters by type, dropping results of the wrong type', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/vaults/${vaultId}/search?q=rocket&types=people`,
      headers: { cookie: ownerCookie },
    })
    const results = res.json<{ results: Array<{ path: string }> }>().results
    expect(results.length).toBeGreaterThan(0)
    const paths = results.map((r) => r.path)
    expect(paths).toContain('people/wernher')
    expect(paths).not.toContain('projects/apollo')
  })

  it('filters by tag, dropping untagged results', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/vaults/${vaultId}/search?q=rocket&tags=engineering`,
      headers: { cookie: ownerCookie },
    })
    const results = res.json<{ results: Array<{ path: string }> }>().results
    expect(results.length).toBeGreaterThan(0)
    const paths = results.map((r) => r.path)
    expect(paths).toContain('people/wernher')
    expect(paths).not.toContain('projects/apollo')
  })

  it('filters by since/until on the last change, not frontmatter timestamp (#446)', async () => {
    const paths = async (qs: string) => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/vaults/${vaultId}/search?q=zeppelin&${qs}`,
        headers: { cookie: ownerCookie },
      })
      return res.json<{ results: Array<{ path: string }> }>().results.map((r) => r.path)
    }
    // Written just now, with a frontmatter timestamp of 2026-03-01: the write counts.
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString()
    const inAnHour = new Date(Date.now() + 3_600_000).toISOString()
    expect(await paths(`since=${hourAgo}`)).toContain('notes/zeppelin-log')
    expect(await paths(`since=${inAnHour}`)).not.toContain('notes/zeppelin-log')
    expect(await paths(`until=${inAnHour}`)).toContain('notes/zeppelin-log')
    expect(await paths('until=2021-01-01')).not.toContain('notes/zeppelin-log')
    // A bound that is no date matches nothing.
    expect(await paths('since=yesterday')).not.toContain('notes/zeppelin-log')
  })

  it('per-vault and everywhere search filter identically', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/search?q=rocket&types=people',
      headers: { cookie: ownerCookie },
    })
    const results = res.json<{ results: Array<{ path: string }> }>().results
    expect(results.length).toBeGreaterThan(0)
    const paths = results.map((r) => r.path)
    expect(paths).toContain('people/wernher')
    expect(paths).not.toContain('projects/apollo')
  })

  it('finds notes by keyword with a highlighted snippet', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/vaults/${vaultId}/search?q=guidance software`,
      headers: { cookie: ownerCookie },
    })
    expect(res.statusCode).toBe(200)
    const results = res.json<{ results: Array<{ path: string; snippet: string }> }>().results
    expect(results[0]?.path).toBe('people/margaret')
    expect(results[0]?.snippet).toContain('<b>')
  })

  it('finds conceptually related notes without exact keywords (hybrid)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/vaults/${vaultId}/search?q=rocket engine`,
      headers: { cookie: ownerCookie },
    })
    const paths = res.json<{ results: Array<{ path: string }> }>().results.map((r) => r.path)
    expect(paths).toContain('projects/apollo')
    expect(paths).toContain('people/wernher')
  })

  it('search everywhere covers accessible vaults only — revocation applies instantly', async () => {
    const reader = await createActiveUser()
    const readerCookie = await loginCookie(app, reader.email)

    // Nothing accessible → nothing found, not even a hint.
    let res = await app.inject({
      method: 'GET',
      url: '/api/search?q=rocket',
      headers: { cookie: readerCookie },
    })
    expect(res.json()).toMatchObject({ status: 'no_match', results: [] })

    const share = await app.inject({
      method: 'POST',
      url: `/api/vaults/${vaultId}/shares`,
      headers: { cookie: ownerCookie },
      body: { granteeType: 'user', granteeId: reader.id, permission: 'read' },
    })
    const shareId = (share.json() as { id: string }).id
    res = await app.inject({
      method: 'GET',
      url: '/api/search?q=rocket',
      headers: { cookie: readerCookie },
    })
    expect(res.json<{ results: unknown[] }>().results.length).toBeGreaterThan(0)

    await app.inject({
      method: 'DELETE',
      url: `/api/vaults/${vaultId}/shares/${shareId}`,
      headers: { cookie: ownerCookie },
    })
    res = await app.inject({
      method: 'GET',
      url: '/api/search?q=rocket',
      headers: { cookie: readerCookie },
    })
    expect(res.json()).toMatchObject({ status: 'no_match', results: [] })
  })
})
