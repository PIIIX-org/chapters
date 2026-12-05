import { createHash } from 'node:crypto'
import { parseRpcBody } from '../../lab/lib/mcp.ts'
import type { LineRange } from './metrics.ts'
import { Episode } from './policies.ts'
import { canonicalJson, ObligationCost } from './obligation-accounting.ts'
import { completeEvidence, createEvidenceState, evaluateEvidence, observeEvidence } from './obligation-evidence.ts'
import { nextObligationAction, OBLIGATION_CAPS, observableEvidenceClosed, type ObligationArm } from './obligation-policy.ts'
import { observedToolReply, type ObligationRpcRecord } from './obligation-transport.ts'
import type { ExpectedCase, PublicCase, QuestionContext, QuestionScope, SchemaPrefix, ToolRequest } from './obligation-types.ts'

export interface ObligationEpisodeTools {
  callObserved(request: ToolRequest): Promise<{ text: string; ms: number; ok: boolean; unsupported?: boolean; rpc?: unknown }>
}
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

/** Gold is confined to this evaluator boundary; nextObligationAction receives only its complete boolean. */
export async function runObligationEpisode(
  task: PublicCase, scope: QuestionScope, prefix: SchemaPrefix, arm: ObligationArm,
  expected: ExpectedCase, lineGold: readonly LineRange[], tools: ObligationEpisodeTools,
) {
  const question: QuestionContext = { caseId: task.id, family: task.family, question: task.question, scope }
  const episode = new Episode(lineGold, OBLIGATION_CAPS)
  const cost = new ObligationCost(question, prefix)
  const state = createEvidenceState(task, scope)
  const trace: Array<{ request: ToolRequest; visible: string; clipped: boolean; ok: boolean; unsupported: boolean; rpc: unknown; cost: ReturnType<ObligationCost['record']>; closure: unknown }> = []
  for (;;) {
    const facts = completeEvidence(state)
    const score = evaluateEvidence(expected, facts, state.fatal, state)
    const decision = nextObligationAction(state, arm, { calls: episode.trace.length, tokens: episode.tokens }, score.complete)
    if (decision.kind === 'stop') {
      const complete = decision.disposition === 'complete' && score.complete && observableEvidenceClosed(state)
      const totals = cost.totals()
      if (totals.R !== episode.tokens || totals.calls !== episode.trace.length) throw new Error('Official episode and supplementary accounting diverged')
      return {
        caseId: task.id, family: task.family, arm, disposition: decision.disposition, reason: decision.reason,
        obligations: {
          complete, responsesToCompleteOfficial: complete ? totals.R : null,
          combinedToComplete: complete ? totals.C : null, callsToComplete: complete ? totals.calls : null,
          missed: score.missing, uncited: score.uncited, incorrectExtras: score.incorrectExtras,
          abstained: decision.disposition === 'incomplete', error: score.error,
        },
        costs: totals,
        prefixes: { question: cost.questionPrefix, questionSha256: sha256(cost.questionPrefix), schema: cost.schemaPrefix, schemaSha256: sha256(cost.schemaPrefix) },
        legacy: { tokensToGold: episode.tokensToGold, callsToGold: episode.callsToGold, tokensToAllGold: episode.tokensToAllGold, trace: episode.trace },
        facts, trace,
      }
    }
    const reply = await tools.callObserved(decision.request)
    const clipped = episode.clip(reply.text)
    const view = observeEvidence(state, {
      request: decision.request, visible: clipped.visible, clipped: clipped.truncated, ok: reply.ok && !reply.unsupported, ms: reply.ms,
    })
    const charged = cost.record(decision.request, clipped.visible)
    episode.record(decision.request.name, charged.request, clipped.visible, clipped.truncated, reply.ms, reply.ok && !reply.unsupported, view.visibleRanges)
    // Raw RPC is retained for audit only. No reducer/policy ever receives it or structuredContent.
    trace.push({ request: decision.request, visible: clipped.visible, clipped: clipped.truncated, ok: reply.ok, unsupported: reply.unsupported ?? false, rpc: reply.rpc ?? null, cost: charged, closure: view.closure })
  }
}

export type ObligationEpisodeResult = Awaited<ReturnType<typeof runObligationEpisode>>

/** Re-run the same public procedure using only the retained wire text, clipping, reducer and ledger. */
export async function replayObligationEpisode(
  task: PublicCase, scope: QuestionScope, prefix: SchemaPrefix, expected: ExpectedCase,
  lineGold: readonly LineRange[], retained: ObligationEpisodeResult,
) {
  let at = 0
  const reconstructed = await runObligationEpisode(task, scope, prefix, retained.arm, expected, lineGold, {
    async callObserved(request) {
      const entry = retained.trace[at++]
      if (!entry) throw new Error('Retained trace ended before the fixed public procedure stopped')
      const rpc = entry.rpc as ObligationRpcRecord | null
      if (canonicalJson(entry.request) !== canonicalJson(request) || !rpc || rpc.method !== 'tools/call' ||
        canonicalJson(rpc.params) !== canonicalJson({ name: request.name, arguments: request.arguments }) ||
        !rpc.response || typeof rpc.response.status !== 'number' || typeof rpc.response.text !== 'string' ||
        !Number.isFinite(rpc.response.ms) || rpc.response.retries429 !== 0) throw new Error('Retained request/wire record differs from the fixed public procedure')
      if (rpc.response.status === 200 && canonicalJson(rpc.response.body ?? null) !== canonicalJson(parseRpcBody(rpc.response.text) ?? null)) throw new Error('Retained parsed RPC body differs from its actual wire text')
      return observedToolReply(rpc)
    },
  })
  if (at !== retained.trace.length || canonicalJson(reconstructed) !== canonicalJson(retained)) throw new Error('Retained facts, completion, Q/S, costs or observations differ from charged visible trace replay')
  return reconstructed
}
export interface ObligationInstanceResult {
  instance: number
  instanceIdentity: string
  appCommit: string
  manifestSha256: string
  collectorFingerprint: string
  corpusCommit: string
  episodes: ObligationEpisodeResult[]
}

