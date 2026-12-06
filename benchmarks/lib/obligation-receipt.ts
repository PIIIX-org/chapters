import { createHash } from 'node:crypto'
import { parseRpcBody } from '../../lab/lib/mcp.ts'
import { canonicalJson } from './obligation-accounting.ts'
import { validateHostedJobAdmission, type HostedObligationAdmission } from './obligation-admission.ts'
import { bindExpectedCases, validateStaticSourceContents, type ObligationManifest, type prepareObligationFixture } from './obligation-fixture.ts'
import { assertObligationAdmission, OBLIGATION_MANIFEST_APPROVAL, OBLIGATION_MANIFEST_SHA256, type ObligationApproval } from './obligation-source.ts'
import { OBLIGATION_CAPS, type ObligationArm } from './obligation-policy.ts'
import { schemaFromBootstrap } from './obligation-transport.ts'
import type { FullNoteIdentity, PublicCase } from './obligation-types.ts'

type Fixture = Awaited<ReturnType<typeof prepareObligationFixture>>
export interface ObligationPrearmReceipt extends Pick<Fixture, 'scope' | 'snapshot' | 'createReplies' | 'expected' | 'connectionIds' | 'annotationSources'> {
  version: number
  manifestSha256: string
  manifestApproval: string
  approval: ObligationApproval
  planFileSha256: string
  planFileUtf8: string
  instance: number
  instanceIdentity: string
  appCommit: string
  collectorFingerprint: string
  harness: string
  corpusCommit: string
  provenanceSourceHashes: Record<string, string>
  admission: HostedObligationAdmission
  order: readonly ObligationArm[]
  limits: typeof OBLIGATION_CAPS
  publicCases: PublicCase[]
  schemas: Fixture['prefixes']
  bootstrapRpc: Fixture['bootstrap']
}
const uuid = (value: string) => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
export const publicObligationCases = (manifest: ObligationManifest): PublicCase[] => manifest.cases.map(({ id, family, question, inputTarget }) => ({ id, family, question, inputTarget }))

/** No submitted expected/facts field is an oracle: derive it from immutable bytes and actual generated IDs. */
export function reconstructObligationContext(manifest: ObligationManifest, receipt: ObligationPrearmReceipt) {
  const publicCases = publicObligationCases(manifest)
  if (canonicalJson(receipt.publicCases) !== canonicalJson(publicCases) || canonicalJson(receipt.limits) !== canonicalJson(OBLIGATION_CAPS) || canonicalJson(receipt.provenanceSourceHashes) !== canonicalJson(manifest.corpus.provenanceSourceHashes)) throw new Error('Pre-arm public cases, limits or frozen provenance differ')
  const sources = validateStaticSourceContents(manifest, receipt.annotationSources)
  const { scope, snapshot } = receipt
  if (!uuid(scope.repositoryId) || !uuid(scope.vaultId) || scope.repositoryName !== manifest.corpus.repo.name || snapshot.repositoryId !== scope.repositoryId || snapshot.vaultId !== scope.vaultId || !snapshot.repository.tree || typeof snapshot.repository.status !== 'string' || ['syncing', 'error'].includes(snapshot.repository.status) || snapshot.repository.lastSyncError !== null || scope.indexedTree !== (snapshot.repository.commit ?? snapshot.repository.tree)) throw new Error('Pre-arm controlled scope/indexed snapshot differs')
  if (snapshot.notes.length !== manifest.corpus.notes.length || receipt.createReplies.length !== manifest.corpus.notes.length || new Set(snapshot.notes.map((row) => row.id)).size !== manifest.corpus.notes.length) throw new Error('Pre-arm seed identities are missing or duplicated')
  const notes = new Map<string, FullNoteIdentity>()
  for (const seed of manifest.corpus.notes) {
    const rows = snapshot.notes.filter((row) => row.path === seed.path)
    const created = receipt.createReplies.filter((row) => row.key === seed.key)
    if (rows.length !== 1 || created.length !== 1 || !uuid(rows[0]!.id) || rows[0]!.id !== created[0]!.id || created[0]!.path !== seed.path || String(created[0]!.rev) !== seed.seq || rows[0]!.seq !== seed.seq || rows[0]!.canonicalSha256 !== seed.canonicalSha256) throw new Error(`Pre-arm frozen seed binding differs: ${seed.key}`)
    notes.set(seed.key, { vaultId: scope.vaultId, path: seed.path, id: rows[0]!.id, seq: seed.seq, sha256: seed.canonicalSha256, format: seed.format })
  }
  const expected = bindExpectedCases(manifest, scope, sources, notes)
  if (canonicalJson(receipt.expected) !== canonicalJson(expected)) throw new Error('Submitted private expectations differ from the frozen manifest/source/seed bindings')
  if (receipt.connectionIds.length !== 2 || !receipt.connectionIds.every(uuid) || new Set(receipt.connectionIds).size !== 2) throw new Error('Two actual distinct reader connections required')
  for (const records of [receipt.bootstrapRpc.compound, receipt.bootstrapRpc.control]) {
    for (const record of records) if (canonicalJson(record.response.body ?? null) !== canonicalJson(parseRpcBody(record.response.text) ?? null)) throw new Error('Submitted bootstrap body differs from its actual wire text')
  }
  const schemas = { compound: schemaFromBootstrap(receipt.bootstrapRpc.compound), control: schemaFromBootstrap(receipt.bootstrapRpc.control) }
  if (canonicalJson(schemas) !== canonicalJson(receipt.schemas) || canonicalJson(schemas.compound) !== canonicalJson(schemas.control)) throw new Error('Submitted S differs from actual matched initialize/tools-list bytes')
  return { scope, publicCases, expected, schemas }
}

