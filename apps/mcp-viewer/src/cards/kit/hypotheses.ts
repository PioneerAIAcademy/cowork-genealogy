import type { Hypothesis } from '@genealogy/schema'
import type { ResearchDocument } from '../../contract'
import { hypothesesOf } from '../../file/case-model'
import { isLive, list, strings } from './view'

export interface HypothesisRow {
  id: string
  claim: string
  status: string
  /** Distinct records behind its live supporting assertions. */
  supporting: number
  /** Distinct records behind its live contradicting assertions. */
  contradicting: number
  ruledOutReason: string | null
}

export interface QuestionHypotheses {
  /** `active` and `supported`, in written order. A stale `ruled_out` flag does not retire one. */
  standing: HypothesisRow[]
  /** `status` is `ruled_out`, in written order. */
  ruledOut: HypothesisRow[]
}

/** How many distinct records the live assertions among `ids` come from; an id naming no assertion is skipped. */
export function recordsBehind(research: ResearchDocument, ids: unknown): number {
  const byId = new Map(list(research.assertions).map((a) => [a.id, a]))
  const sources = new Set<string>()
  for (const id of strings(ids)) {
    const assertion = byId.get(id)
    if (assertion && isLive(assertion) && typeof assertion.source_id === 'string') sources.add(assertion.source_id)
  }
  return sources.size
}

function rowOf(research: ResearchDocument, h: Hypothesis): HypothesisRow {
  return {
    id: h.id,
    claim: typeof h.claim === 'string' ? h.claim : '',
    status: String(h.status ?? ''),
    supporting: recordsBehind(research, h.supporting_assertion_ids),
    contradicting: recordsBehind(research, h.contradicting_assertion_ids),
    ruledOutReason: typeof h.ruled_out_reason === 'string' && h.ruled_out_reason.trim() ? h.ruled_out_reason : null
  }
}

/** The question's hypotheses grouped by `status`, the closed enum, never by the `ruled_out` boolean. */
export function questionHypotheses(research: ResearchDocument, question: { id: string } | null): QuestionHypotheses {
  const rows = question ? hypothesesOf(research, question as Parameters<typeof hypothesesOf>[1]).map((h) => rowOf(research, h)) : []
  return {
    standing: rows.filter((row) => row.status === 'active' || row.status === 'supported'),
    ruledOut: rows.filter((row) => row.status === 'ruled_out')
  }
}
