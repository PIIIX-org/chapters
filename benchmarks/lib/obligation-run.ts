import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { LabContext } from '../../lab/lib/context.ts'
import { canonicalJson } from './obligation-accounting.ts'
import { admitObligationInstance, revalidateObligationIdentity } from './obligation-admission.ts'
import { compareObligationInstances, replayObligationEpisode, runObligationEpisode, type ObligationInstanceResult } from './obligation-episode.ts'
import { obligationSnapshot, prepareObligationFixture, verifyObligationSource } from './obligation-fixture.ts'
import type { OwnedObligationResources } from './obligation-note-fixture.ts'
import { readObligationInputs, readObligationInstance, type ObligationInputOptions } from './obligation-inputs.ts'
import { OBLIGATION_MANIFEST_APPROVAL, OBLIGATION_MANIFEST_SHA256, obligationCollectorFingerprint, readObligationManifest } from './obligation-source.ts'
import { finalizeObligationInstance, type CompletedObligationInstance } from './obligation-lifecycle.ts'
import { publicObligationCases, reconstructObligationContext, validateObligationCohort, validateObligationPrearm, type ObligationPrearmReceipt } from './obligation-receipt.ts'
import { OBLIGATION_CAPS } from './obligation-policy.ts'
import type { ExpectedCase } from './obligation-types.ts'
import type { Suite } from './questions.ts'

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const writeNew = (path: string, value: unknown) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' })
function lineGold(expected: ExpectedCase) {
  return [
    ...expected.facts.definitions.map((d) => ({ path: d.path, start: d.startLine, end: d.endLine })),
    ...expected.facts.references.map((r) => ({ path: r.path, start: r.line, end: r.line })),
    ...expected.facts.citations.map((c) => ({ path: c.sourcePath, start: c.canonicalLine, end: c.canonicalLine })),
    ...expected.facts.noteTargets.map((n) => ({ path: n.path, start: n.startLine, end: n.endLine })),
  ]
}
interface RunOptions extends ObligationInputOptions {
  ctx: LabContext
  checkout: (suite: Pick<Suite, 'suite' | 'repo'>) => Promise<string>
  outDir: string
}
/** One fresh app per job. OPS serializes the three normal hosted jobs; this runner never restarts or installs a runtime. */
export async function runObligationBenchmark(options: RunOptions) {
  const { ctx, harness, checkout } = options
  const { manifest, approvalText, approval, planText, plan, fingerprint } = readObligationInputs(options, process.env)
  const instance = readObligationInstance(process.env)
  await verifyObligationSource(ctx, approval)
  const admission = await admitObligationInstance(ctx, approval, plan, instance, process.env)
  const outDir = join(options.outDir, `675-${approval.sourceCommit.slice(0, 12)}-${fingerprint.slice(0, 12)}`)
  const resultPath = join(outDir, `instance-${instance}.json`)
  const prearmPath = join(outDir, `instance-${instance}-prearm.json`)
  if ([resultPath, prearmPath, join(outDir, `instance-${instance}-failure.json`), join(outDir, `instance-${instance}-cleanup.json`)].some(existsSync)) throw new Error('Existing instance evidence must not be overwritten or silently replayed')
  mkdirSync(outDir, { recursive: true })
  const owned: OwnedObligationResources = { connections: [] }
  let root: string | undefined
  const episodes: Awaited<ReturnType<typeof runObligationEpisode>>[] = []
  let prearmSha256: string | null = null
  let failure: { error: unknown } | null = null
  let result: CompletedObligationInstance | undefined
  try {
    root = await checkout({ suite: ctx.uniq(`675-nonholdout-${instance}`), repo: manifest.corpus.repo })
    const fixture = await prepareObligationFixture(ctx, manifest, root, instance, owned, admission)
    const order = instance === 2 ? ['control', 'compound'] as const : ['compound', 'control'] as const
    const publicCases = publicObligationCases(manifest)
    const receipt = {
      version: 2, cohort: '675-author-exposed-NON-HOLDOUT', manifestSha256: OBLIGATION_MANIFEST_SHA256,
      manifestApproval: OBLIGATION_MANIFEST_APPROVAL, approval, approvalFileSha256: sha256(approvalText),
      planFileSha256: sha256(planText), planFileUtf8: planText,
      instance, instanceIdentity: fixture.instanceIdentity, appCommit: approval.sourceCommit, collectorFingerprint: fingerprint, harness,
      corpusCommit: manifest.corpus.repo.commit, provenanceSourceHashes: manifest.corpus.provenanceSourceHashes,
      admission, annotationSources: fixture.annotationSources,
      order, limits: OBLIGATION_CAPS, scope: fixture.scope, snapshot: fixture.snapshot,
      ownerId: fixture.ownerId, connectionIds: fixture.connectionIds, createReplies: fixture.createReplies,
      extraction: fixture.extraction, expected: fixture.expected, publicCases,
      schemas: fixture.prefixes, bootstrapRpc: fixture.bootstrap,
      settled: fixture.settled, frozenBeforeArmsUTC: new Date().toISOString(),
      boundary: 'Private setup receipt never supplied to policy; only public case/scope/schema and clipped charged observations are policy inputs. No provider/native/cache/hardware comparison.',
    }
    await revalidateObligationIdentity(ctx, admission)
    prearmSha256 = sha256(canonicalJson(receipt))
    writeNew(prearmPath, { sha256: prearmSha256, receipt })
    for (const arm of order) {
      await revalidateObligationIdentity(ctx, admission)
      if (canonicalJson(await obligationSnapshot(ctx, fixture.scope.repositoryId, fixture.scope.vaultId)) !== canonicalJson(fixture.snapshot)) throw new Error('Controlled immutable snapshot drifted before arm; no retry or gold reduction')
      for (const task of publicCases) {
        const expected = fixture.expected.find((row) => row.id === task.id)!
        const result = await runObligationEpisode(task, fixture.scope, fixture.prefixes[arm], arm, expected, lineGold(expected), fixture.clients[arm])
        episodes.push(result)
        writeNew(join(outDir, `instance-${instance}-${arm}-${task.id}.json`), result)
        ctx.log(`${task.id}/${arm} full=${result.obligations.complete} calls=${result.costs.calls} R=${result.costs.R} C=${result.costs.C}`)
      }
      if (canonicalJson(await obligationSnapshot(ctx, fixture.scope.repositoryId, fixture.scope.vaultId)) !== canonicalJson(fixture.snapshot)) throw new Error('Controlled immutable snapshot drifted during arm; retain all partial results')
      await revalidateObligationIdentity(ctx, admission)
    }
    result = {
      version: 2, instance, instanceIdentity: fixture.instanceIdentity, appCommit: approval.sourceCommit,
      manifestSha256: OBLIGATION_MANIFEST_SHA256, collectorFingerprint: fingerprint, corpusCommit: manifest.corpus.repo.commit,
      episodes, prearmSha256, order, finishedAt: new Date().toISOString(),
    }
  } catch (error) {
    failure = { error }
  }
  return finalizeObligationInstance({ instance, outDir, owned, root, prearmSha256, episodes, result, failure })
}

