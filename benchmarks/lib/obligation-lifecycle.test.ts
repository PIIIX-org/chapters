import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { canonicalJson } from './obligation-accounting.ts'
import { runObligationEpisode } from './obligation-episode.ts'
import type { OwnedObligationResources } from './obligation-note-fixture.ts'
import { OBLIGATION_MANIFEST_SHA256, obligationCollectorFingerprint } from './obligation-source.ts'
import { finalizeObligationInstance, type CompletedObligationInstance } from './obligation-lifecycle.ts'
import { aggregateObligationFiles } from './obligation-run.ts'

const ids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
async function withOwned(mode: 'success' | 'http-failure' | 'transport-failure', run: (fixture: { directory: string; root: string; owned: OwnedObligationResources; active: Set<string>; requests: string[] }) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), 'obligation-cleanup-'))
  const root = join(directory, 'checkout')
  mkdirSync(root)
  writeFileSync(join(root, 'partial-public-source'), 'retained until cleanup')
  writeFileSync(join(directory, 'unrelated-evidence'), 'keep')
  const active = new Set(ids)
  const requests: string[] = []
  const server = createServer((request, response) => {
    const path = request.url ?? ''
    requests.push(`${request.method} ${path}`)
    const id = ids.find((id) => path === `/api/mcp-connections/${id}/revoke`)
    if (request.method !== 'POST' || !id || request.headers.cookie !== 'elara_session=owned-test') {
      response.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'connection not found' }))
    } else if (id === ids[0] && mode === 'transport-failure') {
      request.socket.destroy()
    } else if (id === ids[0] && mode === 'http-failure') {
      response.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'revoke unavailable' }))
    } else {
      active.delete(id)
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'revoked' }))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const session: NonNullable<OwnedObligationResources['session']> = {
    async request<T>(method: string, path: string) {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { method, headers: { Cookie: 'elara_session=owned-test' }, signal: AbortSignal.timeout(2000) })
      const text = await response.text()
      return { status: response.status, json: JSON.parse(text) as T, text, ms: 0 }
    },
  }
  try { await run({ directory, root, owned: { session, connections: [...ids] }, active, requests }) } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    rmSync(directory, { recursive: true, force: true })
  }
}
async function completed(): Promise<CompletedObligationInstance> {
  const source = { repositoryId: 'r', path: 'a.ts', tree: 'tree', sha256: digest('function f() {}\n') }
  const task = { id: 's', family: 'symbol' as const, question: 'explain f', inputTarget: { query: 'f' } }
  const expected = { id: 's', facts: { definitions: [{ name: 'f', kind: 'function', path: 'a.ts', startLine: 1, endLine: 1, source }], references: [], citations: [], noteTargets: [] } }
  const episode = await runObligationEpisode(task, { repositoryId: 'r', repositoryName: 'repo', vaultId: 'v', indexedTree: 'tree' }, { tools: [], instructions: '', prompts: [] }, 'compound', expected, [], { async callObserved() { return { text: JSON.stringify({ symbol: { name: 'f', kind: 'function', at: 'a.ts#L1', source }, callers: [], tests: [], cites: [], truncated: false }), ms: 0, ok: true } } })
  return { version: 2, instance: 1, instanceIdentity: '1'.repeat(64), appCommit: 'a'.repeat(40), manifestSha256: OBLIGATION_MANIFEST_SHA256, collectorFingerprint: obligationCollectorFingerprint('cleanup-test'), corpusCommit: '088c7f2fa84546a31ae0da0ba8def8658c23175c', episodes: [episode], prearmSha256: 'e'.repeat(64), order: ['compound', 'control'], finishedAt: '2026-12-03T12:00:00Z' }
}

test('successful authenticated POST revocation closes both owned connections and retains a completed receipt', async () => {
  await withOwned('success', async ({ directory, root, owned, active, requests }) => {
    const result = await completed()
    const retained = await finalizeObligationInstance({ instance: 1, outDir: directory, root, owned, prearmSha256: result.prearmSha256, episodes: result.episodes, result, failure: null })
    const cleanup = JSON.parse(readFileSync(join(directory, 'instance-1-cleanup.json'), 'utf8'))
    assert.equal(active.size, 0)
    assert.deepEqual(requests, ids.map((id) => `POST /api/mcp-connections/${id}/revoke`))
    assert.equal(existsSync(root), false)
    assert.equal(readFileSync(join(directory, 'unrelated-evidence'), 'utf8'), 'keep')
    assert.equal(cleanup.receipt.failed, false)
    assert.equal(cleanup.receipt.connectionsRevoked, true)
    assert.equal(retained.cleanupSha256, digest(canonicalJson(cleanup.receipt)))
    assert.equal(existsSync(join(directory, 'instance-1-failure.json')), false)
  })
})

