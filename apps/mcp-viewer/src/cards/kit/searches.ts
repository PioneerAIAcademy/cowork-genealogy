import type { LogEntry, Source } from '@genealogy/schema'
import type { Derived, ResearchDocument } from '../../contract'
import { httpsUrl } from '../../rules/links'
import { list } from './view'

function handOffUrl(entry: LogEntry): string | null {
  const site = entry.tool === 'external_site' ? entry.external_site : null
  return site && typeof site.url_generated === 'string' ? site.url_generated : null
}

/** The question's searches, as the engine's `ownedLogEntries` reads them: entries on an
 *  item of one of its plans, plus each later entry that closes one of their website
 *  hand-offs (the researcher's upload, which names no plan item).
 *
 *  With no question — a project that has one but no person or plan yet, the world #4686
 *  made ordinary — the card would otherwise read "No searches yet" after a page read. So
 *  return the whole log: those loose searches ARE the project's searches, and every card
 *  that has a question passes its id, so this branch only runs when there is none. */
export function questionSearches(research: ResearchDocument, questionId: string | undefined): LogEntry[] {
  if (!questionId) return list(research.log)
  const items = questionItemIds(research, questionId)
  const log = list(research.log)
  const own = (entry: LogEntry) => typeof entry.plan_item_id === 'string' && items.has(entry.plan_item_id)
  const urls = log.filter(own).map(handOffUrl).filter((url): url is string => url !== null)
  return log.filter((entry) => own(entry) || (entry.outcome !== 'partial' && urls.includes(handOffUrl(entry) ?? '')))
}

/** The plan item ids of a question's plans. */
function questionItemIds(research: ResearchDocument, questionId: string | undefined): Set<string> {
  const items = new Set<string>()
  for (const plan of list(research.plans)) {
    if (questionId && plan.question_id !== questionId) continue
    for (const item of list(plan.items as unknown as Array<{ id?: unknown }>)) {
      if (typeof item.id === 'string') items.add(item.id)
    }
  }
  return items
}

/** The open website hand-offs a question's card lists, as log entries: the engine's
 *  `awaitingUser` rows (`derived`, never re-derived here) on one of the question's plan items,
 *  or on none of any plan's (a hand-off logged with no plan item, or one whose item was revised
 *  away, belongs to no question, so every card lists it). With no question, every open one. */
export function openHandOffs(research: ResearchDocument, derived: Derived, questionId: string | undefined): LogEntry[] {
  const items = questionItemIds(research, questionId)
  const anyItems = questionItemIds(research, undefined)
  const byId = new Map(list(research.log).map((entry) => [entry.id, entry]))
  const out: LogEntry[] = []
  for (const row of list(derived.awaitingUser as Array<Record<string, unknown>> | null | undefined)) {
    const entry = typeof row.logId === 'string' ? byId.get(row.logId) : undefined
    if (!entry) continue
    const item = typeof row.planItemId === 'string' && row.planItemId !== '' ? row.planItemId : null
    if (!questionId || item === null || items.has(item) || !anyItems.has(item)) out.push(entry)
  }
  return out
}

/** Website hand-offs a later entry closed (the researcher's upload or "no access", which
 *  `questionSearches` attaches by URL), as the engine's `closesHandOff` reads it: that entry is
 *  the search's row, with the same link, so the hand-off's own `partial` entry is not a second
 *  one that "found something". `searches` is in log order. */
export function closedHandOffIds(searches: LogEntry[], openIds: Set<string>): Set<string> {
  const closes = (later: LogEntry, url: string) => later.outcome !== 'partial' && handOffUrl(later) === url
  return new Set(
    searches
      .filter((entry, i) => {
        const url = handOffUrl(entry)
        return entry.outcome === 'partial' && !openIds.has(entry.id) && url !== null && searches.slice(i + 1).some((later) => closes(later, url))
      })
      .map((entry) => entry.id)
  )
}

function time(entry: LogEntry): number {
  const ms = Date.parse(String(entry.performed ?? ''))
  return Number.isNaN(ms) ? -Infinity : ms
}

/** Newest first by `performed` as a time; at the same time, the later of `searches`. */
function newestFirst(entries: LogEntry[], position: Map<string, number>): LogEntry[] {
  return [...entries].sort((a, b) => time(b) - time(a) || (position.get(b.id) ?? 0) - (position.get(a.id) ?? 0))
}

