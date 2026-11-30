import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { SHOW_VALUES, type ProjectDocument } from '../contract'
import { leftoverIds } from '../rules/id-check'
import { cardView } from './kit/view'
import { CARDS, cardFor, cardKind } from './registry'
import { SearchCard } from './SearchCard'
import { planItemsOf } from '../file/case-model'
import { COMPOUND_DOC, FLYNN_DOC, FLYNN_PARENT_CONFLICT, FLYNN_WITH_HYPOTHESES, FLYNN_WITH_PLAN, FLYNN_WITH_STATED_CONFLICT, MCANDREW_DOC, RETIRED_PLAN_PLACE, RETIRED_SOURCE, status } from './test-views'

afterEach(cleanup)

function drawn(document: ProjectDocument, input: Record<string, unknown>, heightLimit?: number) {
  const view = cardView(document, input)
  const Card = cardFor(cardKind(input.show, view))
  const { container } = render(<Card view={view} heightLimit={heightLimit} />)
  const text = (container.textContent ?? '').replace(/\s+/g, ' ').trim()
  return {
    title: container.querySelector('h1')?.textContent,
    text,
    links: [...container.querySelectorAll('a')].map((a) => ({ label: a.textContent, href: a.getAttribute('href') })),
    container
  }
}

describe('the conclusion card', () => {
  it('McAndrew: the conclusion line and the rating in words, with no id in it', () => {
    const card = drawn(MCANDREW_DOC(), { show: 'conclusion' })
    expect(card.title).toBe('The conclusion')
    expect(card.text).toContain('The evidence proves that exactly one additional child')
    expect(card.text).toContain('well established')
    expect(leftoverIds(card.text)).toEqual([])
  })

  it("the compound proof: the reviewer's verdict is its own point, and the shortfall a doubt", () => {
    const card = drawn(COMPOUND_DOC(), { show: 'conclusion' })
    expect(card.text).toContain("A reviewer's verdict: looks solid.")
    expect(card.text).toContain('Held back by: evidence missing.')
  })

  it('Flynn: a craft read shows no verdict', () => {
    const card = drawn(FLYNN_DOC(), { show: 'conclusion', questionId: 'q_001' })
    expect(card.text).not.toContain('verdict')
  })

  it('shows three doubts in a fixed order and counts the rest', () => {
    const doc = COMPOUND_DOC()
    doc.derived!.questions = [
      status('q_001', 'critiqued', {
        openConflictIds: ['c_001', 'c_002'],
        unregisteredDisagreements: [
          { personId: 'I1', fact: 'birth place', assertionIds: ['a_001', 'a_002'] },
          { personId: 'I2', fact: 'death year', assertionIds: ['a_003', 'a_004'] }
        ]
      })
    ]
    const card = drawn(doc, { show: 'conclusion' })
    const doubts = [...card.container.querySelectorAll('.doubts li')].map((li) => li.textContent)
    expect(doubts).toEqual([
      '2 conflicts in the evidence are not settled.',
      "The records disagree on Elizabeth Mariah Turnbow's birth place, and no conflict records it.",
      "The records disagree on Jonathan Barker's death year, and no conflict records it."
    ])
    expect(card.text).toContain('1 more in the case file.')
    expect(card.text).toContain("A reviewer's verdict: looks solid.")
  })

  it('a question with no proof says so', () => {
    const doc = FLYNN_DOC()
    const card = drawn(doc, { show: 'conclusion', questionId: 'q_002' })
    expect(card.title).toBe('No conclusion yet')
    expect(card.text).toContain('evidence gathered')
  })
})

