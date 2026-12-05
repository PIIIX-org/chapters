import { createHash } from 'node:crypto'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalJson } from './obligation-accounting.ts'
import type { ObligationEpisodeResult, ObligationInstanceResult } from './obligation-episode.ts'
import { cleanupObligationConnections, type OwnedObligationResources } from './obligation-note-fixture.ts'

const writeNew = (path: string, value: unknown) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' })
export interface CompletedObligationInstance extends ObligationInstanceResult {
  version: number
  prearmSha256: string
  order: readonly string[]
  finishedAt: string
}
interface FinalizationOptions {
  instance: number
  outDir: string
  owned: OwnedObligationResources
  root: string | undefined
  prearmSha256: string | null
  episodes: readonly ObligationEpisodeResult[]
  result: CompletedObligationInstance | undefined
  failure: { error: unknown } | null
}

/** Cleanup is exhaustive; evidence persistence and the primary error survive cleanup failures. */
export async function finalizeObligationInstance(options: FinalizationOptions) {
  const { instance, outDir, owned, root, prearmSha256, episodes, result, failure } = options
  const revocation = await cleanupObligationConnections(owned)
  const cleanupErrors: unknown[] = revocation.attempts.filter((attempt) => !attempt.revoked).map((attempt) => new Error(attempt.error!))
  let ownedHostCheckoutRemoved: boolean | null = null
  if (root) {
    try { rmSync(root, { recursive: true, force: true }); ownedHostCheckoutRemoved = !existsSync(root) } catch (error) {
      ownedHostCheckoutRemoved = false
      cleanupErrors.push(error)
    }
  }
  const receipt = {
    instance, failed: failure !== null || cleanupErrors.length !== 0,
    primaryError: failure ? String(failure.error) : null,
    ownedHostCheckout: root ?? null, ownedHostCheckoutRemoved,
    ownedConnectionIds: [...owned.connections], ...revocation,
    cleanupErrors: cleanupErrors.map(String),
    controlledDataRetained: owned.localDirectory ? `Only the owned public controlled fixture, for immutable proof inspection until the existing isolated lab teardown; localDirectory=${owned.localDirectory}` : null,
    servicesStartedByCollector: [], at: new Date().toISOString(),
  }
  const cleanupSha256 = createHash('sha256').update(canonicalJson(receipt), 'utf8').digest('hex')
  const persistenceErrors: unknown[] = []
  try { writeNew(join(outDir, `instance-${instance}-cleanup.json`), { sha256: cleanupSha256, receipt }) } catch (error) { persistenceErrors.push(error) }
  const retained = result ? { ...result, cleanupSha256 } : undefined
  let completedResultRetained = false
  if (retained) {
    try { writeNew(join(outDir, `instance-${instance}.json`), retained); completedResultRetained = true } catch (error) { persistenceErrors.push(error) }
  }
  if (failure || cleanupErrors.length || persistenceErrors.length) {
    try {
      writeNew(join(outDir, `instance-${instance}-failure.json`), {
        instance, prearmSha256, primaryError: failure ? String(failure.error) : null,
        cleanupSha256, cleanupErrors: cleanupErrors.map(String), persistenceErrors: persistenceErrors.map(String),
        completedResultRetained, episodes, at: new Date().toISOString(),
      })
    } catch (error) { persistenceErrors.push(error) }
    if (failure && cleanupErrors.length === 0 && persistenceErrors.length === 0) throw failure.error
    const errors = [...(failure ? [failure.error] : []), ...cleanupErrors, ...persistenceErrors]
    throw new AggregateError(errors, 'Controlled instance failed; retained primary, partial/completed evidence and every cleanup failure', { cause: failure?.error })
  }
  if (!retained) throw new Error('Controlled instance ended without a completed result or a retained primary failure')
  return retained
}
