import { describe, expect, test } from 'vitest'
import { explainCodeTarget, explainNoteTarget } from '../src/mcp/explain-target.js'
import { EXPLAIN_LIMITS, ExplainWork, explainUnavailable } from '../src/mcp/explain-work.js'
import { toErrorEnvelope } from '../src/mcp/errors.js'
import { ranked, render, type Budgeted } from '../src/mcp/response.js'
import { resultHandle } from '../src/mcp/result-handle.js'

const parse = (query: string) => explainCodeTarget(query, new ExplainWork())

describe('compound target grammar', () => {
  test.each([
    ['src/a:b.ts:10-20', 'src/a:b.ts', 10, 20],
    ['src/a.ts#L10-L20', 'src/a.ts', 10, 20],
    ['src/a.ts:L10-', 'src/a.ts', 10, null],
    ['src/a.ts: l10 - L20 ', 'src/a.ts', 10, 20],
    ['src/a.ts#l10', 'src/a.ts', 10, 10],
    ['src/a#Lfile.ts:10-20', 'src/a#Lfile.ts', 10, 20],
  ] as const)('reads the actual final located delimiter in %s', (query, path, start, end) => {
    expect(parse(query)).toEqual({ kind: 'range', path, start, end })
  })

  test.each(['src/a.ts:10-x', 'src/a.ts:L1000000000-L1000000001', 'src/a.ts:L0-2', 'src/a.ts:2-1', 'src/a.ts:-1-2', 'src/a.ts:1--2', 'src/a.ts#Lbad', 'src/a.ts#L', ':1-2'])('refuses malformed new ranges without symbol fallback: %s', (query) => {
    expect(() => parse(query)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }))
  })

  test.each(['std::vector', 'type:Factory', 'type:List', 'src/a.ts#notes', 'b_abcdefghijkl', '12345678-1234-1234-1234-123456789abc'])('preserves unrelated literal/symbol identity: %s', (query) => {
    expect(parse(query)).toEqual({ kind: 'symbol', query })
  })

  test.each([0, 10, 1000000000])('retains legacy plain-digit semantics at %s', (line) => {
    expect(parse(`src/a:b.ts:${line}`)).toEqual({ kind: 'line', path: 'src/a:b.ts', line })
  })

  test('uses canonical note paths without inventing a note locator grammar', () => {
    expect(explainNoteTarget(' docs\\alpha.md ', new ExplainWork())).toBe('docs/alpha')
    expect(explainNoteTarget('a/b/c/d/e/f/g/h', new ExplainWork())).toBe('a/b/c/d/e/f/g/h')
    for (const query of ['', '../a', 'a/.hidden', '/a', 'a/', 'a//b', 'a\0b', 'a/b/c/d/e/f/g/h/i', 'docs/a#L1']) {
      expect(() => explainNoteTarget(query, new ExplainWork()), query).toThrow()
    }
  })

  test('enforces actual UTF-8 bytes rather than UTF-16 length before lookup', () => {
    expect(() => parse(`${'名'.repeat(1400)}:1-2`)).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }))
    expect(() => explainNoteTarget('a'.repeat(513), new ExplainWork())).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }))
    expect(() => parse('s'.repeat(2049))).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }))
  })
})

describe('compound work reservations', () => {
  test('charges repeated processing and repeated materialization across operations', () => {
    const work = new ExplainWork()
    work.visit(EXPLAIN_LIMITS.visited - 8)
    expect(() => work.visit(9)).toThrow(expect.objectContaining({ code: 'TOO_LARGE', extra: expect.objectContaining({ rule: 'size-exceeded' }) }))
    const wire = new ExplainWork()
    wire.materialize(EXPLAIN_LIMITS.materialized - 8)
    expect(() => wire.materialize(9)).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }))
    const repeated = new ExplainWork()
    repeated.json({ value: 'x'.repeat(1000) })
    repeated.visit(EXPLAIN_LIMITS.visited - 7000)
    expect(() => repeated.json({ value: 'x'.repeat(1000) })).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }))
  })

  test('bounds frontmatter node visits and each SQL category independently', () => {
    const nodes = new ExplainWork()
    nodes.visit(0, EXPLAIN_LIMITS.nodeVisits)
    expect(() => nodes.visit(0, 1)).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }))
    for (const [kind, limit] of [['data', 16], ['permission', 4]] as const) {
      const work = new ExplainWork()
      for (let i = 0; i < limit; i++) work.sql(kind)
      expect(() => work.sql(kind)).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }))
    }
  })

  test('prepaid permission work survives exhaustion without adding a fifth statement', () => {
    const work = new ExplainWork()
    for (let i = 0; i < 3; i++) work.sql('permission')
    const reserved = work.reservePermission()
    expect(() => work.sql('permission')).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }))
    expect(() => work.visit(EXPLAIN_LIMITS.visited)).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }))
    reserved.visit(1024)
    reserved.materialize(1024)
    reserved.sql('permission')
    expect(() => reserved.sql('permission')).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }))
    expect(() => reserved.visit(EXPLAIN_LIMITS.visited)).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }))
  })

  test('charges transaction controls inside the prepaid final permission allowance', () => {
    const ordinary = new ExplainWork()
    ordinary.sql('permission')
    expect(ordinary.canMaterialize(EXPLAIN_LIMITS.materialized)).toBe(false)
    expect(ordinary.canVisit(EXPLAIN_LIMITS.visited)).toBe(false)
    const parent = new ExplainWork()
    const reserved = parent.reservePermission()
    expect(parent.canMaterialize(EXPLAIN_LIMITS.materialized - 128 * 1024)).toBe(true)
    expect(parent.canVisit(EXPLAIN_LIMITS.visited - 512 * 1024)).toBe(true)
    reserved.sql('permission')
    expect(reserved.canMaterialize(128 * 1024)).toBe(false)
    expect(reserved.canVisit(512 * 1024)).toBe(false)
    expect(() => reserved.sql('permission')).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }))
  })

  test('unsupported presentation is not mislabeled as proven oversize', () => {
    let failure: unknown
    try { explainUnavailable('compressed metadata') } catch (error) { failure = error }
    expect(toErrorEnvelope(failure)).toMatchObject({ code: 'CONFLICT', retryable: false, rule: 'presentation-unavailable' })
  })
})

test('unknown source availability still filters the computed set but cannot mint a durable cursor', () => {
  const answer: Budgeted = {
    head: { refs: 'explain' }, transient: true, incomplete: true,
    sections: [ranked({ name: 'cites', items: [{ id: 'a', context: 'other' }, { id: 'b', context: 'needle' }], id: (item) => item.id, limit: 1 })],
  }
  const filtered = resultHandle(answer, 'snapshot', 'needle')
  expect(filtered.snapshot).toBeUndefined()
  const rendered = render(filtered, { tool: 'find_symbols', fingerprint: 'args', budget: 1000, at: null })
  const value = JSON.parse(rendered.text)
  expect(value.cites).toEqual([{ id: 'b', context: 'needle' }])
  expect(value.filter.sections.cites).toEqual({ scanned: 2, matched: 1, more: true })
  expect(value.truncated).toMatchObject({ cursor: null })
  expect(() => render(filtered, { tool: 'find_symbols', fingerprint: 'args', budget: 1000, at: { s: 0, p: 0 } })).toThrow(expect.objectContaining({ code: 'CURSOR_STALE' }))
})
