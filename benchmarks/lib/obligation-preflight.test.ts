import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { preflightObligationBenchmark } from './obligation-preflight.ts'
import { OBLIGATION_MANIFEST_SHA256, obligationCollectorFingerprint, type ObligationApproval } from './obligation-source.ts'

const lock = { importers: { server: { dependencies: { yaml: { version: '2.9.1' } } } } }
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
function inputs() {
  const directory = mkdtempSync(join(tmpdir(), 'obligation-preflight-'))
  const approval: ObligationApproval = { manifestSha256: OBLIGATION_MANIFEST_SHA256, collectorFingerprint: obligationCollectorFingerprint('preflight-test', '2.9.1'), sourceCommit: 'a'.repeat(40), appPR: 1168, appMerge: 'b'.repeat(40), collectorPR: 1200, collectorMerge: 'c'.repeat(40), approvalURL: 'https://github.com/PIIIX-org/chapters/issues/675#issuecomment-123' }
  const approvalText = `${JSON.stringify(approval, null, 4)}\n`
  const plan = { runId: '123', runAttempt: 1, jobNames: ['Obligations 675 (1)', 'Obligations 675 (2)', 'Obligations 675 (3)'] }
  const planText = JSON.stringify(plan)
  const options = { manifestFile: new URL('../fixtures/675-nonholdout-v3.json', import.meta.url).pathname, approvalFile: join(directory, 'owner.json') as string | undefined, planFile: join(directory, 'plan.json') as string | undefined, harness: 'preflight-test', outDir: join(directory, 'results') }
  writeFileSync(options.approvalFile!, approvalText)
  writeFileSync(options.planFile!, planText)
  const environment = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', GITHUB_REPOSITORY: 'PIIIX-org/chapters', GITHUB_SHA: approval.sourceCommit, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', RUNNER_NAME: 'actual hosted runner' }
  return { directory, approval, approvalText, planText, options, environment }
}
function mergedMetadata(t: TestContext, approval: ObligationApproval, corruption?: string) {
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const number = Number(String(input).split('/').at(-1))
    assert.ok(number === approval.appPR || number === approval.collectorPR)
    const merge = number === approval.appPR ? approval.appMerge : approval.collectorMerge
    return Response.json({ merged: corruption !== 'unmerged', merge_commit_sha: corruption === 'wrong-merge' ? 'e'.repeat(40) : merge, base: { repo: { full_name: corruption === 'wrong-base' ? 'other/repo' : 'PIIIX-org/chapters' } } })
  })
}

test('the same source preflight supports a file-only aggregate job with no instance or app and never mutates owner approval', async (t) => {
  const fixture = inputs()
  mergedMetadata(t, fixture.approval)
  const calls: string[][] = []
  try {
    const receipt = await preflightObligationBenchmark(fixture.options, async (args) => { calls.push(args); return args[0] === 'rev-parse' ? fixture.approval.sourceCommit : '' }, lock, fixture.environment)
    assert.equal(receipt.stage, 'source-preflight')
    assert.equal(receipt.approvalFileSha256, digest(fixture.approvalText))
    assert.equal(receipt.planFileSha256, digest(fixture.planText))
    assert.equal(readFileSync(fixture.options.approvalFile!, 'utf8'), fixture.approvalText)
    assert.equal('hostedSequence' in JSON.parse(fixture.approvalText), false)
    assert.deepEqual(calls, [['rev-parse', 'HEAD'], ['merge-base', '--is-ancestor', fixture.approval.appMerge, fixture.approval.sourceCommit], ['merge-base', '--is-ancestor', fixture.approval.collectorMerge, fixture.approval.sourceCommit]])
    const stored = JSON.parse(readFileSync(join(fixture.options.outDir, `675-${fixture.approval.sourceCommit.slice(0, 12)}-${receipt.collectorFingerprint.slice(0, 12)}`, 'source-preflight.json'), 'utf8'))
    assert.equal(stored.sourceCommit, fixture.approval.sourceCommit)
    assert.equal('instanceIdentity' in stored, false)
    assert.equal('accepted' in stored, false)
  } finally { rmSync(fixture.directory, { recursive: true, force: true }) }
})

for (const corruption of ['missing-approval', 'missing-plan', 'unbound-fingerprint', 'native-env', 'source-head', 'unmerged', 'wrong-merge', 'wrong-base', 'ancestry-failure', 'invalid-lock', 'wrong-run']) {
  test(`preflight rejects ${corruption} without any app, reader, dependency install or success receipt`, async (t) => {
    const fixture = inputs()
    mergedMetadata(t, fixture.approval, corruption)
    let actualLock: unknown = lock
    if (corruption === 'missing-approval') fixture.options.approvalFile = undefined
    if (corruption === 'missing-plan') fixture.options.planFile = undefined
    if (corruption === 'unbound-fingerprint') writeFileSync(fixture.options.approvalFile!, JSON.stringify({ ...fixture.approval, collectorFingerprint: '0'.repeat(64) }))
    if (corruption === 'native-env') fixture.environment.RUNNER_ENVIRONMENT = 'self-hosted'
    if (corruption === 'wrong-run') fixture.environment.GITHUB_RUN_ID = '124'
    if (corruption === 'invalid-lock') actualLock = { importers: { server: { dependencies: { yaml: { version: '^2.9.1' } } } } }
    try {
      await assert.rejects(() => preflightObligationBenchmark(fixture.options, async (args) => {
        if (corruption === 'ancestry-failure' && args[0] === 'merge-base') throw new Error('approved merge is not an ancestor')
        return args[0] === 'rev-parse' ? corruption === 'source-head' ? 'e'.repeat(40) : fixture.approval.sourceCommit : ''
      }, actualLock, fixture.environment), /approval|source|hosted|yaml|plan|ancestor|checkout|merged|frozen/i)
      assert.equal(existsSync(fixture.options.outDir), false)
    } finally { rmSync(fixture.directory, { recursive: true, force: true }) }
  })
}

test('only the provided job token authorizes GitHub metadata and HTTP401 fails closed without retry', async (t) => {
  const fixture = inputs()
  let requests = 0
  const environment = { ...fixture.environment, GITHUB_TOKEN: 'isolated-job-read-token' }
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    requests++
    assert.match(String(input), /^https:\/\/api\.github\.com\/repos\/PIIIX-org\/chapters\/pulls\/\d+$/)
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer isolated-job-read-token')
    return new Response('metadata authorization denied', { status: 401 })
  })
  try {
    await assert.rejects(() => preflightObligationBenchmark(fixture.options, async () => fixture.approval.sourceCommit, lock, environment), /HTTP401/)
    assert.equal(requests, 1)
    assert.equal(existsSync(fixture.options.outDir), false)
    assert.equal(readFileSync(fixture.options.approvalFile!, 'utf8'), fixture.approvalText)
  } finally { rmSync(fixture.directory, { recursive: true, force: true }) }
})
