import type { LineRange } from './metrics.ts'

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export type ToolArgs = { [key: string]: JsonValue }
export interface ToolRequest { name: string; arguments: ToolArgs }
export interface PublicCase {
  id: string
  family: 'symbol' | 'range' | 'note'
  question: string
  inputTarget: { query: string; vault?: string }
}
export interface QuestionScope {
  repositoryId: string
  repositoryName: string
  vaultId: string
  indexedTree: string | null
}
export type CoverageRole = 'definitions' | 'callers' | 'tests' | 'cites' | 'backlinks' | 'outline' | 'content' | 'identities'
export type Closure = 'complete' | 'incomplete' | 'unknown'
export interface Observation {
  request: ToolRequest
  /** Only Episode.clip's joined visible text, never the raw response or structuredContent. */
  visible: string
  clipped: boolean
  ok: boolean
  ms: number
}
export interface CodeIdentity {
  repositoryId: string
  path: string
  sha256?: string
  tree?: string | null
}
export interface NoteIdentity {
  vaultId: string
  path: string
  id?: string
  seq?: string
  sha256?: string
  format?: 'okf-render-v1'
}
export interface Declaration {
  key: string
  name: string
  kind?: string
  path: string
  startLine: number
  endLine?: number
  source?: CodeIdentity
}
export interface ReferenceEvidence {
  key: string
  role: 'callers' | 'tests'
  path: string
  line: number
  column?: number
  callee?: string
  context?: string
  source?: CodeIdentity
}
export interface CitationEvidence {
  key: string
  sourcePath: string
  targetKind: 'code' | 'note'
  targetPath: string
  canonicalLine?: number
  bodyLine?: number
  source?: NoteIdentity
}
export interface ObservedCodeFile {
  path: string
  source?: CodeIdentity
  revision?: string
  version?: JsonValue
  outlineAttempted: boolean
  outlineComplete: boolean
  bodyAttempted: boolean
  bodyStarted: boolean
  bodyComplete: boolean
  bodyChunks: string[]
  content?: string
  /** Only complete, actually visible source lines; keys are one-based. */
  lines: Map<number, string>
}
export interface ObservedNote {
  path: string
  source: NoteIdentity
  frontmatter?: { [key: string]: JsonValue }
  bodyChunks: string[]
  bodyComplete: boolean
  body?: string
  canonical?: string
}
export interface ResponseView {
  request: ToolRequest
  /** Parsed from Observation.visible only; retained for public protocol flags, not hidden payload access. */
  envelope: { [key: string]: JsonValue } | null
  cursor: string | null
  closure: Partial<Record<CoverageRole, Closure>>
  declarationKeys: string[]
  referenceKeys: string[]
  notePaths: string[]
  visibleRanges: LineRange[]
  ambiguous: boolean
}
/** Contains observations and public question/scope only. It must never contain gold, setup hashes or hidden IDs. */
export interface EvidenceState {
  task: PublicCase
  scope: QuestionScope
  declarations: Map<string, Declaration>
  references: Map<string, ReferenceEvidence>
  citations: Map<string, CitationEvidence>
  notes: Map<string, ObservedNote>
  files: Map<string, ObservedCodeFile>
  noteCandidates: Set<string>
  responses: ResponseView[]
  fatal: string | null
}
export interface FullCodeIdentity extends CodeIdentity { sha256: string; tree: string | null }
export interface FullNoteIdentity extends NoteIdentity {
  id: string
  seq: string
  sha256: string
  format: 'okf-render-v1'
}
export interface DefinitionFact {
  name: string
  kind: string
  path: string
  startLine: number
  endLine: number
  source: FullCodeIdentity
}
export interface ReferenceFact {
  role: 'callers' | 'tests'
  callee: string
  path: string
  line: number
  column: number
  source: FullCodeIdentity
}
export interface CitationFact {
  sourcePath: string
  targetKind: 'code' | 'note'
  targetPath: string
  canonicalLine: number
  source: FullNoteIdentity
}
export interface NoteTargetFact {
  path: string
  startLine: number
  endLine: number
  source: FullNoteIdentity
}
export interface ObservedFacts {
  definitions: DefinitionFact[]
  references: ReferenceFact[]
  citations: CitationFact[]
  noteTargets: NoteTargetFact[]
}
/** Private evaluator input, constructed from frozen static gold and the pre-arm receipt. Never passed to a policy. */
export interface ExpectedCase { id: string; facts: ObservedFacts }
export interface EvidenceScore {
  complete: boolean
  missing: number
  uncited: number
  incorrectExtras: number
  error: string | null
}
export interface SchemaPrefix {
  tools: JsonValue[]
  instructions: string
  prompts: JsonValue[]
}
export interface QuestionContext { caseId: string; family: PublicCase['family']; question: string; scope: QuestionScope }
export interface CostEntry { request: string; requestChars: number; requestTokens: number; responseTokens: number }
export interface CostTotals { R: number; Qchars: number; Q: number; Schars: number; S: number; A: number; C: number; calls: number }
