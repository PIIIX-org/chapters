import { readFileSync } from 'node:fs'
import { assertHostedSequencePlan, type HostedSequencePlan } from './obligation-admission.ts'
import { assertObligationAdmission, obligationCollectorFingerprint, readObligationManifest, type ObligationApproval } from './obligation-source.ts'

export interface ObligationInputOptions {
  manifestFile: string
  approvalFile: string | undefined
  planFile: string | undefined
  harness: string
}
export function readObligationInputs(options: ObligationInputOptions, environment: NodeJS.ProcessEnv, yamlVersion?: string) {
  const manifest = readObligationManifest(options.manifestFile)
  if (!options.approvalFile) throw new Error('Merged app/collector and explicit hash-bound pre-arm approval required; no collection')
  if (!options.planFile) throw new Error('Actual serial hosted plan required separately from unchanged owner approval; no collection')
  const approvalText = readFileSync(options.approvalFile, 'utf8')
  const approval = JSON.parse(approvalText) as ObligationApproval
  const planText = readFileSync(options.planFile, 'utf8')
  const plan = JSON.parse(planText) as HostedSequencePlan
  const fingerprint = obligationCollectorFingerprint(options.harness, yamlVersion)
  assertObligationAdmission(approval, fingerprint, environment)
  assertHostedSequencePlan(plan, environment)
  return { manifest, approvalText, approval, planText, plan, fingerprint }
}
export function readObligationInstance(environment: NodeJS.ProcessEnv) {
  const instance = Number(environment.BENCH_OBLIGATIONS_INSTANCE)
  if (![1, 2, 3].includes(instance)) throw new Error('BENCH_OBLIGATIONS_INSTANCE must select one fresh serial hosted instance 1,2,3')
  return instance
}
