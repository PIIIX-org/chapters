import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readObligationInputs, type ObligationInputOptions } from './obligation-inputs.ts'
import { lockedObligationYamlVersion, OBLIGATION_MANIFEST_SHA256, verifyObligationCheckout } from './obligation-source.ts'

const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
/** No app/renderer/installed dependencies, corpus acquisition, reader, or runtime bootstrap is imported. */
export async function preflightObligationBenchmark(options: ObligationInputOptions & { outDir: string }, git: (args: string[]) => Promise<string>, lock: unknown, environment: NodeJS.ProcessEnv = process.env) {
  const { approval, approvalText, plan, planText, fingerprint } = readObligationInputs(options, environment, lockedObligationYamlVersion(lock))
  await verifyObligationCheckout(approval, git, environment)
  const receipt = {
    version: 1, stage: 'source-preflight', sourceCommit: approval.sourceCommit,
    manifestSha256: OBLIGATION_MANIFEST_SHA256, collectorFingerprint: fingerprint,
    approvalFileSha256: digest(approvalText), approvalURL: approval.approvalURL,
    planFileSha256: digest(planText), plan, at: new Date().toISOString(),
    boundary: 'Source/owner approval gate before dependency installation and app setup; not actual-container admission, pre-arm or permission to collect.',
  }
  const directory = join(options.outDir, `675-${approval.sourceCommit.slice(0, 12)}-${fingerprint.slice(0, 12)}`)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'source-preflight.json'), `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx' })
  return receipt
}
