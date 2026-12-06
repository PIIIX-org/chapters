import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { canonicalJson } from './obligation-accounting.ts'
import type { ObligationManifest } from './obligation-fixture.ts'

export const OBLIGATION_MANIFEST_SHA256 = '353b44b5741d6de79398e0e69adf8c22a699cc4c1625da965563180f1ecb3836'
export const OBLIGATION_MANIFEST_APPROVAL = 'https://github.com/PIIIX-org/chapters/issues/675#issuecomment-7365018866'
export interface ObligationApproval {
  manifestSha256: string
  sourceCommit: string
  collectorFingerprint: string
  appPR: number
  appMerge: string
  collectorPR: number
  collectorMerge: string
  approvalURL: string
}
const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const NOTE_SETUP_SOURCES = [
  'server/src/notes/store.ts', 'server/src/notes/projector.ts',
  'server/src/search/embedding-queue.ts', 'server/src/notes/revision-compaction.ts', 'server/src/db/client.ts',
] as const
export function readObligationManifest(path: string): ObligationManifest {
  const bytes = readFileSync(path)
  if (digest(bytes) !== OBLIGATION_MANIFEST_SHA256) throw new Error('Manifest bytes differ from the independently frozen V3 manifest')
  return JSON.parse(bytes.toString('utf8')) as ObligationManifest
}
export function lockedObligationYamlVersion(lock: unknown): string {
  const version = (lock as { importers?: { server?: { dependencies?: { yaml?: { version?: unknown } } } } } | null)?.importers?.server?.dependencies?.yaml?.version
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error('Frozen server YAML version unavailable; no dependency installation or app setup')
  return version
}
function installedYamlVersion() {
  const require = createRequire(join(process.cwd(), 'server/package.json'))
  return (JSON.parse(readFileSync(require.resolve('yaml/package.json'), 'utf8')) as { version: string }).version
}
/** Cold preflight supplies the exact locked version; collection uses the actual installed version. */
export function obligationCollectorFingerprint(harness: string, yamlVersion = installedYamlVersion()) {
  return digest(canonicalJson({ harness, mcpTransportSourceSha256: digest(readFileSync('lab/lib/mcp.ts')), okfRenderSourceSha256: digest(readFileSync('server/src/notes/okf.ts')), noteSetupSources: Object.fromEntries(NOTE_SETUP_SOURCES.map((path) => [path, digest(readFileSync(path))])), yamlVersion }))
}
export function assertObligationAdmission(approval: ObligationApproval, fingerprint: string, environment: NodeJS.ProcessEnv) {
  if (environment.GITHUB_ACTIONS !== 'true' || environment.RUNNER_ENVIRONMENT !== 'github-hosted' || environment.GITHUB_REPOSITORY !== 'PIIIX-org/chapters') throw new Error('Collection requires the existing official isolated github-hosted lab; never native/production')
  if (approval.manifestSha256 !== OBLIGATION_MANIFEST_SHA256 || approval.collectorFingerprint !== fingerprint) throw new Error('Approval does not bind the exact frozen manifest and collector fingerprint')
  for (const value of [approval.sourceCommit, approval.appMerge, approval.collectorMerge]) if (!/^[a-f0-9]{40}$/.test(value)) throw new Error('Approval requires exact immutable source/merge commits')
  for (const value of [approval.appPR, approval.collectorPR]) if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Approval requires the actual app and collector pull requests')
  if (approval.appPR === approval.collectorPR || !/^https:\/\/github\.com\/PIIIX-org\/chapters\/(?:issues|pull)\/\d+#(?:issuecomment|pullrequestreview)-\d+$/.test(approval.approvalURL)) throw new Error('Separate merged app/collector PRs and an explicit approval permalink are required')
  if (environment.GITHUB_SHA !== approval.sourceCommit) throw new Error('Hosted event source differs from the approved source commit')
}
export function obligationMetadataHeaders(environment: NodeJS.ProcessEnv): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json' }
  if (environment.GITHUB_TOKEN) headers.Authorization = `Bearer ${environment.GITHUB_TOKEN}`
  return headers
}
export async function verifyObligationCheckout(approval: ObligationApproval, git: (args: string[]) => Promise<string>, environment: NodeJS.ProcessEnv = process.env) {
  if (await git(['rev-parse', 'HEAD']) !== approval.sourceCommit) throw new Error('Actual collector checkout differs from the approved source')
  for (const [number, merge] of [[approval.appPR, approval.appMerge], [approval.collectorPR, approval.collectorMerge]] as const) {
    const response = await fetch(`https://api.github.com/repos/PIIIX-org/chapters/pulls/${number}`, { headers: obligationMetadataHeaders(environment), signal: AbortSignal.timeout(15_000) })
    if (!response.ok) throw new Error(`Merged-source public metadata unavailable: PR${number} HTTP${response.status}`)
    const pr = await response.json() as { merged: boolean; merge_commit_sha: string | null; base: { repo: { full_name: string } } }
    if (!pr.merged || pr.merge_commit_sha !== merge || pr.base.repo.full_name !== 'PIIIX-org/chapters') throw new Error(`PR${number} is not the approved actual merged source`)
    await git(['merge-base', '--is-ancestor', merge, approval.sourceCommit])
  }
}
