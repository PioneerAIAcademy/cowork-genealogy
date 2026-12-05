import type { Conflict } from '@genealogy/schema'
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

export const RETIRED_VALUE = 'Born in Cork'

/**
 * FLYNN with q_001's one conflict, c_001 (Patrick's birthplace: two censuses against the death certificate), reset to
 * `patch`, and a retired assertion from the death certificate added to its competitors. c_001 as committed is resolved
 * with no `resolution_kind` and `a_002` preferred.
 */
export function FLYNN_WITH_CONFLICT(patch: Partial<Conflict> = {}): ProjectDocument {
  const doc = FLYNN_DOC()
  doc.derived!.questions = [status('q_001', 'evidence-gathered', { nextStep: 'conflict-resolution: c_001' }), status('q_002', 'critiqued')]
  const research = doc.research!
  // FLYNN's record ARKs are too short to resolve; real-shaped ones let FieldName name the records. src_002 has none.
  for (const [id, ark] of [['src_001', 'MXYZ-111'], ['src_003', 'MABC-222'], ['src_004', 'MDEF-333']]) {
    research.sources!.find((s) => s.id === id)!.url = `https://www.familysearch.org/ark:/61903/1:1:${ark}`
  }
  const death = research.assertions!.find((a) => a.id === 'a_012')!
  research.assertions!.push({ ...death, id: 'a_091', value: RETIRED_VALUE, superseded_by: 'a_012' })
  const conflict = research.conflicts!.find((c) => c.id === 'c_001')!
  Object.assign(conflict, { competing_assertion_ids: ['a_002', 'a_009', 'a_012', 'a_091'] }, patch)
  return doc
}

/** An identity conflict on q_001 that names one assertion: whether the 1860 census's Patrick is the subject. */
export function identityConflict(patch: Partial<Conflict> = {}): Conflict {
  return {
    id: 'c_002',
    conflict_type: 'identity',
    description: 'The 1860 census Patrick may be a different man.',
    identity_question: 'Is the Patrick Flynn in the 1860 census the same man as the one born about 1845?',
    competing_assertion_ids: ['a_009'],
    status: 'unresolved',
    blocks_question_ids: ['q_001'],
    ...patch
  }
}