/** Aggregation is file-only and cannot bootstrap, acquire a corpus, inspect holdouts, or change a runtime. */
export async function aggregateObligationFiles(manifestFile: string, files: readonly string[], harness: string, outDir: string) {
  const manifest = readObligationManifest(manifestFile)
  const fingerprint = obligationCollectorFingerprint(harness)
  if (files.length !== 3 || new Set(files).size !== 3) throw new Error('Exactly three distinct retained instance artifacts are required')
  const instances: ObligationInstanceResult[] = []
  const receipts: ObligationPrearmReceipt[] = []
  for (const file of files) {
    const result = JSON.parse(readFileSync(file, 'utf8')) as CompletedObligationInstance & { cleanupSha256: string }
    if (result.version !== 2 || ![1, 2, 3].includes(result.instance) || result.manifestSha256 !== OBLIGATION_MANIFEST_SHA256 || result.collectorFingerprint !== fingerprint || result.corpusCommit !== manifest.corpus.repo.commit) throw new Error('Instance does not bind the frozen manifest/current collector/public corpus')
    if (existsSync(join(dirname(file), `instance-${result.instance}-failure.json`))) throw new Error('An instance with a retained primary/cleanup/persistence failure cannot be accepted')
    const envelope = JSON.parse(readFileSync(join(dirname(file), `instance-${result.instance}-prearm.json`), 'utf8')) as { sha256: string; receipt: ObligationPrearmReceipt }
    const receipt = envelope.receipt
    if (sha256(canonicalJson(receipt)) !== envelope.sha256 || result.prearmSha256 !== envelope.sha256 || receipt.instance !== result.instance || receipt.instanceIdentity !== result.instanceIdentity || receipt.appCommit !== result.appCommit || receipt.collectorFingerprint !== fingerprint || receipt.corpusCommit !== result.corpusCommit || canonicalJson(result.order) !== canonicalJson(receipt.order)) throw new Error('Instance pre-arm receipt hash/identity/source/order mismatch')
    validateObligationPrearm(receipt, fingerprint, harness)
    const context = reconstructObligationContext(manifest, receipt)
    const cleanup = JSON.parse(readFileSync(join(dirname(file), `instance-${result.instance}-cleanup.json`), 'utf8')) as {
      sha256: string
      receipt: { instance: number; failed: boolean; primaryError: string | null; ownedConnectionIds: string[]; connectionsRevoked: boolean; ownedHostCheckoutRemoved: boolean; cleanupErrors: string[]; attempts: Array<{ id: string; method: string; path: string; revoked: boolean; status: number | null; error: string | null }> }
    }
    if (sha256(canonicalJson(cleanup.receipt)) !== cleanup.sha256 || result.cleanupSha256 !== cleanup.sha256 || cleanup.receipt.instance !== result.instance || cleanup.receipt.failed || cleanup.receipt.primaryError !== null || !cleanup.receipt.connectionsRevoked || cleanup.receipt.ownedHostCheckoutRemoved !== true || cleanup.receipt.cleanupErrors.length !== 0 || canonicalJson(cleanup.receipt.ownedConnectionIds) !== canonicalJson(receipt.connectionIds) || cleanup.receipt.attempts.length !== 2 || cleanup.receipt.attempts.some((attempt, index) => attempt.id !== receipt.connectionIds[index] || attempt.method !== 'POST' || attempt.path !== `/api/mcp-connections/${encodeURIComponent(attempt.id)}/revoke` || !attempt.revoked || attempt.status !== 200 || attempt.error !== null)) throw new Error('Successful exhaustive owned-resource cleanup proof required')
    const expectedOrder = receipt.order.flatMap((arm) => context.publicCases.map((task) => [task.id, arm]))
    if (canonicalJson(result.episodes.map((episode) => [episode.caseId, episode.arm])) !== canonicalJson(expectedOrder)) throw new Error('Retained cases/arm execution order differs from the frozen procedure')
    const episodes = []
    for (const episode of result.episodes) {
      const task = context.publicCases.find((row) => row.id === episode.caseId)!
      const expected = context.expected.find((row) => row.id === episode.caseId)!
      episodes.push(await replayObligationEpisode(task, context.scope, context.schemas[episode.arm], expected, lineGold(expected), episode))
    }
    instances.push({ ...result, episodes })
    receipts.push(receipt)
  }
  validateObligationCohort(receipts)
  const accepted = compareObligationInstances(instances, manifest.cases.map((task) => task.id))
  mkdirSync(outDir, { recursive: true })
  writeNew(join(outDir, '675-obligations-aggregate.json'), { manifestSha256: OBLIGATION_MANIFEST_SHA256, collectorFingerprint: fingerprint, inputs: files, ...accepted })
  return accepted
}
