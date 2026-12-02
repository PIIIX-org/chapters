import { beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { db } from '../src/db/client.js'
import { noteLinks, notes, repositories, vaults } from '../src/db/schema.js'
import { ExplainWork } from '../src/mcp/explain-work.js'
import { loadCodeExplanation, loadNoteExplanation } from '../src/repositories/explain.js'
import { flushExtraction } from '../src/repositories/extraction-queue.js'
import { syncRepositoryFiles } from '../src/repositories/store.js'
import { explainAnswer } from '../src/mcp/explain.js'
import { render } from '../src/mcp/response.js'
import { createActiveUser } from './helpers.js'

let repositoryId: string
let vaultId: string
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
  ]
  await syncRepositoryFiles(repositoryId, files, files.map((file) => file.path))
  await flushExtraction()
}, 60_000)

const code = (target: Parameters<typeof loadCodeExplanation>[1]) => loadCodeExplanation(repositoryId, target, {}, [], new ExplainWork())
async function note(name: string, frontmatter: Record<string, unknown>, body = 'x\n') {
  const [row] = await db.insert(notes).values({ vaultId, type: 'concept', name, path: `concept/${name}`, frontmatter: { type: 'concept', ...frontmatter }, body }).returning()
  return row!
}

describe('compound source admission boundaries', () => {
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
