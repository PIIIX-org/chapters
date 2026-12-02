import { MAX_DEFINITIONS } from '../repositories/code-queries.js'
import { loadCodeExplanation, loadNoteExplanation, type ExplainData, type ExplainItem, type ExplainScope } from '../repositories/explain.js'
import { McpToolError } from './errors.js'
import { explainCodeTarget, explainNoteTarget } from './explain-target.js'
import { ExplainWork } from './explain-work.js'
import { folderOf, ranked, type Budgeted, type Ladder } from './response.js'

/** Item forms retain the source version even when their explanatory text no longer fits. */
const ITEMS: Ladder<ExplainItem> = {
  no_context: (row) => ({ ...row, context: undefined, sig: undefined }),
  locations: (row) => ({
    id: row.id,
    at: row.at,
    source: row.source,
    ...(row.col === undefined ? {} : { col: row.col }),
    ...(row.vault === undefined ? {} : { vault: row.vault }),
    ...(row.fresh === undefined ? {} : { fresh: row.fresh }),
  }),
  group: (row) => `${'vaultId' in row.source ? row.source.vaultId : row.source.repositoryId}:${folderOf(row.source.path)}`,
}

/** One authorized, coherent source computation; output compaction never invents a citation. */
export async function explainAnswer(
  scope: ExplainScope,
  args: { query: string; kind?: string; path?: string },
  work: ExplainWork,
): Promise<Budgeted> {
  let data: ExplainData
  if ('vaultId' in scope) {
    data = await loadNoteExplanation(scope.vaultId, explainNoteTarget(args.query, work), work)
  } else {
    const target = explainCodeTarget(args.query, work)
    if (target.kind !== 'symbol' && (args.path !== undefined || args.kind !== undefined)) {
      throw new McpToolError('INVALID_ARGUMENT', 'a located query names its file: leave out path and kind', { field: args.path !== undefined ? 'path' : 'kind' })
    }
    data = await loadCodeExplanation(scope.repositoryId, target, args, scope.vaultIds, work)
  }
  const section = (name: string, items: ExplainItem[], limit: number) =>
    ranked({ name, items, id: (row) => row.id, limit, whole: !data.incomplete, ladder: ITEMS })
  const targetName = data.kind === 'note' ? 'note' : data.kind === 'range' ? 'range' : 'symbol'
  const target = data.target === null ? null : data.kind === 'empty' ? { ...data.target, empty: true } : data.target
  return {
    head: { refs: 'explain', ...data.extra, ...(target === null ? {} : { [targetName]: target }) },
    ...(target === null ? {} : {
      headLadder: {
        no_context: (head: Record<string, unknown>) => ({ ...head, [targetName]: { ...target, sig: undefined, context: undefined } }),
        locations: (head: Record<string, unknown>) => ({
          ...head, tree: undefined, lastSyncCommit: undefined,
          [targetName]: {
            id: target.id, at: target.at, source: target.source,
            ...(target.fallback ? { fallback: true } : {}),
            ...(data.kind === 'empty' ? { empty: true } : {}),
          },
        }),
      },
    }),
    sections: data.kind === 'candidates'
      ? [section('candidates', data.candidates, MAX_DEFINITIONS)]
      : [
          ...(data.kind === 'range' ? [section('definitions', data.definitions, 5)] : []),
          ...(data.kind === 'note' ? [] : [section('callers', data.callers, 5), section('tests', data.tests, 3)]),
          ...('vaultId' in scope || scope.vaultIds.length > 0 ? [section('cites', data.cites, 5)] : []),
        ],
    incomplete: data.incomplete,
    ...(data.transient ? { transient: true as const } : {}),
    work,
  }
}