/** Numeric/source pairing of reconstructed episodes; file admission and replay precede comparison. */
export function compareObligationInstances(instances: readonly ObligationInstanceResult[], caseIds: readonly string[]) {
  if (instances.length !== 3 || new Set(instances.map((row) => row.instance)).size !== 3 ||
    ![1, 2, 3].every((id) => instances.some((row) => row.instance === id)) ||
    new Set(instances.map((row) => row.instanceIdentity)).size !== 3) throw new Error('Three distinct fresh matched instances are required')
  if (caseIds.length !== 3 || new Set(caseIds).size !== 3) throw new Error('Exactly the three frozen cases are required')
  for (const field of ['manifestSha256', 'collectorFingerprint', 'corpusCommit', 'appCommit'] as const) {
    if (new Set(instances.map((row) => row[field])).size !== 1) throw new Error(`Mismatched ${field}`)
  }
  const totals = { compound: { calls: 0, R: 0, C: 0 }, control: { calls: 0, R: 0, C: 0 } }
  const paired = []
  let allComplete = true
  for (const instance of [...instances].sort((a, b) => a.instance - b.instance)) {
    if (instance.episodes.length !== 6) throw new Error('An instance must retain every case and both arms')
    for (const caseId of caseIds) {
      const pair = {} as Record<ObligationArm, ObligationEpisodeResult>
      for (const arm of ['compound', 'control'] as const) {
        const matches = instance.episodes.filter((episode) => episode.caseId === caseId && episode.arm === arm)
        if (matches.length !== 1) throw new Error(`Missing or duplicate ${instance.instance}/${caseId}/${arm}`)
        const episode = matches[0]!
        if (!/^[a-f0-9]{64}$/.test(instance.instanceIdentity) || !/^[a-f0-9]{40}$/.test(instance.appCommit)) throw new Error('Actual immutable app/container identities are required')
        let observedR = 0, observedA = 0
        for (const entry of episode.trace) {
          const request = canonicalJson(entry.request)
          const requestTokens = Math.ceil(request.length / 4)
          const responseTokens = Math.ceil(entry.visible.length / 4)
          if (entry.cost.request !== request || entry.cost.requestTokens !== requestTokens || entry.cost.responseTokens !== responseTokens) throw new Error('Retained per-call ledger differs from actual request/visible bytes')
          observedR += responseTokens
          observedA += requestTokens
        }
        const { costs, prefixes } = episode
        if (costs.calls !== episode.trace.length || costs.R !== observedR || costs.A !== observedA ||
          costs.Qchars !== prefixes.question.length || costs.Schars !== prefixes.schema.length ||
          costs.Q !== Math.ceil(prefixes.question.length / 4) || costs.S !== Math.ceil(prefixes.schema.length / 4) ||
          costs.C !== costs.R + costs.Q + costs.S + costs.A ||
          prefixes.questionSha256 !== sha256(prefixes.question) || prefixes.schemaSha256 !== sha256(prefixes.schema)) throw new Error('Episode accounting does not match the exact supplementary/official definitions')
        pair[arm] = episode
        allComplete &&= episode.obligations.complete && episode.obligations.missed === 0 && episode.obligations.uncited === 0 && episode.obligations.incorrectExtras === 0 && !episode.obligations.error
        for (const metric of ['calls', 'R', 'C'] as const) totals[arm][metric] += episode.costs[metric]
      }
      if (pair.compound.prefixes.question !== pair.control.prefixes.question || pair.compound.prefixes.schema !== pair.control.prefixes.schema) throw new Error('Matched arms have different actual Q/S bytes')
      paired.push({ instance: instance.instance, caseId, complete: pair.compound.obligations.complete && pair.control.obligations.complete,
        compound: pair.compound.costs, control: pair.control.costs,
        delta: { calls: pair.compound.costs.calls - pair.control.costs.calls, R: pair.compound.costs.R - pair.control.costs.R, C: pair.compound.costs.C - pair.control.costs.C } })
    }
  }
  const strictlyLower = totals.compound.calls < totals.control.calls && totals.compound.R < totals.control.R && totals.compound.C < totals.control.C
  return { accepted: allComplete && strictlyLower, allComplete, strictlyLower, episodesPerArm: 9, totals, paired,
    boundary: 'Frozen author-exposed NON-HOLDOUT675 structural cohort only; not provider/native/conversation/cache/hardware or whole675/1122/1061 acceptance.' }
}