export function validateObligationPrearm(receipt: ObligationPrearmReceipt, fingerprint: string, harness: string) {
  const { admission, approval } = receipt
  if (receipt.version !== 2 || receipt.manifestSha256 !== OBLIGATION_MANIFEST_SHA256 || receipt.manifestApproval !== OBLIGATION_MANIFEST_APPROVAL || receipt.collectorFingerprint !== fingerprint || receipt.harness !== harness || receipt.appCommit !== approval.sourceCommit || admission.instance !== receipt.instance || admission.container.id !== receipt.instanceIdentity || admission.sourceCommit !== receipt.appCommit || canonicalJson(admission.plan) !== canonicalJson(JSON.parse(receipt.planFileUtf8)) || createHash('sha256').update(receipt.planFileUtf8, 'utf8').digest('hex') !== receipt.planFileSha256) throw new Error('Pre-arm exact source/admission/fingerprint mismatch')
  const current = admission.jobs.find((job) => job.id === admission.jobId)
  if (!current) throw new Error('Pre-arm actual hosted job identity missing')
  const recordedEnvironment = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', GITHUB_REPOSITORY: 'PIIIX-org/chapters', GITHUB_SHA: receipt.appCommit, GITHUB_RUN_ID: admission.plan.runId, GITHUB_RUN_ATTEMPT: String(admission.plan.runAttempt), RUNNER_NAME: current.runner_name }
  assertObligationAdmission(approval, fingerprint, recordedEnvironment)
  if (canonicalJson(validateHostedJobAdmission(approval, admission.plan, receipt.instance, recordedEnvironment, admission.jobs, admission.container)) !== canonicalJson(admission)) throw new Error('Recorded actual hosted admission differs from the runtime serial job proof')
  const order = receipt.instance === 2 ? ['control', 'compound'] : ['compound', 'control']
  if (canonicalJson(receipt.order) !== canonicalJson(order)) throw new Error('Pre-arm frozen arm order differs')
}

/** Each successor independently observed the same immutable predecessor job and its successful end. */
export function validateObligationCohort(receipts: readonly ObligationPrearmReceipt[]) {
  const ordered = [...receipts].sort((left, right) => left.instance - right.instance)
  if (ordered.length !== 3 || new Set(ordered.map((row) => row.admission.jobId)).size !== 3 || new Set(ordered.map((row) => row.instanceIdentity)).size !== 3 || new Set(ordered.map((row) => canonicalJson(row.admission.plan))).size !== 1) throw new Error('Three distinct fresh jobs/containers on one approved serial plan required')
  for (let index = 1; index < ordered.length; index++) {
    for (let earlier = 0; earlier < index; earlier++) {
      const predecessor = ordered[earlier]!.admission
      const actual = predecessor.jobs.find((job) => job.id === predecessor.jobId)!
      const next = ordered[index]!.admission
      const observed = next.jobs.find((job) => job.id === predecessor.jobId)
      if (!observed || observed.name !== actual.name || observed.head_sha !== actual.head_sha || observed.started_at !== actual.started_at || observed.runner_name !== actual.runner_name || observed.status !== 'completed' || observed.conclusion !== 'success') throw new Error('Successor did not observe the actual earlier hosted collection job completing successfully')
    }
  }
}
