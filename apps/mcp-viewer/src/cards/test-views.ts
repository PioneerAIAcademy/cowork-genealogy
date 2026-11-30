import type { PlanItem } from '@genealogy/schema'
import type { Derived, DerivedQuestion, ProjectDocument, QuestionState } from '../contract'
import { COMPOUND, FLYNN, MCANDREW, type Documents } from '../rules/test-data'

/** One question's derived state, as the engine would send it, with the rest empty. */
export function status(id: string, state: QuestionState, patch: Partial<DerivedQuestion> = {}): DerivedQuestion {
  return {
    id,
    state,
    nextStep: null,
    openConflictIds: [],
    storedStatus: null,
    unregisteredDisagreements: [],
    competingParentSets: [],
    ...patch
  }
}

export function documentOf(docs: Documents, derived: Derived): ProjectDocument {
  return { research: structuredClone(docs.research) as ProjectDocument['research'], tree: docs.tree, derived }
}

// Hand-written `derived` for the committed fixtures: the engine computes it in production
// (tests/tools/project-view-derived.test.ts); the page only reads it.
export const MCANDREW_DOC = () =>
  documentOf(MCANDREW, {
    folderName: 'mcandrew',
    questions: [status('q_001', 'critiqued')],
    evaluations: { ev_001: { body: null, craft: false } }
  })

export const COMPOUND_DOC = () =>
  documentOf(COMPOUND, {
    folderName: 'compound',
    questions: [status('q_001', 'critiqued')],
    evaluations: { ev_001: { body: { verdict: 'looks_solid' }, craft: false } }
  })

export const FLYNN_DOC = () =>
  documentOf(FLYNN, {
    folderName: 'flynn',
    questions: [status('q_001', 'critiqued'), status('q_002', 'evidence-gathered')],
    evaluations: { ev_001: { body: { craft: true }, craft: true } }
  })

export const FLYNN_PARENT_CONFLICT =
  'The record names the father Timothy Flynn; the tree has Thomas Flynn. The child and the mother agree.'

/** FLYNN with q_002's record linked to the tree's father as speculative, his name in conflict (#4592's one such link). */
export function FLYNN_WITH_STATED_CONFLICT(): ProjectDocument {
  const doc = FLYNN_DOC()
  const evidence = doc.research!.person_evidence!
  const child = evidence.find((pe) => pe.id === 'pe_001')!
  evidence.push({
    ...child,
    id: 'pe_092',
    person_id: 'I2',
    confidence: 'speculative',
    core_identifier_conflict: FLYNN_PARENT_CONFLICT
  })
  return doc
}

export const RETIRED_SOURCE = 'src_090'

/**
 * FLYNN with q_002 holding one hypothesis of each standing: active (three assertions, two records, plus a
 * superseded one from its own record and an id that names nothing), supported (two assertions from one record),
 * and ruled out with a reason. None of the committed fixtures holds a hypothesis for a question.
 */
export function FLYNN_WITH_HYPOTHESES(): ProjectDocument {
  const doc = FLYNN_DOC()
  const research = doc.research!
  const base = research.assertions!.find((a) => a.id === 'a_001')!
  research.assertions!.push({ ...base, id: 'a_090', source_id: RETIRED_SOURCE, superseded_by: 'a_001' })
  const common = { ruled_out: false, related_question_ids: ['q_002'] }
  research.hypotheses = [
    {
      ...common,
      id: 'h_001',
      claim: 'Patrick Flynn was the son of Thomas Flynn.',
      status: 'active',
      supporting_assertion_ids: ['a_001', 'a_002', 'a_006', 'a_090', 'a_999'],
      contradicting_assertion_ids: ['a_003']
    },
    {
      ...common,
      id: 'h_002',
      claim: 'Patrick Flynn was the son of Timothy Flynn.',
      status: 'supported',
      supporting_assertion_ids: ['a_001', 'a_002'],
      contradicting_assertion_ids: []
    },
    {
      ...common,
      id: 'h_003',
      claim: 'Patrick Flynn was the son of Michael Flynn.',
      status: 'ruled_out',
      ruled_out: true,
      ruled_out_reason: 'Michael Flynn died before Patrick was born.',
      supporting_assertion_ids: [],
      contradicting_assertion_ids: ['a_006']
    }
  ]
  return doc
}

export const RETIRED_PLAN_PLACE = 'Carbon County, Pennsylvania'

/**
 * FLYNN with q_001 at the plan stop: its active plan keeps two completed searches and one in progress, and gains
 * four planned searches across three places, two planned fallbacks and a completed one. A superseded plan for
 * q_001 beside it searches a place no other item names. None of the committed fixtures holds an open plan like it.
 */
export function FLYNN_WITH_PLAN(): ProjectDocument {
  const doc = FLYNN_DOC()
  doc.derived!.questions = [status('q_001', 'planned', { nextStep: 'search-records: pli_006' }), status('q_002', 'critiqued')]
  const research = doc.research!
  const active = research.plans!.find((p) => p.id === 'pl_002')!
  const item = (id: string, sequence: number, patch: Partial<PlanItem>): PlanItem => ({
    id,
    sequence,
    record_type: 'church',
    jurisdiction: 'Schuylkill County, Pennsylvania',
    date_range: '1850-1870',
    repository: 'FamilySearch',
    rationale: 'Parish registers name the parents.',
    fallback_for: null,
    status: 'planned',
    ...patch
  })
  active.items.push(
    item('pli_010', 4, {}),
    item('pli_011', 5, { record_type: 'land', jurisdiction: 'Luzerne County, Pennsylvania', date_range: '1860-1880', repository: 'county_courthouse' }),
    item('pli_012', 6, { record_type: 'newspaper', jurisdiction: 'Pottsville, Schuylkill, Pennsylvania', date_range: '1908', repository: 'Ancestry' }),
    item('pli_013', 7, { record_type: 'cemetery', jurisdiction: 'Pottsville, Schuylkill, Pennsylvania', date_range: '1908' }),
    item('pli_014', 8, { record_type: 'church', fallback_for: 'pli_010', repository: 'state_archives' }),
    item('pli_015', 9, { record_type: 'tax', fallback_for: 'pli_011', jurisdiction: 'Luzerne County, Pennsylvania' }),
    item('pli_016', 10, { record_type: 'probate', fallback_for: 'pli_006', status: 'completed' })
  )
  research.plans!.push({
    id: 'pl_090',
    question_id: 'q_001',
    status: 'superseded',
    created: active.created,
    items: [item('pli_090', 1, { jurisdiction: RETIRED_PLAN_PLACE, record_type: 'military' })]
  })
  return doc
}
