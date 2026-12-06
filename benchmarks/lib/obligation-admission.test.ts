import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { LabContext } from '../../lab/lib/context.ts'
import { revalidateObligationIdentity, validateHostedJobAdmission, type HostedJob, type HostedSequencePlan } from './obligation-admission.ts'
import { prepareObligationFixture, type ObligationManifest } from './obligation-fixture.ts'
import { OBLIGATION_MANIFEST_SHA256, type ObligationApproval } from './obligation-source.ts'

const approval: ObligationApproval = { manifestSha256: OBLIGATION_MANIFEST_SHA256, collectorFingerprint: 'f'.repeat(64), sourceCommit: 'a'.repeat(40), appPR: 1168, appMerge: 'b'.repeat(40), collectorPR: 1200, collectorMerge: 'c'.repeat(40), approvalURL: 'https://github.com/PIIIX-org/chapters/issues/675#issuecomment-123' }
const plan: HostedSequencePlan = { runId: '123', runAttempt: 1, jobNames: ['collect 1', 'collect 2', 'collect 3'] }
const environment = (instance: number) => ({ GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', RUNNER_NAME: `hosted-${instance}` })
function jobs(instance: number): HostedJob[] {
  return [1, 2, 3].map((n) => ({ id: n, name: `collect ${n}`, run_id: 123, run_attempt: 1, head_sha: approval.sourceCommit, runner_name: `hosted-${n}`, status: n < instance ? 'completed' : n === instance ? 'in_progress' : 'queued', conclusion: n < instance ? 'success' : null, started_at: n <= instance ? `2026-12-03T12:0${n}:00Z` : null, completed_at: n < instance ? `2026-12-03T12:0${n}:30Z` : null }))
}
const container = (instance: number) => ({ id: String(instance).repeat(64), startedAt: `2026-12-03T12:0${instance}:01Z` })

test('actual approved current job is selected among unrelated hosted jobs and has successful serial predecessors', () => {
  const unrelated = { ...jobs(2)[1]!, id: 900, name: 'unrelated CI', head_sha: 'd'.repeat(40) }
  const admitted = validateHostedJobAdmission(approval, plan, 2, environment(2), [unrelated, ...jobs(2)], container(2))
  assert.equal(admitted.jobId, 2)
  assert.equal(admitted.jobs.some((job) => job.id === unrelated.id), false)
  assert.equal(admitted.jobs.find((job) => job.id === 1)!.conclusion, 'success')
})

for (const failure of ['missing-plan', 'wrong-run', 'wrong-source', 'missing-current', 'ambiguous-current', 'inactive-current', 'wrong-runner', 'old-container', 'failed-predecessor', 'overlap', 'parallel-successor']) {
  test(`hosted admission rejects ${failure} before any controlled acquisition`, () => {
    const changedApproval = structuredClone(approval)
    const changedPlan = structuredClone(plan)
    const changedEnvironment = environment(2)
    const changedJobs = jobs(2)
    const changedContainer = container(2)
    if (failure === 'missing-plan') Reflect.deleteProperty(changedPlan, 'jobNames')
    if (failure === 'wrong-run') changedEnvironment.GITHUB_RUN_ID = '124'
    if (failure === 'wrong-source') changedJobs[1]!.head_sha = 'd'.repeat(40)
    if (failure === 'missing-current') changedJobs.splice(1, 1)
    if (failure === 'ambiguous-current') changedJobs.push({ ...changedJobs[1]!, id: 20 })
    if (failure === 'inactive-current') changedJobs[1]!.status = 'queued'
    if (failure === 'wrong-runner') changedJobs[1]!.runner_name = 'different hosted runner'
    if (failure === 'old-container') changedContainer.startedAt = '2026-12-03T12:01:59Z'
    if (failure === 'failed-predecessor') changedJobs[0]!.conclusion = 'failure'
    if (failure === 'overlap') changedJobs[0]!.completed_at = '2026-12-03T12:02:30Z'
    if (failure === 'parallel-successor') changedJobs[2]!.status = 'in_progress'
    assert.throws(() => validateHostedJobAdmission(changedApproval, changedPlan, 2, changedEnvironment, changedJobs, changedContainer), /hosted|serial|container|job|plan/i)
  })
}

test('a changed actual container fails before signup, corpus copying or reader minting', async () => {
  const admission = validateHostedJobAdmission(approval, plan, 1, environment(1), jobs(1), container(1))
  let acquisitions = 0
  const ctx = {
    docker: { async compose() { return { stdout: 'actual' } }, async exec() { return { code: 0, stdout: JSON.stringify({ ...container(1), id: 'e'.repeat(64), running: true }) } } },
    async signupUser() { acquisitions++; throw new Error('must not acquire') },
  } as unknown as LabContext
  const manifest = { corpus: { repo: { name: 'public', url: 'https://example.test', commit: 'a'.repeat(40) }, notes: [], provenanceSourceHashes: {} }, cases: [] } as ObligationManifest
  const owned = { connections: [] }
  await assert.rejects(() => prepareObligationFixture(ctx, manifest, '/not-read-before-admission', 1, owned, admission), /restarted or changed/)
  assert.equal(acquisitions, 0)
  assert.deepEqual(owned, { connections: [] })
})

test('a restart with the same container ID or changed actual source fails revalidation', async () => {
  const admission = validateHostedJobAdmission(approval, plan, 1, environment(1), jobs(1), container(1))
  for (const changed of ['start', 'source']) {
    const ctx = { docker: {
      async compose() { return { stdout: 'actual' } },
      async exec(args: string[]) { return args[0] === 'docker' ? { code: 0, stdout: JSON.stringify({ ...container(1), ...(changed === 'start' ? { startedAt: '2026-12-03T12:01:02Z' } : {}), running: true }) } : { code: 0, stdout: 'd'.repeat(40) } },
    } } as unknown as LabContext
    await assert.rejects(() => revalidateObligationIdentity(ctx, admission), changed === 'start' ? /restarted or changed/ : /source changed/)
  }
})
