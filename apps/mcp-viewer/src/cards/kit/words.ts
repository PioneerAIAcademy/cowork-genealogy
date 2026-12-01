import { statusLabel } from '@genealogy/viewer-ui/status-label'
import type { QuestionState } from '../../contract'

/** A stored value as the researcher reads it: a tier, a shortfall, a verdict. */
export function inWords(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? statusLabel(value) : null
}

const STATE_WORDS: Record<QuestionState, string> = {
  framed: 'question set',
  planned: 'searches planned',
  searching: 'searching',
  'evidence-gathered': 'evidence gathered',
  concluded: 'concluded',
  critiqued: 'concluded and reviewed'
}

export function stateWords(state: QuestionState | null | undefined): string | null {
  return state ? STATE_WORDS[state] ?? null : null
}

// The router's step names, as `questionStatus` writes them at the head of `nextStep`.
const STEP_WORDS: Array<[RegExp, string]> = [
  [/^researcher's choice\b/, 'Your choice: plan more searches, or write up the conclusion.'],
  [/^research-exhaustiveness\b/, 'Check the searches were thorough, then write up the conclusion.'],
  [/^proof-conclusion\b/, 'Write up the conclusion.'],
  [/^conflict-resolution\b/, 'Weigh the evidence that disagrees.'],
  [/^extraction\b/, 'Read the records the searches found.'],
  [/^research-plan\b/, 'Plan the searches.'],
  [/^locality-guide\b/, 'Plan the searches.'],
  [/^search-hints\b/, "Review FamilySearch's record hints."],
  [/^search-records\b/, "Search FamilySearch's records."],
  [/^search-external-sites\b/, 'Search another website.'],
  [/^person-evidence\b/, 'Link what the records say to the people they are about.'],
  [/^hypothesis-tracking — unlinked kin\b/, 'Set out how these people might be related before relying on it.'],
  [/^hypothesis-tracking\b/, 'Weigh the competing sets of parents.']
]

/** The next step named in words. Only the step's name is read; the rest of `nextStep` holds ids. */
export function nextStepWords(nextStep: string | null | undefined): string | null {
  if (typeof nextStep !== 'string') return null
  const step = STEP_WORDS.find(([pattern]) => pattern.test(nextStep.trim()))
  return step ? step[1] : null
}

export function moreInFile(count: number): string | null {
  if (count <= 0) return null
  return count === 1 ? '1 more in the case file.' : `${count} more in the case file.`
}

/**
 * Why searching stopped, in words. `packages/viewer-ui`'s `stoppedBecauseLabel`
 * is private to a component, so it cannot be imported; this is the card's own.
 * The three gate values are one outcome, and the two non-gate values are each
 * their own: `blocked_by_conflict` must not read as the declined choice, since
 * its next step is resolving a conflict, not searching more.
 */
const STOPPED_BECAUSE_WORDS: Record<string, string> = {
  question_answered: 'Declared exhaustive: the question is answered',
  record_exhausted: 'Declared exhaustive: the records are exhausted',
  nothing_further_reachable: 'Declared exhaustive: nothing further is reachable',
  resources_spent: 'Stopped with sources left unsearched \u2014 the choice is yours',
  blocked_by_conflict: 'Stopped: a conflict blocks a confident answer'
}

export function stoppedBecauseWords(value: unknown): string | null {
  return typeof value === 'string' ? (STOPPED_BECAUSE_WORDS[value] ?? null) : null
}

/** The three stop-gate values, which alone permit `exhaustive_declared`. */
const DECLARED = new Set(['question_answered', 'record_exhausted', 'nothing_further_reachable'])

export function isDeclaredExhaustive(value: unknown): boolean {
  return typeof value === 'string' && DECLARED.has(value)
}

/** "1 record" / "2 records". Shared by the cards that count things. */
export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}