export interface SearchRows {
  rows: LogEntry[]
  /** The question's searches not listed. */
  earlier: number
}

/** The searches a card lists: every pinned entry first (the open hand-offs and the named
 *  search), so a tight card cuts nothing a researcher must act on, then the `shown` newest
 *  searches, pinned or not. A pin among the newest adds no row; only older pins lengthen the
 *  card. Nothing marks a step's batch, so right after a step its searches are simply the newest
 *  rows. */
export function searchRows(searches: LogEntry[], pinned: LogEntry[], shown: number): SearchRows {
  const position = new Map(searches.map((entry, i) => [entry.id, i]))
  const listed = new Map<string, LogEntry>()
  for (const entry of newestFirst(pinned, position)) listed.set(entry.id, entry)
  for (const entry of newestFirst(searches, position).slice(0, shown)) listed.set(entry.id, entry)
  return { rows: [...listed.values()], earlier: searches.filter((entry) => !listed.has(entry.id)).length }
}

/** A website search's link, as the page's opener will open it: https as written, http raised
 *  to https; anything else no link. */
export function handOffLink(entry: LogEntry): string | null {
  const site = entry.tool === 'external_site' ? entry.external_site : null
  const url = site && typeof site.url_generated === 'string' ? site.url_generated.trim() : ''
  return httpsUrl(url.replace(/^http:\/\//i, 'https://'))
}

/** The search a card is about: the named one if it is the question's, else the newest by
 *  `performed` as a time, as the rows order them. */
export function thisSearch(searches: LogEntry[], logId: unknown): LogEntry | null {
  const named = typeof logId === 'string' ? searches.find((entry) => entry.id === logId) : undefined
  if (named) return named
  return newestFirst(searches, new Map(searches.map((entry, i) => [entry.id, i])))[0] ?? null
}

export interface SearchCounts {
  total: number
  found: number
  nothing: number
  failed: number
}

export function searchCounts(searches: LogEntry[]): SearchCounts {
  const counts: SearchCounts = { total: searches.length, found: 0, nothing: 0, failed: 0 }
  for (const entry of searches) {
    if (entry.outcome === 'positive' || entry.outcome === 'partial') counts.found++
    else if (entry.outcome === 'negative') counts.nothing++
    else if (entry.outcome === 'error') counts.failed++
  }
  return counts
}

/** Sources whose reading came from one of these searches. */
export function recordsKept(research: ResearchDocument, searches: LogEntry[]): Source[] {
  const ids = new Set(searches.map((entry) => entry.id))
  return list(research.sources).filter((source) => typeof source.log_entry_id === 'string' && ids.has(source.log_entry_id))
}

const MAX_FIRST_SENTENCE = 240
/** A period after one of these does not end a sentence: an initial, St. Louis, Wayne Co. */
const ABBREVIATION = /^(?:[A-Z]|St|Ste|Co|Mr|Mrs|Dr|Jr|Sr|Ft|Mt|No|Vol|Twp|ca|abt|bef|aft|b|d|m|bap|bur)$/

/** A note's first sentence, cut at a word when it runs long. */
export function firstSentence(text: unknown): string | null {
  if (typeof text !== 'string' || text.trim() === '') return null
  const flat = text.trim().replace(/\s+/g, ' ')
  let sentence = flat
  for (const end of flat.matchAll(/[.!?](?=\s+[A-Z(“"]|$)/g)) {
    const word = /(\S+)$/.exec(flat.slice(0, end.index))?.[1] ?? ''
    if (end[0] === '.' && ABBREVIATION.test(word)) continue
    sentence = flat.slice(0, (end.index ?? 0) + 1)
    break
  }
  if (sentence.length <= MAX_FIRST_SENTENCE) return sentence
  const cut = sentence.slice(0, MAX_FIRST_SENTENCE)
  return `${cut.slice(0, cut.lastIndexOf(' '))}…`
}

const OUTCOME_WORDS: Record<string, string> = {
  positive: 'found what it looked for',
  partial: 'found something',
  negative: 'found nothing',
  error: 'did not run'
}

export function outcomeWords(outcome: unknown): string | null {
  return typeof outcome === 'string' ? OUTCOME_WORDS[outcome] ?? null : null
}
