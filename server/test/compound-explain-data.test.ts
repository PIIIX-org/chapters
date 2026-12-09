import { beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { db } from '../src/db/client.js'
import { blocks, codeEdges, noteLinks, notes, repositories, repositoryFiles, vaults } from '../src/db/schema.js'
import { EXPLAIN_LIMITS, ExplainWork } from '../src/mcp/explain-work.js'
import { loadCodeExplanation, loadNoteExplanation } from '../src/repositories/explain.js'
import { bodyStartLine, renderNoteFile } from '../src/notes/projector.js'
import { flushExtraction } from '../src/repositories/extraction-queue.js'
import { syncRepositoryFiles } from '../src/repositories/store.js'
import { createActiveUser } from './helpers.js'

let repositoryId: string
let vaultId: string
let otherVaultId: string

beforeAll(async () => {
  const owner = await createActiveUser()
  const [repo] = await db.insert(repositories).values({ name: 'compound-data', ownerId: owner.id, ingestionMethod: 'agent_push' }).returning()
  repositoryId = repo!.id
  const [vault, otherVault] = await db.insert(vaults).values([
    { name: 'compound-data', ownerId: owner.id },
    { name: 'compound-data-other', ownerId: owner.id },
  ]).returning()
  vaultId = vault!.id
  otherVaultId = otherVault!.id
  const [target, local, foreign, otherTarget] = await db.insert(notes).values([
    { vaultId, type: 'concept', name: 'target', path: 'docs/target', frontmatter: { type: 'concept', title: 'Target' }, body: 'Target\n' },
    { vaultId, type: 'concept', name: 'local', path: 'docs/local', frontmatter: { type: 'concept', title: 'Local' }, body: 'first\n[[docs/target]]\n' },
    { vaultId: otherVault!.id, type: 'concept', name: 'foreign', path: 'docs/foreign', frontmatter: { type: 'concept', title: 'Foreign' }, body: '[[docs/target]]\n' },
    { vaultId: otherVault!.id, type: 'concept', name: 'target', path: 'docs/target', frontmatter: { type: 'concept', title: 'Other Target' }, body: 'Other target\n' },
  ]).returning()
  await db.insert(noteLinks).values([
    { sourceNoteId: target!.id, targetPath: 'docs/target', startLine: 1, endLine: 1 },
    { sourceNoteId: local!.id, targetPath: 'target', startLine: 0, endLine: 0 },
    { sourceNoteId: local!.id, targetPath: 'target.md', startLine: 1, endLine: 99 },
    { sourceNoteId: local!.id, targetPath: 'docs/target', startLine: 2, endLine: 2 },
    { sourceNoteId: foreign!.id, targetPath: 'docs/target', startLine: 1, endLine: 1 },
    { sourceNoteId: otherTarget!.id, targetPath: 'docs/target', startLine: 1, endLine: 1 },
  ])
  const files = [
    { path: 'one.txt', content: 'x\n' },
    { path: 'two.txt', content: 'x\n\n' },
    { path: 'empty.txt', content: '' },
    { path: 'functions.ts', content: 'export function first() {}\nexport function second() {}\n' },
    { path: 'nested.ts', content: 'export class Box {\n  open() {\n    return 1\n  }\n}\n' },
    { path: 'caller.ts', content: "import { first, second } from './functions'\nfirst(); first(); second()\n" },
    { path: 'many.ts', content: Array.from({ length: 51 }, (_, i) => `export function f${i}() {}`).join('\n') + '\n' },
    { path: 'many-caller.ts', content: "import { f49, f50 } from './many'\nf49(); f50()\n" },
    { path: 'tied.ts', content: Array.from({ length: 51 }, (_, i) => `export function tie${i}() {}`).join('\n') + '\n' },
    { path: 'mixed-tie.ts', content: `export class z { ${Array.from({ length: 50 }, (_, i) => `M${String(i).padStart(2, '0')}() {}`).join(' ')} }\n` },
    { path: 'union.ts', content: 'export class A { hit() {} }\nexport class B { hit() {} }\n' },
    { path: 'union-sites.txt', content: 'hit(); hit(); hit(); hit(); hit(); hit(); hit();\n' },
    { path: 'pending.ts', content: 'export function pending() {}\n' },
    { path: 'oversized-key.ts', content: 'export function sized() {}\n' },
  ]
  await syncRepositoryFiles(repositoryId, files, files.map((file) => file.path))
  await flushExtraction()
}, 60_000)

const code = (target: Parameters<typeof loadCodeExplanation>[1]) =>
  loadCodeExplanation(repositoryId, target, {}, [], new ExplainWork())

describe('compound explanation source data', () => {
  it('uses the actual whole-file span for legacy fallback, including trailing blank lines', async () => {
    const one = await code({ kind: 'line', path: 'one.txt', line: 999 })
    const two = await code({ kind: 'line', path: 'two.txt', line: 999 })
    expect(one.target?.at).toBe('one.txt#L1')
    expect(two.target?.at).toBe('two.txt#L1-L2')
    expect(one.target?.source).toMatchObject({ repositoryId, path: 'one.txt', sha256: createHash('sha256').update('x\n').digest('hex') })
  })

  it('does not invent a location for an empty legacy file', async () => {
    const result = await code({ kind: 'line', path: 'empty.txt', line: 999 })
    expect(result.kind).toBe('empty')
    expect(result.target?.at).toBeUndefined()
    expect(result.definitions).toEqual([])
  })

  it('unions inbound sites for every definition and preserves same-line columns', async () => {
    const result = await code({ kind: 'range', path: 'functions.ts', start: 1, end: 2 })
    expect(result.definitions).toHaveLength(2)
    const sites = result.callers.filter((site) => site.at === 'caller.ts:2')
    expect(sites).toHaveLength(3)
    expect(new Set(sites.map((site) => site.col)).size).toBe(3)
    expect(new Set(sites.map((site) => site.id)).size).toBe(3)
  })

  it('includes both enclosing and nested definitions overlapping the selected line', async () => {
    const result = await code({ kind: 'range', path: 'nested.ts', start: 3, end: 3 })
    expect(result.definitions.map((item) => item.name)).toEqual(['Box', 'open'])
  })

  it('keeps distinct vault identities and does not let repeated links hide other citing notes', async () => {
    const target = `repo:compound-data/functions.ts`
    const [first, second] = await db.insert(notes).values([vaultId, otherVaultId].map((id) => ({
      vaultId: id, type: 'concept', name: 'same', path: 'docs/same',
      frontmatter: { type: 'concept', title: 'Same' }, body: `[[${target}]]\n[[${target}]]\n`,
    }))).returning()
    await db.insert(noteLinks).values([
      { sourceNoteId: first!.id, targetPath: target, startLine: 1, endLine: 1 },
      { sourceNoteId: first!.id, targetPath: target, startLine: 2, endLine: 2 },
      { sourceNoteId: second!.id, targetPath: target, startLine: 1, endLine: 1 },
    ])
    const result = await loadCodeExplanation(repositoryId, { kind: 'range', path: 'functions.ts', start: 1, end: 2 }, {}, [vaultId, otherVaultId], new ExplainWork())
    expect(result.cites).toHaveLength(2)
    expect(new Set(result.cites.map((item) => 'vaultId' in item.source ? item.source.vaultId : undefined))).toEqual(new Set([vaultId, otherVaultId]))
    expect(new Set(result.cites.map((item) => item.id))).toEqual(new Set([first!.id, second!.id]))
  })

  it('bounds distinct definitions before the inbound union and records overflow', async () => {
    const result = await code({ kind: 'range', path: 'many.ts', start: 1, end: 51 })
    expect(result.definitions).toHaveLength(50)
    expect(result.incomplete).toBe(true)
    expect(result.extra.definitionOverflow).toBe(true)
    expect(result.candidates).toEqual([])
    expect(result.callers.filter((site) => site.at === 'many-caller.ts:2')).toHaveLength(1)
  })

  it('orders tied definitions by bare name and stable block key before the boundary', async () => {
    const [file] = await db.select({ id: repositoryFiles.id }).from(repositoryFiles)
      .where(and(eq(repositoryFiles.repositoryId, repositoryId), eq(repositoryFiles.path, 'tied.ts')))
    const symbols = await db.select({ id: blocks.id, blockId: blocks.blockId }).from(blocks)
      .where(and(eq(blocks.ownerId, file!.id), eq(blocks.kind, 'symbol')))
    const sorted = [...symbols].sort((a, b) => a.blockId < b.blockId ? -1 : 1)
    for (const [index, symbol] of sorted.entries()) {
      const parent = index === 50 ? 'A' : 'Z'
      const name = index === 50 ? 'z' : 'a'
      await db.update(blocks).set({ startLine: 1, endLine: 1, symbolParent: parent, innerPath: `${parent}.${name}` }).where(eq(blocks.id, symbol.id))
    }
    const result = await code({ kind: 'range', path: 'tied.ts', start: 1, end: 1 })
    expect(result.definitions.map((item) => item.name)).toEqual(Array(50).fill('a'))
    expect(result.definitions.map((item) => item.id)).toEqual(sorted.slice(0, 50).map((symbol) => symbol.id))
    expect(result.extra.definitionOverflow).toBe(true)
  })

  it('orders mixed kinds before names at the definition and inbound union boundary', async () => {
    const [file] = await db.select({ id: repositoryFiles.id }).from(repositoryFiles)
      .where(and(eq(repositoryFiles.repositoryId, repositoryId), eq(repositoryFiles.path, 'union-sites.txt')))
    await db.insert(codeEdges).values(['z', 'M48', 'M49'].map((targetName, index) => ({
      sourceFileId: file!.id, repositoryId, line: 1, col: 50 + index, kind: 'call',
      targetName, confidence: 'textual', context: 'z(); M48(); M49();',
    })))
    const result = await code({ kind: 'range', path: 'mixed-tie.ts', start: 1, end: 1 })
    expect(result.definitions.map((item) => item.name)).toEqual(['z', ...Array.from({ length: 49 }, (_, i) => `M${String(i).padStart(2, '0')}`)])
    expect(result.extra.definitionOverflow).toBe(true)
    expect(result.callers.map((item) => item.col)).toEqual([50, 51])
  })

  it('deduplicates overlapping definition matches before the global caller and test lookahead', async () => {
    const [file] = await db.select({ id: repositoryFiles.id }).from(repositoryFiles)
      .where(and(eq(repositoryFiles.repositoryId, repositoryId), eq(repositoryFiles.path, 'union-sites.txt')))
    const rows = ['call', 'test'].flatMap((kind) => Array.from({ length: kind === 'call' ? 7 : 5 }, (_, index) => ({
      sourceFileId: file!.id, repositoryId, line: 1, col: 1 + index * 7, kind,
      targetName: 'hit', confidence: 'textual', context: 'hit(); hit(); hit(); hit(); hit(); hit(); hit();',
    })))
    await db.insert(codeEdges).values(rows).onConflictDoNothing()
    const result = await code({ kind: 'range', path: 'union.ts', start: 1, end: 2 })
    const id = (kind: string, col: number) => createHash('sha256').update(JSON.stringify([
      repositoryId, file!.id, null, null, null, 'hit', null, null, kind, 1, col,
    ])).digest('hex')
    for (const [kind, items, count] of [['call', result.callers, 6], ['test', result.tests, 4]] as const) {
      expect(items.map((item) => item.col)).toEqual(Array.from({ length: count }, (_, index) => 1 + index * 7))
      expect(items.map((item) => item.id)).toEqual(Array.from({ length: count }, (_, index) => id(kind, 1 + index * 7)))
      expect(items.every((item) => item.at === 'union-sites.txt:1')).toBe(true)
      expect(result.extra[`${kind}Overflow`]).toBe(true)
      expect(items.some((item) => item.id === id(kind, 1 + count * 7))).toBe(false)
    }
  })

  it('refuses pending extraction rather than attaching old locations to new content', async () => {
    await db.update(repositoryFiles).set({ extractedHash: null }).where(and(eq(repositoryFiles.repositoryId, repositoryId), eq(repositoryFiles.path, 'pending.ts')))
    await expect(code({ kind: 'range', path: 'pending.ts', start: 1, end: 1 })).rejects.toMatchObject({ code: 'BUSY' })
  })

  it('rejects a stored symbol name before materializing an oversized key', async () => {
    const [file] = await db.select({ id: repositoryFiles.id }).from(repositoryFiles)
      .where(and(eq(repositoryFiles.repositoryId, repositoryId), eq(repositoryFiles.path, 'oversized-key.ts')))
    const [symbol] = await db.select({ id: blocks.id }).from(blocks).where(and(eq(blocks.ownerId, file!.id), eq(blocks.kind, 'symbol')))
    await db.update(blocks).set({ innerPath: 'x'.repeat(EXPLAIN_LIMITS.text + 1) }).where(eq(blocks.id, symbol!.id))
    await expect(code({ kind: 'symbol', query: symbol!.id })).rejects.toMatchObject({ code: 'TOO_LARGE', extra: { rule: 'size-exceeded' } })
  })

  it('refuses when earlier processing leaves insufficient bounded query capacity', async () => {
    const work = new ExplainWork()
    work.visit(1_200_000)
    await expect(loadCodeExplanation(repositoryId, { kind: 'range', path: 'functions.ts', start: 1, end: 2 }, {}, [], work))
      .rejects.toMatchObject({ code: 'TOO_LARGE', extra: { rule: 'size-exceeded' } })
  })
})


describe('compound note source data', () => {
  it('reports sparse catalog coverage as unknown before examining unbounded paths', async () => {
    const owner = await createActiveUser()
    const [vault] = await db.insert(vaults).values({ name: 'sparse-discovery', ownerId: owner.id }).returning()
    await db.insert(notes).values([
      { vaultId: vault!.id, type: 'concept', name: 'target', path: 'docs/target', frontmatter: { type: 'concept' }, body: 'target\n' },
      ...Array.from({ length: 300 }, (_, i) => ({
        vaultId: vault!.id, type: 'concept', name: `sparse-${i}`,
        path: `sparse/${String(i).padStart(3, '0')}-${'x'.repeat(280)}`,
        frontmatter: { type: 'concept' }, body: 'unrelated\n',
      })),
    ])
    const result = await loadNoteExplanation(vault!.id, 'docs/target', new ExplainWork())
    expect(result.cites).toEqual([])
    expect(result.incomplete).toBe(true)
    expect(result.transient).toBe(true)
    expect(result.extra.citationBudget).toBe(true)
    expect(result.extra.unavailableAliases).toBe(true)
  })

  it('does not materialize an oversized stored discovery path as a citation key', async () => {
    const owner = await createActiveUser()
    const [vault] = await db.insert(vaults).values({ name: 'oversized-discovery', ownerId: owner.id }).returning()
    const [, source] = await db.insert(notes).values([
      { vaultId: vault!.id, type: 'concept', name: 'target', path: 'docs/target', frontmatter: { type: 'concept' }, body: 'target\n' },
      { vaultId: vault!.id, type: 'concept', name: 'long', path: `refs/${'x'.repeat(EXPLAIN_LIMITS.notePath)}`, frontmatter: { type: 'concept' }, body: '[[docs/target]]\n' },
    ]).returning()
    await db.insert(noteLinks).values({ sourceNoteId: source!.id, targetPath: 'docs/target', startLine: 1, endLine: 1 })
    const result = await loadNoteExplanation(vault!.id, 'docs/target', new ExplainWork())
    expect(result.cites).toEqual([])
    expect(result.incomplete).toBe(true)
    expect(result.transient).toBe(true)
    expect(result.extra.unavailableCitations).toBe(true)
    expect(result.extra.unavailableAliases).toBe(true)
  })
  it('marks an otherwise complete negative unknown when prior work prevents discovery admission', async () => {
    const owner = await createActiveUser()
    const [vault] = await db.insert(vaults).values({ name: 'charged-discovery', ownerId: owner.id }).returning()
    await db.insert(notes).values({
      vaultId: vault!.id, type: 'concept', name: 'target', path: 'docs/target',
      frontmatter: { type: 'concept' }, body: 'target\n',
    })
    const complete = await loadNoteExplanation(vault!.id, 'docs/target', new ExplainWork())
    expect(complete.cites).toEqual([])
    expect(complete.incomplete).toBe(false)
    const work = new ExplainWork()
    work.visit(2_050_000)
    const partial = await loadNoteExplanation(vault!.id, 'docs/target', work)
    expect(partial.cites).toEqual([])
    expect(partial.incomplete).toBe(true)
    expect(partial.transient).toBe(true)
    expect(partial.extra.citationBudget).toBe(true)
  })

  it('retains exact-path precedence over a competing shorthand alias', async () => {
    const owner = await createActiveUser()
    const [vault] = await db.insert(vaults).values({ name: 'alias-precedence', ownerId: owner.id }).returning()
    const [, , shorthand, canonical] = await db.insert(notes).values([
      { vaultId: vault!.id, type: 'concept', name: 'target', path: 'docs/target', frontmatter: { type: 'concept' }, body: 'target\n' },
      { vaultId: vault!.id, type: 'concept', name: 'other', path: 'target', frontmatter: { type: 'concept' }, body: 'other\n' },
      { vaultId: vault!.id, type: 'concept', name: 'shorthand', path: 'refs/a', frontmatter: { type: 'concept' }, body: '[[target]]\n' },
      { vaultId: vault!.id, type: 'concept', name: 'canonical', path: 'refs/b', frontmatter: { type: 'concept' }, body: '[[docs/target]]\n' },
    ]).returning()
    await db.insert(noteLinks).values([
      { sourceNoteId: shorthand!.id, targetPath: 'target', startLine: 1, endLine: 1 },
      { sourceNoteId: canonical!.id, targetPath: 'docs/target', startLine: 1, endLine: 1 },
    ])
    const result = await loadNoteExplanation(vault!.id, 'docs/target', new ExplainWork())
    expect(result.cites.map((cite) => cite.id)).toEqual([canonical!.id])
    expect(result.incomplete).toBe(false)
  })

  it('finds the first usable link after many invalid links from one source', async () => {
    const owner = await createActiveUser()
    const [vault] = await db.insert(vaults).values({ name: 'late-usable-link', ownerId: owner.id }).returning()
    const [, source] = await db.insert(notes).values([
      { vaultId: vault!.id, type: 'concept', name: 'target', path: 'docs/target', frontmatter: { type: 'concept' }, body: 'target\n' },
      { vaultId: vault!.id, type: 'concept', name: 'source', path: 'docs/source', frontmatter: { type: 'concept' }, body: `${'x\n'.repeat(60)}[[docs/target]]\n` },
    ]).returning()
    await db.insert(noteLinks).values(Array.from({ length: 61 }, (_, i) => ({
      sourceNoteId: source!.id, targetPath: 'docs/target', startLine: i + 1, endLine: i === 60 ? 61 : 100,
    })))
    const result = await loadNoteExplanation(vault!.id, 'docs/target', new ExplainWork())
    expect(result.cites.map((cite) => cite.id)).toEqual([source!.id])
    expect(result.incomplete).toBe(false)
  })

  it('omits a partial alias group rather than citing a later link under real shared work exhaustion', async () => {
    const owner = await createActiveUser()
    const [vault] = await db.insert(vaults).values({ name: 'partial-source-aliases', ownerId: owner.id }).returning()
    const early = 'early-evidence [[target]]'
    const later = '[[docs/target]]'
    const [, complete, partial] = await db.insert(notes).values([
      { vaultId: vault!.id, type: 'concept', name: 'target', path: 'docs/target', frontmatter: { type: 'concept' }, body: 'target\n' },
      { vaultId: vault!.id, type: 'concept', name: 'complete', path: 'docs/a-complete', frontmatter: { type: 'concept' }, body: `${later}\n` },
      { vaultId: vault!.id, type: 'concept', name: 'partial', path: 'docs/z-partial', frontmatter: { type: 'concept' }, body: `${early}\n${`${later}\n`.repeat(4000)}` },
    ]).returning()
    await db.insert(noteLinks).values([
      { sourceNoteId: complete!.id, targetPath: 'docs/target', startLine: 1, endLine: 1, context: later },
      { sourceNoteId: partial!.id, targetPath: 'target', startLine: 1, endLine: 1, context: early },
      ...Array.from({ length: 4000 }, (_, i) => ({
        sourceNoteId: partial!.id, targetPath: 'docs/target', startLine: i + 2, endLine: i + 2, context: later,
      })),
    ])
    const result = await loadNoteExplanation(vault!.id, 'docs/target', new ExplainWork())
    const firstLine = bodyStartLine({ frontmatter: { type: 'concept' }, frontmatterSrc: null })
    expect(result.cites).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: complete!.id, at: `docs/a-complete#L${firstLine}` }),
    ]))
    const bounded = result.cites.find((cite) => cite.id === partial!.id)
    if (bounded) expect(bounded.at).toBe(`docs/z-partial#L${firstLine}`)
    expect(result.incomplete).toBe(true)
    expect(result.transient).toBe(true)
    expect(result.extra.citationBudget).toBe(true)
  })


  it('confines same-path targets and backlinks to each vault independently', async () => {
    for (const [id, path, linkLine] of [
      [vaultId, 'docs/local', 2],
      [otherVaultId, 'docs/foreign', 1],
    ] as const) {
      const rows = await db.execute(sql`SELECT id, path, seq::text AS seq, frontmatter,
        frontmatter_src AS "frontmatterSrc", body FROM notes
        WHERE vault_id = ${id} AND path IN ('docs/target', ${path})`) as unknown as Array<{
          id: string; path: string; seq: string; frontmatter: unknown; frontmatterSrc: unknown; body: string
        }>
      const target = rows.find((row) => row.path === 'docs/target')!
      const backlink = rows.find((row) => row.path === path)!
      const result = await loadNoteExplanation(id, 'docs/target', new ExplainWork())
      expect(result.target!.source).toEqual({
        vaultId: id, path: target.path, id: target.id, seq: target.seq, format: 'okf-render-v1',
        sha256: createHash('sha256').update(renderNoteFile(target)).digest('hex'),
      })
      expect(result.cites).toHaveLength(1)
      expect(result.cites[0]!.source).toEqual({
        vaultId: id, path, id: backlink.id, seq: backlink.seq, format: 'okf-render-v1',
        sha256: createHash('sha256').update(renderNoteFile(backlink)).digest('hex'),
      })
      expect(result.cites[0]!.at).toBe(`${path}#L${bodyStartLine(backlink) + linkLine - 1}`)
    }
  })

  it('bounds distinct citing notes and does not expose the overflow key as an item', async () => {
    await db.insert(notes).values({ vaultId, type: 'concept', name: 'overflow', path: 'docs/overflow', frontmatter: { type: 'concept', title: 'Overflow' }, body: 'x\n' })
    const refs = await db.insert(notes).values(Array.from({ length: 51 }, (_, index) => ({
      vaultId, type: 'concept', name: `source-${index}`, path: `refs/source-${String(index).padStart(2, '0')}`,
      frontmatter: { type: 'concept', title: `Source ${index}` }, body: '[[docs/overflow]]\n',
    }))).returning({ id: notes.id })
    await db.insert(noteLinks).values(refs.map((note) => ({ sourceNoteId: note.id, targetPath: 'docs/overflow', startLine: 1, endLine: 1 })))
    const result = await loadNoteExplanation(vaultId, 'docs/overflow', new ExplainWork())
    expect(result.incomplete).toBe(true)
    expect(result.extra.citationOverflow).toBe(true)
    expect(result.cites.length).toBeLessThanOrEqual(50)
    expect(result.candidates).toEqual([])
    expect(result.cites.some((cite) => cite.id === refs[50]!.id)).toBe(false)
  })

  it('finds a usable source after more than fifty out-of-body links', async () => {
    await db.insert(notes).values({ vaultId, type: 'concept', name: 'usable', path: 'docs/usable', frontmatter: { type: 'concept' }, body: 'x\n' })
    const refs = await db.insert(notes).values(Array.from({ length: 52 }, (_, index) => ({
      vaultId, type: 'concept', name: `candidate-${index}`, path: `crowd/candidate-${String(index).padStart(2, '0')}`,
      frontmatter: { type: 'concept' }, body: '[[docs/usable]]\n',
    }))).returning({ id: notes.id })
    await db.insert(noteLinks).values(refs.map((note, index) => ({
      sourceNoteId: note.id, targetPath: 'docs/usable', startLine: 1, endLine: index === 51 ? 1 : 99,
    })))
    const result = await loadNoteExplanation(vaultId, 'docs/usable', new ExplainWork())
    expect(result.cites.map((cite) => cite.id)).toEqual([refs[51]!.id])
    expect(result.incomplete).toBe(true)
    expect(result.extra.unlocatedCitations).toBeTruthy()
  })

  it('marks bounded distinct-note discovery incomplete without admitting its lookahead', async () => {
    await db.insert(notes).values({ vaultId, type: 'concept', name: 'bounded', path: 'docs/bounded', frontmatter: { type: 'concept' }, body: 'x\n' })
    const refs = await db.insert(notes).values(Array.from({ length: 257 }, (_, index) => ({
      vaultId, type: 'concept', name: `bounded-${index}`, path: `bounded/source-${String(index).padStart(3, '0')}`,
      frontmatter: { type: 'concept' }, body: '[[docs/bounded]]\n',
    }))).returning({ id: notes.id })
    await db.insert(noteLinks).values(refs.map((note) => ({ sourceNoteId: note.id, targetPath: 'docs/bounded', startLine: 1, endLine: 1 })))
    const result = await loadNoteExplanation(vaultId, 'docs/bounded', new ExplainWork())
    expect(result.incomplete).toBe(true)
    expect(result.extra.citationBudget).toBe(true)
    expect(result.extra.citationOverflow).toBe(true)
    expect(result.cites.some((cite) => cite.id === refs[256]!.id)).toBe(false)
  })

  it('hashes the exact canonical presentation and changes identity on recreate', async () => {
    const frontmatter = { type: 'concept', title: 'Recreated' }
    const body = 'hello\n'
    const [first] = await db.insert(notes).values({ vaultId, type: 'concept', name: 'recreated', path: 'docs/recreated', frontmatter, body }).returning()
    const before = await loadNoteExplanation(vaultId, 'docs/recreated', new ExplainWork())
    const source = before.target!.source as Record<string, unknown>
    expect(source).toMatchObject({
      vaultId, path: 'docs/recreated', id: first!.id, format: 'okf-render-v1',
      sha256: createHash('sha256').update(renderNoteFile({ frontmatter, frontmatterSrc: null, body })).digest('hex'),
    })
    expect(typeof source.seq).toBe('string')
    await db.execute(sql`UPDATE notes SET frontmatter_src = '{"title":"Recreated","type":"concept"}'::json WHERE id = ${first!.id}`)
    const reordered = await loadNoteExplanation(vaultId, 'docs/recreated', new ExplainWork())
    const reorderedSource = reordered.target!.source as Record<string, unknown>
    expect(reorderedSource.seq).toBe(source.seq)
    expect(reorderedSource.sha256).not.toBe(source.sha256)
    await db.delete(notes).where(eq(notes.id, first!.id))
    const [second] = await db.insert(notes).values({ vaultId, type: 'concept', name: 'recreated', path: 'docs/recreated', frontmatter, body }).returning()
    const after = await loadNoteExplanation(vaultId, 'docs/recreated', new ExplainWork())
    expect((after.target!.source as Record<string, unknown>).id).toBe(second!.id)
    expect(second!.id).not.toBe(first!.id)
  })

  it('rejects compact JSONB numeric exponent expansion before presentation', async () => {
    const [note] = await db.insert(notes).values({
      vaultId, type: 'concept', name: 'numeric', path: 'docs/numeric',
      frontmatter: { type: 'concept', title: 'Numeric' }, body: 'x\n',
    }).returning()
    await db.execute(sql`UPDATE notes SET frontmatter = jsonb_set(frontmatter, '{value}', '1e100000'::jsonb) WHERE id = ${note!.id}`)
    await expect(loadNoteExplanation(vaultId, 'docs/numeric', new ExplainWork())).rejects.toMatchObject({ code: 'CONFLICT', extra: { rule: 'presentation-unavailable', retryable: false } })
    await db.execute(sql`UPDATE notes SET frontmatter = jsonb_set(frontmatter, '{value}', '0.0000000000000'::jsonb) WHERE id = ${note!.id}`)
    await expect(loadNoteExplanation(vaultId, 'docs/numeric', new ExplainWork())).rejects.toMatchObject({ code: 'CONFLICT', extra: { rule: 'presentation-unavailable', retryable: false } })
  })

  it('bounds raw JSON source without exponent-expanding conversion', async () => {
    const [note] = await db.insert(notes).values({
      vaultId, type: 'concept', name: 'raw-numeric', path: 'docs/raw-numeric',
      frontmatter: { type: 'concept' }, body: 'x\n',
    }).returning()
    await db.execute(sql`UPDATE notes SET frontmatter_src = '{"value":1e100000}'::json WHERE id = ${note!.id}`)
    await expect(loadNoteExplanation(vaultId, 'docs/raw-numeric', new ExplainWork())).rejects.toMatchObject({
      code: 'CONFLICT', extra: { rule: 'presentation-unavailable', retryable: false },
    })
  })

  it('refuses a target when earlier processing exhausted its shared budget', async () => {
    const work = new ExplainWork()
    work.visit(EXPLAIN_LIMITS.visited - 1024)
    await expect(loadNoteExplanation(vaultId, 'docs/target', work)).rejects.toMatchObject({ code: 'TOO_LARGE', extra: { rule: 'size-exceeded' } })
  })

  it('refuses a known oversized body and treats compressed presentation as unavailable', async () => {
    const [, compressed] = await db.insert(notes).values([
      { vaultId, type: 'concept', name: 'large-body', path: 'docs/large-body', frontmatter: { type: 'concept' }, body: 'x'.repeat(65_537) },
      { vaultId, type: 'concept', name: 'compressed', path: 'docs/compressed', frontmatter: { type: 'concept' }, body: '[[docs/target]]\n' },
    ]).returning()
    await expect(loadNoteExplanation(vaultId, 'docs/large-body', new ExplainWork())).rejects.toMatchObject({ code: 'TOO_LARGE', extra: { rule: 'size-exceeded' } })
    await db.execute(sql`UPDATE notes SET frontmatter_src = ${JSON.stringify({ padding: 'x'.repeat(8192) })}::json WHERE id = ${compressed!.id}`)
    await expect(loadNoteExplanation(vaultId, 'docs/compressed', new ExplainWork())).rejects.toMatchObject({ code: 'CONFLICT', extra: { rule: 'presentation-unavailable', retryable: false } })
    await db.insert(noteLinks).values({ sourceNoteId: compressed!.id, targetPath: 'docs/target', startLine: 1, endLine: 1 })
    const partial = await loadNoteExplanation(vaultId, 'docs/target', new ExplainWork())
    expect(partial.incomplete).toBe(true)
    expect(partial.transient).toBe(true)
    expect(partial.cites.some((cite) => cite.id === compressed!.id)).toBe(false)
  })
})