describe('the setup card', () => {
  it('the goal, the subject as a named link, and the question', () => {
    const card = drawn(COMPOUND_DOC(), { show: 'setup' })
    expect(card.title).toBe('The research is set up')
    expect(card.text).toContain('Determine the true birthplace')
    expect(card.links).toContainEqual({
      label: 'Elizabeth Mariah Turnbow',
      href: 'https://www.familysearch.org/tree/person/details/KWJ6-RPH'
    })
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('names the next step in words, never the router text', () => {
    const doc = FLYNN_DOC()
    doc.derived!.questions = [status('q_001', 'searching', { nextStep: 'search-external-sites — pli_007 (Ancestry)' })]
    const card = drawn(doc, { show: 'setup', questionId: 'q_001' })
    expect(card.text).toContain('Search another website.')
    expect(card.text).not.toContain('pli_007')
  })

  it('with nothing next, says where the question stands instead', () => {
    const card = drawn(COMPOUND_DOC(), { show: 'setup' })
    expect(card.text).toContain('Where it stands')
    expect(card.text).not.toContain('Next')
  })
})

describe('the search card', () => {
  it("counts the question's searches, names the latest in words, and the records kept", () => {
    const card = drawn(COMPOUND_DOC(), { show: 'search' })
    expect(card.title).toBe('Searching')
    expect(card.text).toContain('8 searches: 4 found something, 4 found nothing.')
    expect(card.text).toContain('The latest search')
    expect(card.text).toContain('It found nothing.')
    expect(card.text).toContain('8 records kept')
    expect(card.text).toContain('6 more in the case file.')
    const named = [...card.container.querySelectorAll('.records li')].map((li) => li.textContent)
    expect(named).toHaveLength(2)
    expect(new Set(named).size).toBe(2)
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('a logId input picks that search, and offers its results only when it has them', () => {
    const seen: string[] = []
    const view = cardView(COMPOUND_DOC(), { show: 'search', logId: 'log_002' })
    const { container, rerender } = render(<SearchCard view={view} onSeeResults={(id) => seen.push(id)} />)
    expect(container.textContent).toContain('This search')
    expect(container.textContent).toContain('It found something.')
    ;(container.querySelector('button') as HTMLButtonElement).click()
    expect(seen).toEqual(['log_002'])
    rerender(<SearchCard view={cardView(COMPOUND_DOC(), { logId: 'log_001' })} onSeeResults={() => {}} />)
    expect(container.querySelector('button')).toBeNull()
  })

  it('a question with no searches says so', () => {
    const doc = COMPOUND_DOC()
    doc.research!.log = []
    expect(drawn(doc, { show: 'search' }).text).toContain('No searches yet.')
  })
})

describe('the link card', () => {
  const people = (container: HTMLElement) => [...container.querySelectorAll('.people li')].map((li) => li.textContent)

  it('the compound proof: how many records to how many people, the subject first, strengths in words', () => {
    const card = drawn(COMPOUND_DOC(), { show: 'link' })
    expect(card.title).toBe('Linking records to people')
    expect(card.text).toContain('8 records linked to 4 people.')
    expect(people(card.container)).toHaveLength(3)
    expect(people(card.container)[0]).toBe('Elizabeth Mariah Turnbow: 8 records, 5 confident, 3 likely')
    expect(card.text).toContain('And 1 more person.')
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('a speculative link reads as speculative, and a retired link shows nowhere', () => {
    const doc = FLYNN_DOC()
    const research = doc.research!
    const pe001 = research.person_evidence!.find((pe) => pe.id === 'pe_001')!
    research.person_evidence!.push(
      { ...pe001, id: 'pe_090', person_id: 'I2', confidence: 'speculative' },
      { ...pe001, id: 'pe_091', person_id: 'I2', confidence: 'confident', superseded_by: 'retracted' }
    )
    const card = drawn(doc, { show: 'link', questionId: 'q_002' })
    expect(card.text).toContain('1 record linked to 2 people.')
    expect(people(card.container)).toEqual(['Patrick Flynn: 1 record, confident', 'Thomas Flynn: 1 record, speculative'])
  })

  it("a speculative link's stated conflict shows its sentence, and asks nothing", () => {
    const card = drawn(FLYNN_WITH_STATED_CONFLICT(), { show: 'link', questionId: 'q_002' })
    expect(people(card.container)).toContain('Thomas Flynn: 1 record, speculative')
    expect(card.text).toContain(`Speculative because${FLYNN_PARENT_CONFLICT}`)
    expect(card.text).not.toMatch(/same person|different person|\?$/)
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('a stated conflict shows once however many rows carry it, never from a retired row, and past two as a count', () => {
    const doc = FLYNN_WITH_STATED_CONFLICT()
    const evidence = doc.research!.person_evidence!
    const planted = evidence.find((pe) => pe.id === 'pe_092')!
    evidence.push({ ...planted, id: 'pe_093' }, { ...planted, id: 'pe_094', core_identifier_conflict: 'A retired claim.', superseded_by: 'pe_093' })
    let card = drawn(doc, { show: 'link', questionId: 'q_002' })
    expect(card.text.split(FLYNN_PARENT_CONFLICT)).toHaveLength(2)
    expect(card.text).not.toContain('A retired claim.')
    expect(card.text).not.toContain('more in the case file')
    evidence.push({ ...planted, id: 'pe_095', core_identifier_conflict: 'Second.' }, { ...planted, id: 'pe_096', core_identifier_conflict: 'Third.' })
    card = drawn(doc, { show: 'link', questionId: 'q_002' })
    expect(card.text).toContain('Second.')
    expect(card.text).not.toContain('Third.')
    expect(card.text).toContain('And 1 more in the case file.')
  })

  it('ruled out counts rejections and namesakes on a person the question has no link to', () => {
    const doc = FLYNN_DOC()
    const research = doc.research!
    const assertion_id = research.person_evidence!.find((pe) => pe.id === 'pe_001')!.assertion_id
    research.rejected_links = [{ id: 'rl_001', assertion_id, person_id: 'I9', created: '2026-11-16' }]
    research.namesakes = [{ id: 'ns_001', person_id: 'I9', name: 'Patrick Flynn', place: 'Cork', record_ids: [], created: '2026-11-16' }]
    const card = drawn(doc, { show: 'link', questionId: 'q_002' })
    expect(card.text).toContain('Ruled out1 link rejected, 1 namesake.')
    expect(drawn(FLYNN_DOC(), { show: 'link', questionId: 'q_002' }).text).not.toContain('Ruled out')
  })

  it('a question with no links says so', () => {
    const doc = COMPOUND_DOC()
    doc.research!.person_evidence = []
    expect(drawn(doc, { show: 'link' }).text).toContain('No records linked yet.')
  })
})

describe('the hypothesis card', () => {
  const rows = (container: HTMLElement) => [...container.querySelectorAll('.people li')].map((li) => li.textContent)

  it('active, supported and ruled out each read in words; the ruled-out one gives its reason', () => {
    const card = drawn(FLYNN_WITH_HYPOTHESES(), { show: 'hypothesis', questionId: 'q_002' })
    expect(card.title).toBe('Sorting out the competing identities')
    expect(rows(card.container)).toEqual([
      'Patrick Flynn was the son of Thomas Flynn. (still being tested): Supported by 2 records, contradicted by 1 record.',
      'Patrick Flynn was the son of Timothy Flynn. (supported so far): Supported by 1 record, contradicted by 0 records.',
      'Patrick Flynn was the son of Michael Flynn.Michael Flynn died before Patrick was born.Supported by 0 records, contradicted by 1 record.'
    ])
    expect(card.text).toContain('Still standing')
    expect(card.text).toContain('Ruled out')
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('counts records, not assertions, and leaves out a superseded or missing assertion', () => {
    const doc = FLYNN_WITH_HYPOTHESES()
    const card = drawn(doc, { show: 'hypothesis', questionId: 'q_002' })
    // h_002 cites two assertions from one record: "1 record". h_001 also cites a retired one and an unknown id.
    expect(rows(card.container)[0]).toContain('Supported by 2 records, contradicted by 1 record')
    expect(rows(card.container)[1]).toContain('Supported by 1 record, contradicted by 0 records')
    expect(doc.research!.hypotheses![0].supporting_assertion_ids).toContain('a_090')
    expect(doc.research!.assertions!.find((a) => a.source_id === RETIRED_SOURCE)).toBeTruthy()
    // Leave h_001 only the retired and the unknown ids: neither is a live record, so none support it.
    doc.research!.hypotheses![0].supporting_assertion_ids = ['a_090', 'a_999']
    cleanup()
    const again = drawn(doc, { show: 'hypothesis', questionId: 'q_002' })
    expect(rows(again.container)[0]).toContain('Supported by 0 records, contradicted by 1 record')
  })

  it('groups by status: a stale ruled_out flag on an active hypothesis still draws as standing', () => {
    const doc = FLYNN_WITH_HYPOTHESES()
    doc.research!.hypotheses![0].ruled_out = true
    const card = drawn(doc, { show: 'hypothesis', questionId: 'q_002' })
    expect(rows(card.container)[0]).toContain('(still being tested)')
  })

  it('a hypothesis with no records cited either way says so instead of two zeros', () => {
    const doc = FLYNN_WITH_HYPOTHESES()
    Object.assign(doc.research!.hypotheses![1], { supporting_assertion_ids: [], contradicting_assertion_ids: [] })
    const card = drawn(doc, { show: 'hypothesis', questionId: 'q_002' })
    expect(rows(card.container)[1]).toBe('Patrick Flynn was the son of Timothy Flynn. (supported so far): No records cited for or against it yet.')
    expect(card.text).not.toContain('Supported by 0 records, contradicted by 0 records')
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('names three hypotheses per point and counts the rest', () => {
    const doc = FLYNN_WITH_HYPOTHESES()
    const standing = doc.research!.hypotheses![0]
    doc.research!.hypotheses!.push(
      ...[4, 5, 6].map((n) => ({ ...standing, id: `h_00${n}`, claim: `Claim number ${n}.` }))
    )
    const card = drawn(doc, { show: 'hypothesis', questionId: 'q_002' })
    expect(card.text).toContain('2 more in the case file.')
    expect(card.text).not.toContain('Claim number 6.')
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('competing parents with no hypotheses: one flat list, never paired', () => {
    const doc = FLYNN_DOC()
    doc.research!.hypotheses = []
    doc.derived!.questions = [
      status('q_001', 'critiqued'),
      status('q_002', 'evidence-gathered', { competingParentSets: [{ personId: 'I1', parentIds: ['I2', 'I3', 'I4'] }] })
    ]
    const card = drawn(doc, { show: 'hypothesis', questionId: 'q_002' })
    expect(card.text).toContain('has 3 parents in the tree, and the tree does not say which go together:')
    expect(rows(card.container)).toHaveLength(3)
    expect(card.text).not.toContain('No competing identities')
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('competing parents with one hypothesis shows both points', () => {
    const doc = FLYNN_WITH_HYPOTHESES()
    doc.research!.hypotheses = doc.research!.hypotheses!.slice(0, 1)
    doc.derived!.questions = [
      status('q_001', 'critiqued'),
      status('q_002', 'evidence-gathered', { competingParentSets: [{ personId: 'I1', parentIds: ['I2', 'I3', 'I4'] }] })
    ]
    const card = drawn(doc, { show: 'hypothesis', questionId: 'q_002' })
    expect(card.text).toContain('Still standing')
    expect(card.text).toContain('Competing parents in the tree')
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('a question with neither says so in one line', () => {
    const doc = FLYNN_DOC()
    doc.research!.hypotheses = []
    const card = drawn(doc, { show: 'hypothesis', questionId: 'q_002' })
    expect(card.text).toContain('No competing identities set out for this question yet.')
    expect(card.text).not.toContain('Still standing')
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('names the next step in words', () => {
    const doc = FLYNN_WITH_HYPOTHESES()
    doc.derived!.questions = [status('q_001', 'critiqued'), status('q_002', 'evidence-gathered', { nextStep: 'hypothesis-tracking: q_002' })]
    expect(drawn(doc, { show: 'hypothesis', questionId: 'q_002' }).text).toContain('Weigh the competing sets of parents.')
  })
})

describe('the plan card', () => {
  const lines = (container: HTMLElement, label: string) => {
    const point = [...container.querySelectorAll('.point')].find((p) => p.querySelector('dt')?.textContent === label)
    return point ? [...point.querySelectorAll('li')].map((li) => (li.textContent ?? '').replace(/\s+/g, ' ').trim()) : []
  }

  it('names the open searches in sequence order, then counts the rest, the places and the fallbacks', () => {
    const card = drawn(FLYNN_WITH_PLAN(), { show: 'plan', questionId: 'q_001' })
    expect(card.title).toBe('Planning the searches')
    expect(lines(card.container, 'Searches, in order')).toEqual([
      'Probate, Schuylkill County, Pennsylvania, 1870-1890, FamilySearch',
      'Church, Schuylkill County, Pennsylvania, 1850-1870, FamilySearch',
      'Land, Luzerne County, Pennsylvania, 1860-1880, county courthouse',
      'Newspaper, Pottsville, Schuylkill, Pennsylvania, 1908, Ancestry'
    ])
    expect(card.text).toContain('1 more in the case file.')
    expect(card.text).not.toContain('Cemetery')
    expect(lines(card.container, 'Places')).toEqual([
      'Schuylkill County, Pennsylvania',
      'Luzerne County, Pennsylvania',
      'Pottsville, Schuylkill, Pennsylvania'
    ])
    expect(card.text).toContain('2 more searches wait, each to run only if the search it backs up finds nothing.')
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('leaves out the completed searches and a completed fallback', () => {
    const card = drawn(FLYNN_WITH_PLAN(), { show: 'plan', questionId: 'q_001' })
    expect(card.text).not.toContain('1860, FamilySearch')
    expect(card.text).not.toContain('Vital record')
    expect(card.text).not.toContain('3 more searches wait')
  })

  it('a superseded plan shows nowhere', () => {
    const doc = FLYNN_WITH_PLAN()
    expect(doc.research!.plans!.some((p) => p.status === 'superseded' && p.items[0].jurisdiction === RETIRED_PLAN_PLACE)).toBe(true)
    const card = drawn(doc, { show: 'plan', questionId: 'q_001' })
    expect(card.text).not.toContain(RETIRED_PLAN_PLACE)
    expect(card.text).not.toContain('Military')
  })

  it('the case file still lists every plan, superseded ones included', () => {
    const doc = FLYNN_WITH_PLAN()
    const question = doc.research!.questions!.find((q) => q.id === 'q_001')!
    expect(planItemsOf(doc.research!, question).map((i) => i.id)).toContain('pli_090')
    expect(planItemsOf(doc.research!, question, { activeOnly: true }).map((i) => i.id)).not.toContain('pli_090')
  })

  it('latest on a planned question draws the plan card', () => {
    expect(drawn(FLYNN_WITH_PLAN(), { show: 'latest', questionId: 'q_001' }).title).toBe('Planning the searches')
  })

  it('a question with no active plan says so in one line', () => {
    const card = drawn(FLYNN_WITH_PLAN(), { show: 'plan', questionId: 'q_002' })
    expect(card.text).toContain('No searches are planned for this question.')
    expect(card.text).not.toContain('Searches, in order')
    expect(card.text).not.toContain('Fallbacks')
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('an active plan with nothing left to run says so, and still counts the fallbacks waiting', () => {
    const doc = FLYNN_WITH_PLAN()
    for (const item of doc.research!.plans!.find((p) => p.id === 'pl_002')!.items) {
      if (!item.fallback_for) item.status = 'completed'
    }
    const card = drawn(doc, { show: 'plan', questionId: 'q_001' })
    expect(card.text).toContain('Every planned search has run.')
    expect(card.text).not.toContain('Places')
    expect(card.text).toContain('2 more searches wait')
    for (const item of doc.research!.plans!.find((p) => p.id === 'pl_002')!.items) item.status = 'completed'
    cleanup()
    const none = drawn(doc, { show: 'plan', questionId: 'q_001' })
    expect(none.text).toContain('Every planned search has run.')
    expect(none.text).not.toContain('Fallbacks')
    expect(leftoverIds(none.text)).toEqual([])
  })

  it('one fallback reads in the singular, and one place as Where', () => {
    const doc = FLYNN_WITH_PLAN()
    const plan = doc.research!.plans!.find((p) => p.id === 'pl_002')!
    plan.items = plan.items.filter((i) => ['pli_004', 'pli_010', 'pli_014'].includes(i.id)) as typeof plan.items
    const card = drawn(doc, { show: 'plan', questionId: 'q_001' })
    expect(card.text).toContain('1 more search waits, to run only if the search it backs up finds nothing.')
    expect(lines(card.container, 'Where')).toEqual(['Schuylkill County, Pennsylvania'])
    expect(card.text).not.toContain('more in the case file')
  })

  it('names the next step in words', () => {
    expect(drawn(FLYNN_WITH_PLAN(), { show: 'plan', questionId: 'q_001' }).text).toContain("Search FamilySearch's records.")
  })
})

describe('the registry', () => {
  it('latest follows the question: concluded shows the conclusion, evidence gathered the link card', () => {
    expect(drawn(MCANDREW_DOC(), { show: 'latest' }).title).toBe('The conclusion')
    expect(drawn(FLYNN_DOC(), { show: 'latest', questionId: 'q_002' }).title).toBe('Linking records to people')
  })

  it('every built card draws with no id left in it', () => {
    for (const show of Object.keys(CARDS)) {
      const card = drawn(COMPOUND_DOC(), { show })
      expect(card.title).toBeTruthy()
      expect(leftoverIds(card.text)).toEqual([])
      cleanup()
    }
  })

  it('a step with no card yet draws what latest draws', () => {
    const unbuilt = SHOW_VALUES.filter((show) => show !== 'latest' && show !== 'file' && !Object.hasOwn(CARDS, show))
    expect(unbuilt).toContain('question')
    for (const show of unbuilt) {
      const latest = drawn(FLYNN_DOC(), { show: 'latest', questionId: 'q_002' }).title
      cleanup()
      expect(drawn(FLYNN_DOC(), { show, questionId: 'q_002' }).title).toBe(latest)
      cleanup()
    }
  })

  it('a value that is no step, even an inherited name, follows latest', () => {
    expect(drawn(MCANDREW_DOC(), { show: 'toString' }).title).toBe('The conclusion')
  })

  it('the host height limit caps the card', () => {
    const card = drawn(MCANDREW_DOC(), { show: 'conclusion' }, 320)
    expect((card.container.querySelector('.card') as HTMLElement).style.maxHeight).toBe('320px')
  })
})
