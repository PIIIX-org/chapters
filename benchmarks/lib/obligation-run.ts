import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { LabContext } from '../../lab/lib/context.ts'
import { canonicalJson } from './obligation-accounting.ts'
import { evaluateEvidence } from './obligation-evidence.ts'
import { acceptObligationInstances, runObligationEpisode, type ObligationInstanceResult } from './obligation-episode.ts'
import { assertObligationAdmission, cleanupObligationConnections, OBLIGATION_MANIFEST_APPROVAL, OBLIGATION_MANIFEST_SHA256, obligationCollectorFingerprint, obligationSnapshot, prepareObligationFixture, readObligationManifest, verifyObligationSource, type ObligationApproval, type OwnedObligationResources } from './obligation-fixture.ts'
import { OBLIGATION_CAPS } from './obligation-policy.ts'
import type { ExpectedCase, PublicCase } from './obligation-types.ts'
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
interface RunOptions {
  ctx: LabContext
  manifestFile: string
  approvalFile: string | undefined
  harness: string
  checkout: (suite: Pick<Suite, 'suite' | 'repo'>) => Promise<string>
  outDir: string
}
/** One fresh app per job. OPS serializes the three normal hosted jobs; this runner never restarts or installs a runtime. */
export async function runObligationBenchmark(options: RunOptions) {
  const { ctx, manifestFile, approvalFile, harness, checkout } = options
  const manifest = readObligationManifest(manifestFile)
  if (!approvalFile) throw new Error('Merged app/collector and explicit hash-bound pre-arm approval required; no collection')
  const approvalText = readFileSync(approvalFile, 'utf8')
  const approval = JSON.parse(approvalText) as ObligationApproval
  const fingerprint = obligationCollectorFingerprint(harness)
  assertObligationAdmission(approval, fingerprint, process.env)
  const instance = Number(process.env.BENCH_OBLIGATIONS_INSTANCE)
  if (![1, 2, 3].includes(instance)) throw new Error('BENCH_OBLIGATIONS_INSTANCE must select one fresh serial hosted instance 1,2,3')
  await verifyObligationSource(ctx, approval)
  const outDir = join(options.outDir, `675-${approval.sourceCommit.slice(0, 12)}-${fingerprint.slice(0, 12)}`)
  const resultPath = join(outDir, `instance-${instance}.json`)
  const prearmPath = join(outDir, `instance-${instance}-prearm.json`)
  if (existsSync(resultPath) || existsSync(prearmPath)) throw new Error('Existing instance evidence must not be overwritten or silently replayed')
  mkdirSync(outDir, { recursive: true })
  const owned: OwnedObligationResources = { connections: [] }
  let root: string | undefined
  const episodes: Awaited<ReturnType<typeof runObligationEpisode>>[] = []
  let prearmSha256: string | null = null
  let failure: string | null = null
  let result!: ObligationInstanceResult & { version: number; prearmSha256: string; order: readonly string[]; finishedAt: string }
  let connectionsRevoked = false
  try {
    root = await checkout({ suite: ctx.uniq(`675-nonholdout-${instance}`), repo: manifest.corpus.repo })
    const fixture = await prepareObligationFixture(ctx, manifest, root, instance, owned)
    const order = instance === 2 ? ['control', 'compound'] as const : ['compound', 'control'] as const
    const publicCases: PublicCase[] = manifest.cases.map(({ id, family, question, inputTarget }) => ({ id, family, question, inputTarget }))
    const receipt = {
      version: 1, cohort: '675-author-exposed-NON-HOLDOUT', manifestSha256: OBLIGATION_MANIFEST_SHA256,
      manifestApproval: OBLIGATION_MANIFEST_APPROVAL, approval, approvalFileSha256: sha256(approvalText),
      instance, instanceIdentity: fixture.instanceIdentity, appCommit: approval.sourceCommit, collectorFingerprint: fingerprint, harness,
      corpusCommit: manifest.corpus.repo.commit, provenanceSourceHashes: manifest.corpus.provenanceSourceHashes,
      order, limits: OBLIGATION_CAPS, scope: fixture.scope, snapshot: fixture.snapshot,
      ownerId: fixture.ownerId, connectionIds: fixture.connectionIds, createReplies: fixture.createReplies,
      extraction: fixture.extraction, expected: fixture.expected, publicCases,
      schemas: fixture.prefixes, bootstrapRpc: fixture.bootstrap,
      settled: fixture.settled, frozenBeforeArmsUTC: new Date().toISOString(),
      boundary: 'Private setup receipt never supplied to policy; only public case/scope/schema and clipped charged observations are policy inputs. No provider/native/cache/hardware comparison.',
    }
    prearmSha256 = sha256(canonicalJson(receipt))
    writeNew(prearmPath, { sha256: prearmSha256, receipt })
    for (const arm of order) {
      if (canonicalJson(await obligationSnapshot(ctx, fixture.scope.repositoryId, fixture.scope.vaultId)) !== canonicalJson(fixture.snapshot)) throw new Error('Controlled immutable snapshot drifted before arm; no retry or gold reduction')
      for (const task of publicCases) {
        const expected = fixture.expected.find((row) => row.id === task.id)!
        const result = await runObligationEpisode(task, fixture.scope, fixture.prefixes[arm], arm, expected, lineGold(expected), fixture.clients[arm])
        episodes.push(result)
        writeNew(join(outDir, `instance-${instance}-${arm}-${task.id}.json`), result)
        ctx.log(`${task.id}/${arm} full=${result.obligations.complete} calls=${result.costs.calls} R=${result.costs.R} C=${result.costs.C}`)
      }
      if (canonicalJson(await obligationSnapshot(ctx, fixture.scope.repositoryId, fixture.scope.vaultId)) !== canonicalJson(fixture.snapshot)) throw new Error('Controlled immutable snapshot drifted during arm; retain all partial results')
    }
    result = {
      version: 1, instance, instanceIdentity: fixture.instanceIdentity, appCommit: approval.sourceCommit,
      manifestSha256: OBLIGATION_MANIFEST_SHA256, collectorFingerprint: fingerprint, corpusCommit: manifest.corpus.repo.commit,
      episodes, prearmSha256, order, finishedAt: new Date().toISOString(),
    }
  } catch (error) {
    failure = String(error)
    writeNew(join(outDir, `instance-${instance}-failure.json`), { instance, prearmSha256, error: failure, episodes, at: new Date().toISOString() })
    throw error
  } finally {
    try {
      await cleanupObligationConnections(owned)
      connectionsRevoked = true
    } finally {
      if (root) rmSync(root, { recursive: true, force: true })
      writeNew(join(outDir, `instance-${instance}-cleanup.json`), {
        instance, failed: failure !== null || !connectionsRevoked, ownedHostCheckoutRemoved: root !== undefined,
        ownedConnectionIds: owned.connections, connectionsRevoked,
        controlledDataRetained: owned.localDirectory ? `Only the owned public controlled fixture, for immutable proof inspection until the existing isolated lab teardown; localDirectory=${owned.localDirectory}` : null,
        servicesStartedByCollector: [], at: new Date().toISOString(),
      })
    }
  }
  writeNew(resultPath, result)
  return result
}

