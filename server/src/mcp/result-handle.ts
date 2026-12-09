import { z } from 'zod'
import type { Budgeted, Section } from './response.js'
import type { ExplainWork } from './explain-work.js'

export const RESULT_TOOLS: Readonly<Record<string, true>> = { search: true, graph: true, find_symbols: true }
export const RESULT_GREP_ARG = z.string()
  .refine((pattern) => pattern.length > 0 && pattern.length <= 200, { error: 'grep is a literal text of 1 to 200 characters' })
  .optional().describe('Literal grep; smart case')

/** Same literal/smart-case convention as read targets, not the regex grep tool. */
function contains(value: unknown, pattern: string, fold: boolean, work?: ExplainWork): boolean {
  work?.visit(16)
  if (typeof value === 'string') {
    work?.visit((value.length * (fold ? 2 : 1) + pattern.length) * 3)
    if (fold) work?.materialize(value.length * 3)
    return (fold ? value.toLowerCase() : value).includes(pattern)
  }
  if (Array.isArray(value)) return value.some((item) => contains(item, pattern, fold, work))
  if (value !== null && typeof value === 'object') {
    for (const key in value) {
      if (Object.hasOwn(value, key) && contains(Reflect.get(value, key), pattern, fold, work)) return true
    }
  }
  return false
}

/** The filter's own predicate, for a handler that must build rows among the items the filter keeps. */
export const literalMatcher = (pattern: string) => {
  const fold = pattern === pattern.toLowerCase()
  return (value: unknown) => contains(value, pattern, fold)
}

/** Filter the complete computed typed sections before the renderer pages them. */
export function resultHandle(answer: Budgeted, snapshot: string, pattern?: string): Budgeted {
  if (answer.transient) delete answer.snapshot
  else answer.snapshot = snapshot
  if (pattern === undefined) return answer
  answer.work?.visit(pattern.length * 3)
  const fold = pattern === pattern.toLowerCase()
  const coverage: Record<string, { scanned: number; matched: number; more: boolean }> = {}
  const capped = Array.isArray(answer.head.cappedGroups) && answer.head.cappedGroups.length > 0
  const partial = capped || answer.incomplete === true
  let incomplete = partial
  const sections = answer.sections.map((section): Section => {
    if (section.kind === 'text') {
      const matched = contains(section.text, pattern, fold, answer.work)
      coverage[section.name] = { scanned: 1, matched: matched ? 1 : 0, more: section.withheld === true }
      incomplete ||= section.withheld === true
      return matched ? section : { ...section, text: '' }
    }
    if (section.kind === 'ranked' && section.derivedFrom !== undefined) {
      // Rows among the shown items of another section are already limited to them; filtering them again would drop edges whose own text lacks the literal.
      coverage[section.name] = { scanned: section.items.length, matched: section.items.length, more: capped }
      return section
    }
    // A signal item past `limit` is not a candidate: showing it would put a node on the page that the section's own rows (edges) never covered.
    const candidates = section.kind === 'ranked' && section.signal && section.limit !== undefined ? section.items.slice(0, section.limit) : section.items
    const items = candidates.filter((item) => contains(item, pattern, fold, answer.work))
    const more = partial || (section.kind === 'keyset' ? section.more === true : !section.whole && section.items.length > (section.limit ?? Infinity))
    coverage[section.name] = { scanned: candidates.length, matched: items.length, more }
    incomplete ||= more
    if (section.kind === 'keyset') {
      // A filtered handle replays the same bounded candidate set, never a
      // different SQL page. Its cursor is a ranking offset over the matches.
      const identities = new Map<unknown, string>()
      section.items.forEach((item, index) => identities.set(item, String(section.resume(item, index))))
      return { kind: 'ranked', name: section.name, items, limit: section.limit, ladder: section.ladder, id: (item) => identities.get(item)! }
    }
    if (section.signal && section.limit !== undefined && section.items.length > section.limit) {
      // The signal stays behind the matches and the limit shrinks to them, so the page says `">n"` (more exist) and never shows it.
      return { ...section, items: [...items, section.items[section.limit]!], limit: items.length }
    }
    return { ...section, items }
  })
  return {
    ...answer,
    ...(answer.transient ? {} : { snapshot }),
    head: { ...answer.head, filter: { within: 'computed', sections: coverage } },
    sections,
    incomplete,
    narrow: [...(answer.narrow ?? []), answer.work ? 'grep filters the computed candidates only; narrow the original target for more coverage' : 'grep filters the computed candidates only; raise limit or narrow the original query for more coverage'],
  }
}