for (const mode of ['http-failure', 'transport-failure'] as const) {
  test(`a first ${mode} still revokes the second reader and preserves primary plus partial evidence`, async () => {
    await withOwned(mode, async ({ directory, root, owned, active, requests }) => {
      const result = await completed()
      const primary = new Error('controlled snapshot drift after charged episode')
      await assert.rejects(() => finalizeObligationInstance({ instance: 1, outDir: directory, root, owned, prearmSha256: result.prearmSha256, episodes: result.episodes, result: undefined, failure: { error: primary } }), (error) => {
        assert.ok(error instanceof AggregateError)
        assert.equal(error.errors[0], primary)
        assert.equal(error.cause, primary)
        assert.ok(error.errors.some((entry) => /POST.*failed|HTTP 503/.test(String(entry))))
        return true
      })
      const failure = JSON.parse(readFileSync(join(directory, 'instance-1-failure.json'), 'utf8'))
      const cleanup = JSON.parse(readFileSync(join(directory, 'instance-1-cleanup.json'), 'utf8'))
      assert.equal(requests.length, 2)
      assert.equal(active.has(ids[0]!), true)
      assert.equal(active.has(ids[1]!), false)
      assert.deepEqual(cleanup.receipt.attempts.map((attempt: { revoked: boolean }) => attempt.revoked), [false, true])
      assert.equal(cleanup.receipt.connectionsRevoked, false)
      assert.equal(cleanup.receipt.failed, true)
      assert.equal(failure.primaryError, String(primary))
      assert.deepEqual(failure.episodes, result.episodes)
      assert.equal(failure.completedResultRetained, false)
      assert.equal(existsSync(root), false)
    })
  })
}

test('cleanup failure retains a completed result but the actual file-only aggregate refuses it', async () => {
  await withOwned('http-failure', async ({ directory, root, owned }) => {
    const result = await completed()
    await assert.rejects(() => finalizeObligationInstance({ instance: 1, outDir: directory, root, owned, prearmSha256: result.prearmSha256, episodes: result.episodes, result, failure: null }), AggregateError)
    const retained = JSON.parse(readFileSync(join(directory, 'instance-1.json'), 'utf8'))
    assert.deepEqual(retained.episodes, result.episodes)
    const failure = JSON.parse(readFileSync(join(directory, 'instance-1-failure.json'), 'utf8'))
    assert.equal(failure.primaryError, null)
    assert.equal(failure.completedResultRetained, true)
    const manifest = new URL('../fixtures/675-nonholdout-v3.json', import.meta.url).pathname
    await assert.rejects(() => aggregateObligationFiles(manifest, [join(directory, 'instance-1.json'), join(directory, 'instance-2.json'), join(directory, 'instance-3.json')], 'cleanup-test', join(directory, 'aggregate')), /retained primary\/cleanup\/persistence failure/)
    assert.equal(existsSync(join(directory, 'aggregate')), false)
  })
})

test('a primary failure survives successful cleanup as the same error and retained partial receipt', async () => {
  await withOwned('success', async ({ directory, root, owned }) => {
    const result = await completed()
    const primary = new Error('primary setup/episode failure')
    await assert.rejects(() => finalizeObligationInstance({ instance: 1, outDir: directory, root, owned, prearmSha256: result.prearmSha256, episodes: result.episodes, result: undefined, failure: { error: primary } }), (error) => error === primary)
    const failure = JSON.parse(readFileSync(join(directory, 'instance-1-failure.json'), 'utf8'))
    assert.equal(failure.primaryError, String(primary))
    assert.deepEqual(failure.cleanupErrors, [])
    assert.deepEqual(failure.episodes, result.episodes)
  })
})

test('a raced existing completed artifact is preserved while cleanup still runs and records the write failure', async () => {
  await withOwned('success', async ({ directory, root, owned, active }) => {
    const result = await completed()
    writeFileSync(join(directory, 'instance-1.json'), 'earlier evidence')
    await assert.rejects(() => finalizeObligationInstance({ instance: 1, outDir: directory, root, owned, prearmSha256: result.prearmSha256, episodes: result.episodes, result, failure: null }), AggregateError)
    assert.equal(active.size, 0)
    assert.equal(readFileSync(join(directory, 'instance-1.json'), 'utf8'), 'earlier evidence')
    const failure = JSON.parse(readFileSync(join(directory, 'instance-1-failure.json'), 'utf8'))
    assert.match(failure.persistenceErrors.join('\n'), /EEXIST/)
    assert.equal(failure.completedResultRetained, false)
  })
})