/** Aggregation is file-only and cannot bootstrap, acquire a corpus, inspect holdouts, or change a runtime. */
export function aggregateObligationFiles(manifestFile: string, files: readonly string[], harness: string, outDir: string) {
  const manifest = readObligationManifest(manifestFile)
  const fingerprint = obligationCollectorFingerprint(harness)
  if (files.length !== 3 || new Set(files).size !== 3) throw new Error('Exactly three distinct retained instance artifacts are required')
  const instances = files.map((file) => {
    const result = JSON.parse(readFileSync(file, 'utf8')) as ObligationInstanceResult & { prearmSha256: string }
    if (![1, 2, 3].includes(result.instance) || result.manifestSha256 !== OBLIGATION_MANIFEST_SHA256 || result.collectorFingerprint !== fingerprint || result.corpusCommit !== manifest.corpus.repo.commit) throw new Error('Instance does not bind the frozen manifest/current collector/public corpus')
    const envelope = JSON.parse(readFileSync(join(dirname(file), `instance-${result.instance}-prearm.json`), 'utf8')) as { sha256: string; receipt: { instanceIdentity: string; instance: number; appCommit: string; collectorFingerprint: string; expected: ExpectedCase[] } }
    if (sha256(canonicalJson(envelope.receipt)) !== envelope.sha256 || result.prearmSha256 !== envelope.sha256 || envelope.receipt.instance !== result.instance || envelope.receipt.instanceIdentity !== result.instanceIdentity || envelope.receipt.appCommit !== result.appCommit || envelope.receipt.collectorFingerprint !== fingerprint) throw new Error('Instance pre-arm receipt hash/identity/source mismatch')
    for (const episode of result.episodes) {
      const expected = envelope.receipt.expected.find((row) => row.id === episode.caseId)
      if (!expected) throw new Error('Episode is outside the frozen cases')
      const score = evaluateEvidence(expected, episode.facts, episode.obligations.error)
      if (episode.obligations.complete && !score.complete) throw new Error('Claimed complete episode does not contain the full source-qualified static obligations')
    }
    return result
  })
  const accepted = acceptObligationInstances(instances, manifest.cases.map((task) => task.id))
  mkdirSync(outDir, { recursive: true })
  writeNew(join(outDir, '675-obligations-aggregate.json'), { manifestSha256: OBLIGATION_MANIFEST_SHA256, collectorFingerprint: fingerprint, inputs: files, ...accepted })
  return accepted
}
