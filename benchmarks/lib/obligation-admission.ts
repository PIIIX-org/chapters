import type { LabContext } from '../../lab/lib/context.ts'
import { obligationMetadataHeaders, type ObligationApproval } from './obligation-source.ts'

export interface HostedSequencePlan { runId: string; runAttempt: number; jobNames: [string, string, string] }
export interface HostedJob {
  id: number; name: string; run_id: number; run_attempt: number; head_sha: string; runner_name: string
  status: string; conclusion: string | null; started_at: string | null; completed_at: string | null
}
export interface HostedObligationAdmission {
  instance: number
  sourceCommit: string
  plan: HostedSequencePlan
  jobId: number
  jobs: HostedJob[]
  container: { id: string; startedAt: string }
}
const time = (value: string | null) => value === null ? NaN : Date.parse(value)

export function assertHostedSequencePlan(plan: HostedSequencePlan, environment: NodeJS.ProcessEnv) {
  if (!plan || !/^[1-9]\d*$/.test(plan.runId) || !Number.isSafeInteger(Number(plan.runId)) || !Number.isSafeInteger(plan.runAttempt) || plan.runAttempt < 1 || !Array.isArray(plan.jobNames) || plan.jobNames.length !== 3 || plan.jobNames.some((name) => typeof name !== 'string' || !name.trim()) || new Set(plan.jobNames).size !== 3) throw new Error('Explicit three-job serial hosted collection plan required')
  if (environment.GITHUB_RUN_ID !== plan.runId || environment.GITHUB_RUN_ATTEMPT !== String(plan.runAttempt) || !environment.RUNNER_NAME) throw new Error('Actual hosted run/attempt/runner differs from the runtime serial plan')
}
/** Public GitHub job metadata, not three arbitrary container strings, proves this serial cohort. */
export function validateHostedJobAdmission(approval: ObligationApproval, plan: HostedSequencePlan, instance: number, environment: NodeJS.ProcessEnv, jobs: readonly HostedJob[], container: HostedObligationAdmission['container']): HostedObligationAdmission {
  assertHostedSequencePlan(plan, environment)
  if (![1, 2, 3].includes(instance)) throw new Error('Actual hosted instance must be 1,2,3')
  const cohort = jobs.filter((job) => plan.jobNames.includes(job.name))
  let previousEnd = -Infinity
  let current: HostedJob | undefined
  for (let index = 0; index < instance; index++) {
    const matches = cohort.filter((job) => job.name === plan.jobNames[index])
    if (matches.length !== 1) throw new Error('Actual current/predecessor hosted job is missing or ambiguous')
    const job = matches[0]!
    const start = time(job.started_at)
    if (!Number.isSafeInteger(job.id) || job.id <= 0 || job.run_id !== Number(plan.runId) || job.run_attempt !== plan.runAttempt || job.head_sha !== approval.sourceCommit || !job.runner_name || !Number.isFinite(start) || start < previousEnd) throw new Error('Hosted collection jobs are not serial actual jobs on the approved immutable source')
    if (index < instance - 1) {
      const end = time(job.completed_at)
      if (job.status !== 'completed' || job.conclusion !== 'success' || !Number.isFinite(end) || end < start) throw new Error('Each earlier actual collection job must finish successfully before this job starts')
      previousEnd = end
    } else {
      if (job.status !== 'in_progress' || job.conclusion !== null || job.runner_name !== environment.RUNNER_NAME) throw new Error('Collection must run inside its actual active approved hosted job')
      current = job
    }
  }
  if (cohort.some((job) => plan.jobNames.indexOf(job.name) >= instance && job.status === 'in_progress')) throw new Error('A later collection job is already running; serial cohort admission refused')
  if (!/^[a-f0-9]{64}$/.test(container.id) || !Number.isFinite(Date.parse(container.startedAt)) || Date.parse(container.startedAt) < time(current!.started_at)) throw new Error('Actual app container was not freshly started in this hosted job')
  return { instance, sourceCommit: approval.sourceCommit, plan, jobId: current!.id, jobs: cohort, container }
}

async function actualContainer(ctx: LabContext) {
  const app = await ctx.docker.compose('ps', '-q', 'app')
  if (!app.stdout.trim()) throw new Error('Actual isolated app container identity unavailable before acquisition')
  const inspected = await ctx.docker.exec(['docker', 'inspect', '--format', '{"id":"{{.Id}}","startedAt":"{{.State.StartedAt}}","running":{{.State.Running}}}', app.stdout.trim()])
  if (inspected.code !== 0) throw new Error('Actual isolated app container inspection failed before acquisition')
  const container = JSON.parse(inspected.stdout) as { id: string; startedAt: string; running: boolean }
  if (!container.running || !/^[a-f0-9]{64}$/.test(container.id) || !Number.isFinite(Date.parse(container.startedAt))) throw new Error('Actual running app container identity/start unavailable')
  return { id: container.id, startedAt: container.startedAt }
}
async function actualSource(ctx: LabContext, sourceCommit: string) {
  const checkout = await ctx.docker.exec(['git', 'rev-parse', 'HEAD'])
  if (checkout.code !== 0 || checkout.stdout.trim() !== sourceCommit) throw new Error('Actual hosted source changed after admission')
  const response = await fetch(`${ctx.baseUrl}/health`, { signal: AbortSignal.timeout(5_000) })
  if (!response.ok || (await response.json() as { version?: string }).version !== sourceCommit) throw new Error('Actual isolated app source differs from the admitted source')
}

/** Called before checkout/signup/mint/bootstrap; no polling, installation or runtime restart. */
export async function admitObligationInstance(ctx: LabContext, approval: ObligationApproval, plan: HostedSequencePlan, instance: number, environment: NodeJS.ProcessEnv) {
  assertHostedSequencePlan(plan, environment)
  const response = await fetch(`https://api.github.com/repos/PIIIX-org/chapters/actions/runs/${plan.runId}/attempts/${plan.runAttempt}/jobs?per_page=100`, { headers: obligationMetadataHeaders(environment), signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new Error(`Actual hosted job metadata unavailable: HTTP${response.status}`)
  const payload = await response.json() as { total_count: number; jobs: HostedJob[] }
  if (!Array.isArray(payload.jobs) || payload.total_count > 100) throw new Error('Actual hosted job metadata is unavailable within the bounded admission page')
  const admission = validateHostedJobAdmission(approval, plan, instance, environment, payload.jobs, await actualContainer(ctx))
  await actualSource(ctx, approval.sourceCommit)
  return admission
}

/** The admitted app/source must remain identical before setup, pre-arm and either arm. */
export async function revalidateObligationIdentity(ctx: LabContext, admission: HostedObligationAdmission) {
  const container = await actualContainer(ctx)
  if (container.id !== admission.container.id || container.startedAt !== admission.container.startedAt) throw new Error('Actual admitted app container restarted or changed; no collection/retry')
  await actualSource(ctx, admission.sourceCommit)
}
