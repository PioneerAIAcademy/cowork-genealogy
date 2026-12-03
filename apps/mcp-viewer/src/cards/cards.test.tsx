import type { Priority, Question, QuestionStatus } from '@genealogy/schema'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { SHOW_VALUES, type ProjectDocument } from '../contract'
import { leftoverIds } from '../rules/id-check'
import { cardView } from './kit/view'
import { CARDS, cardFor, cardKind } from './registry'
import { SearchCard } from './SearchCard'
import { COMPOUND_DOC, FLYNN_DOC, FLYNN_PARENT_CONFLICT, FLYNN_WITH_HYPOTHESES, FLYNN_WITH_CONFLICT, FLYNN_WITH_STATED_CONFLICT, MCANDREW_DOC, RETIRED_SOURCE, RETIRED_VALUE, identityConflict, status } from './test-views'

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
  it('the goal and the subject as a named link, with the question left to the question card', () => {
    const card = drawn(COMPOUND_DOC(), { show: 'setup' })
    expect(card.title).toBe('The research is set up')
    expect(card.text).toContain('Determine the true birthplace')
    expect(card.links).toContainEqual({
      label: 'Elizabeth Mariah Turnbow',
      href: 'https://www.familysearch.org/tree/person/details/KWJ6-RPH'
    })
    expect(card.text).not.toContain('Jasper and Smith counties')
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

describe('the question card', () => {
  const labels = (container: HTMLElement) => [...container.querySelectorAll('dt')].map((dt) => dt.textContent)

  it('the question, why it was chosen, and a timeline named by the label that qualifies it', () => {
    const card = drawn(FLYNN_DOC(), { show: 'question', questionId: 'q_001' })
    expect(card.title).toBe('Choosing the question')
    expect(card.text).toContain('Who were the parents of Patrick Flynn')
    expect(card.text).toContain('4 events, 1845\u20131908')
    // The count alone would read as settled fact: t_001 is a hypothesis timeline,
    // and no case-file page lists these events to click through to.
    expect(card.text).toContain('assuming Thomas Flynn parentage')
    expect(card.text).toContain('Why this one')
    expect(card.text).toContain(FLYNN_DOC().research!.questions![0].rationale)
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('a hypothesis timeline with no label is left off rather than shown as a bare count', () => {
    const doc = FLYNN_DOC()
    const timeline = doc.research!.timelines![0]
    expect(timeline.hypothesis_id).toBeTruthy()
    timeline.label = '   '
    const card = drawn(doc, { show: 'question', questionId: 'q_001' })
    expect(labels(card.container)).not.toContain('Timeline')
    expect(card.text).not.toContain('4 events')
  })

  it('a timeline with no hypothesis behind it still shows, label or not', () => {
    const doc = FLYNN_DOC()
    const timeline = doc.research!.timelines![0]
    timeline.hypothesis_id = null
    timeline.label = '   '
    const card = drawn(doc, { show: 'question', questionId: 'q_001' })
    expect(card.text).toContain('4 events, 1845\u20131908')
  })

  it('an event spanning years reaches the later one, not just its first', () => {
    const doc = FLYNN_DOC()
    doc.research!.timelines![0].events = [
      { ...doc.research!.timelines![0].events[0], date: '1850-1855' }
    ]
    const card = drawn(doc, { show: 'question', questionId: 'q_001' })
    expect(card.text).toContain('1850\u20131855')
  })

  it('the timeline is the first subject that has one, skipping subjects without', () => {
    const doc = FLYNN_DOC()
    const research = doc.research!
    const first = research.timelines![0]
    research.timelines!.push({
      ...first, id: 't_002', person_ids: ['I2'], label: 'The second subject timeline',
      events: [{ ...first.events[0], date: '1700' }]
    })
    // Both subjects have one: the FIRST id in subject_person_ids wins.
    research.project!.subject_person_ids = ['I2', 'I1']
    const both = drawn(doc, { show: 'question', questionId: 'q_001' })
    expect(both.text).toContain('The second subject timeline')
    expect(both.text).not.toContain('assuming Thomas Flynn parentage')
    cleanup()

    // The first id has none: it is skipped rather than ending the search.
    research.project!.subject_person_ids = ['I9', 'I1']
    const skipped = drawn(doc, { show: 'question', questionId: 'q_001' })
    expect(skipped.text).toContain('assuming Thomas Flynn parentage')
    expect(skipped.text).toContain('4 events, 1845\u20131908')
  })

  it('a project with no timeline shows no timeline point', () => {
    const card = drawn(COMPOUND_DOC(), { show: 'question' })
    expect(labels(card.container)).not.toContain('Timeline')
    expect(card.text).not.toContain('events,')
  })

  it('waiting: the current question is not counted, a resolved one never shows, high before low', () => {
    const doc = FLYNN_DOC()
    const questions = doc.research!.questions!
    const extra = (id: string, priority: Priority, status: QuestionStatus, question: string): Question => ({
      ...questions[0], id, priority, status, resolved: null, question
    })
    // q_001 is the current one (high, in_progress); q_002 is resolved.
    questions.push(extra('q_003', 'low', 'open', 'Where is the low-priority burial recorded?'))
    questions.push(extra('q_004', 'high', 'open', 'Where is the high-priority marriage recorded?'))
    questions.push(extra('q_005', 'medium', 'in_progress', 'Where is the medium-priority census entry?'))
    const card = drawn(doc, { show: 'question', questionId: 'q_001' })

    // three waiting, not four: the current question is excluded, and so is the resolved one.
    expect(card.text).toContain('3 other questions waiting')
    expect(card.text).not.toContain('Where was Patrick Flynn in the 1850 census')

    // high sorts before medium; low falls past the two named and is counted instead.
    const high = card.text.indexOf('high-priority marriage')
    const medium = card.text.indexOf('medium-priority census')
    expect(high).toBeGreaterThan(-1)
    expect(medium).toBeGreaterThan(-1)
    expect(high).toBeLessThan(medium)
    expect(card.text).not.toContain('low-priority burial')
    expect(card.text).toContain('And 1 more.')
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('with no question at all, says so instead of drawing a bare title', () => {
    const card = drawn({ research: {}, derived: { folderName: 'stub' } }, { show: 'question' })
    expect(card.title).toBe('No question chosen yet')
    expect(card.text).toContain('has not framed a question yet')
  })
})

describe('the search card', () => {
  const rows = (container: HTMLElement) => [...container.querySelectorAll('.searches li')].map((li) => li.textContent ?? '')
  const URL = 'https://www.ancestry.com/search/?name=Thomas_Hagell'

  /** A website search on q_001's plan (pli_005), as search-external-sites logs one. */
  function website(id: string, performed: string, patch: Record<string, unknown> = {}) {
    return {
      id,
      plan_item_id: 'pli_005',
      performed,
      tool: 'external_site',
      query: {},
      outcome: 'partial',
      results_examined: 0,
      external_site: { site: 'ancestry', url_generated: URL, capture_received: false },
      ...patch
    }
  }

  function withLog(doc: ProjectDocument, ...entries: Array<Record<string, unknown>>): ProjectDocument {
    doc.research!.log = [...(doc.research!.log ?? []), ...(entries as never[])]
    return doc
  }

  it("counts the question's searches, lists the newest in words, and the records kept", () => {
    const card = drawn(COMPOUND_DOC(), { show: 'search' })
    expect(card.title).toBe('Searching')
    expect(card.text).toContain('8 searches: 4 found something, 4 found nothing.')
    expect(rows(card.container)).toHaveLength(6)
    expect(card.text).toContain('And 2 earlier searches in the case file.')
    expect(card.text).toContain('found nothing.')
    expect(card.text).toContain('8 records kept')
    expect(card.text).toContain('6 more in the case file.')
    const named = [...card.container.querySelectorAll('.records li')].map((li) => li.textContent)
    expect(named).toHaveLength(2)
    expect(new Set(named).size).toBe(2)
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('lists the newest searches first and leaves the oldest to the case file', () => {
    const doc = COMPOUND_DOC()
    const log = doc.research!.log!
    const set = (id: string, words: string) => ((log.find((e) => e.id === id) as { query: unknown }).query = { keywords: words })
    set('log_011', 'newest search')
    set('log_003', 'sixth search')
    set('log_002', 'seventh search')
    const listed = rows(drawn(doc, { show: 'search' }).container)
    expect(listed[0]).toContain('newest search')
    expect(listed[5]).toContain('sixth search')
    expect(listed.some((row) => row.includes('seventh search'))).toBe(false)
  })

  it('a website search shows its link', () => {
    const doc = withLog(COMPOUND_DOC(), website('log_090', '2026-10-09T19:10:00.000Z', { outcome: 'positive' }))
    const card = drawn(doc, { show: 'search' })
    expect(card.links).toContainEqual({ label: 'Open the search', href: URL })
    expect(rows(card.container)[0]).toMatch(/^Another website: ancestry/i)
    expect(rows(card.container)[0]).toContain('found what it looked for')
  })

  it('an open hand-off is listed first with its link, waiting for you rather than found', () => {
    const doc = withLog(COMPOUND_DOC(), website('log_000', '2026-10-09T18:00:00.000Z'))
    doc.derived = { ...doc.derived, awaitingUser: [{ logId: 'log_000', site: 'ancestry', urlGenerated: URL, planItemId: 'pli_005' }] }
    const card = drawn(doc, { show: 'search' })
    const listed = rows(card.container)
    expect(listed).toHaveLength(7)
    // First, so a tight card cuts it last, though it is the oldest search.
    expect(listed[0]).toMatch(/^Another website/)
    const handOff = listed[0]
    expect(handOff).toContain('waiting for you')
    expect(handOff).not.toContain('found something')
    expect(card.links).toContainEqual({ label: 'Open the search', href: URL })
    expect(card.text).toContain('9 searches: 4 found something, 4 found nothing, 1 waiting for you.')
    expect(card.text).toContain('And 2 earlier searches in the case file.')
  })

  it('six open hand-offs still leave the newest searches their rows', () => {
    const handOffs = [0, 1, 2, 3, 4, 5].map((n) =>
      website(`log_08${n}`, `2026-10-09T18:00:0${n}.000Z`, { external_site: { site: 'ancestry', url_generated: `${URL}&n=${n}`, capture_received: false } })
    )
    const doc = withLog(COMPOUND_DOC(), ...handOffs)
    ;(doc.research!.log!.find((e) => e.id === 'log_011') as { query: unknown }).query = { keywords: 'newest search' }
    doc.derived = {
      ...doc.derived,
      awaitingUser: handOffs.map((h) => ({ logId: h.id, site: 'ancestry', urlGenerated: `${URL}&n=${h.id.slice(-1)}`, planItemId: 'pli_005' }))
    }
    const card = drawn(doc, { show: 'search' })
    const listed = rows(card.container)
    expect(listed.filter((row) => row.includes('waiting for you'))).toHaveLength(6)
    expect(listed.some((row) => row.includes('newest search'))).toBe(true)
    expect(card.text).toContain('And 2 earlier searches in the case file.')
  })

  it("an open hand-off on another question's plan is left to that question's card", () => {
    const doc = withLog(COMPOUND_DOC(), website('log_000', '2026-10-09T18:00:00.000Z', { plan_item_id: 'pli_200' }))
    doc.research!.plans = [...(doc.research!.plans ?? []), { id: 'plan_900', question_id: 'q_002', items: [{ id: 'pli_200' }] } as never]
    doc.derived = { ...doc.derived, awaitingUser: [{ logId: 'log_000', site: 'ancestry', urlGenerated: URL, planItemId: 'pli_200' }] }
    const card = drawn(doc, { show: 'search' })
    expect(card.links.filter((l) => l.label === 'Open the search')).toEqual([])
    expect(card.text).not.toContain('waiting for you')
  })

  it('an open hand-off logged on no plan item is listed too', () => {
    const doc = withLog(COMPOUND_DOC(), website('log_000', '2026-10-09T18:00:00.000Z', { plan_item_id: null }))
    doc.derived = { ...doc.derived, awaitingUser: [{ logId: 'log_000', site: 'ancestry', urlGenerated: URL }] }
    expect(drawn(doc, { show: 'search' }).links).toContainEqual({ label: 'Open the search', href: URL })
  })

  it('a website search whose URL is not a web address draws no link', () => {
    const doc = withLog(
      COMPOUND_DOC(),
      website('log_090', '2026-10-09T19:10:00.000Z', {
        outcome: 'positive',
        external_site: { site: 'ancestry', url_generated: 'javascript:alert(1)', capture_received: true }
      })
    )
    expect(drawn(doc, { show: 'search' }).links.filter((l) => l.label === 'Open the search')).toEqual([])
  })

  it('an open hand-off on a plan item no plan has any more is listed too', () => {
    const doc = withLog(COMPOUND_DOC(), website('log_000', '2026-10-09T18:00:00.000Z', { plan_item_id: 'pli_099' }))
    doc.derived = { ...doc.derived, awaitingUser: [{ logId: 'log_000', site: 'ancestry', urlGenerated: URL, planItemId: 'pli_099' }] }
    expect(drawn(doc, { show: 'search' }).links).toContainEqual({ label: 'Open the search', href: URL })
  })

  it("a closed hand-off is one row, the closing entry's, and found nothing", () => {
    const doc = withLog(
      COMPOUND_DOC(),
      website('log_090', '2026-10-09T19:10:00.000Z'),
      website('log_091', '2026-10-09T19:20:00.000Z', { plan_item_id: null, outcome: 'error' })
    )
    const card = drawn(doc, { show: 'search' })
    const sites = rows(card.container).filter((row) => row.startsWith('Another website'))
    expect(sites).toHaveLength(1)
    expect(sites[0]).toContain('did not run')
    expect(card.text).toContain('9 searches: 4 found something, 4 found nothing, 1 did not run.')
  })

  it("an upload closes a hand-off too: one row, the upload's", () => {
    const doc = withLog(
      COMPOUND_DOC(),
      website('log_090', '2026-10-09T19:10:00.000Z'),
      website('log_091', '2026-10-09T19:20:00.000Z', {
        plan_item_id: null,
        outcome: 'negative',
        external_site: { site: 'ancestry', url_generated: URL, capture_received: true }
      })
    )
    const sites = rows(drawn(doc, { show: 'search' }).container).filter((row) => row.startsWith('Another website'))
    expect(sites).toHaveLength(1)
    expect(sites[0]).toContain('found nothing')
  })

  it('only a later entry closes a hand-off: a capture after "no access" keeps its row', () => {
    const doc = withLog(
      COMPOUND_DOC(),
      website('log_090', '2026-10-09T19:10:00.000Z', { outcome: 'error' }),
      website('log_091', '2026-10-09T19:20:00.000Z', { external_site: { site: 'ancestry', url_generated: URL, capture_received: true } })
    )
    const card = drawn(doc, { show: 'search' })
    const sites = rows(card.container).filter((row) => row.startsWith('Another website'))
    expect(sites).toHaveLength(2)
    expect(card.text).toContain('10 searches: 5 found something, 4 found nothing, 1 did not run.')
  })

  it('at the same time, lists the later-logged search first', () => {
    const doc = withLog(
      COMPOUND_DOC(),
      { ...website('log_090', '2026-10-09T19:40:00Z', { outcome: 'positive' }), query: { keywords: 'logged first' } },
      { ...website('log_091', '2026-10-09T19:40:00Z', { outcome: 'positive' }), query: { keywords: 'logged second' } }
    )
    const listed = rows(drawn(doc, { show: 'search' }).container)
    expect(listed[0]).toContain('logged second')
    expect(listed[1]).toContain('logged first')
  })

  it("an open hand-off newer than the question's searches does not take the results button", () => {
    const seen: string[] = []
    const doc = withLog(COMPOUND_DOC(), website('log_090', '2026-10-09T19:30:00.000Z', { plan_item_id: null }))
    doc.derived = { ...doc.derived, awaitingUser: [{ logId: 'log_090', site: 'ancestry', urlGenerated: URL }] }
    const { container } = render(<SearchCard view={cardView(doc, { show: 'search' })} onSeeResults={(id) => seen.push(id)} />)
    ;(container.querySelector('button') as HTMLButtonElement).click()
    expect(seen).toEqual(['log_011'])
  })

  it("an open hand-off on the question's plan does not take the results button either", () => {
    const seen: string[] = []
    const doc = withLog(COMPOUND_DOC(), website('log_090', '2026-10-09T19:30:00.000Z'))
    doc.derived = { ...doc.derived, awaitingUser: [{ logId: 'log_090', site: 'ancestry', urlGenerated: URL, planItemId: 'pli_005' }] }
    const { container } = render(<SearchCard view={cardView(doc, { show: 'search' })} onSeeResults={(id) => seen.push(id)} />)
    ;(container.querySelector('button') as HTMLButtonElement).click()
    expect(seen).toEqual(['log_011'])
  })

  it('the results button opens the newest search by time, whatever the timestamp format', () => {
    const seen: string[] = []
    const doc = withLog(
      COMPOUND_DOC(),
      website('log_090', '2026-10-09T19:40:00.500Z', { outcome: 'positive', results_ref: 'results/log_090.json' }),
      website('log_091', '2026-10-09T19:40:00Z', { outcome: 'positive', results_ref: 'results/log_091.json' })
    )
    const { container } = render(<SearchCard view={cardView(doc, { show: 'search' })} onSeeResults={(id) => seen.push(id)} />)
    ;(container.querySelector('button') as HTMLButtonElement).click()
    expect(seen).toEqual(['log_090'])
  })

  it('shows a query as written: a wildcard is not markup', () => {
    const doc = COMPOUND_DOC()
    ;(doc.research!.log!.find((e) => e.id === 'log_011') as { query: unknown }).query = { keywords: '*Hagell* +Thomas' }
    expect(rows(drawn(doc, { show: 'search' }).container)[0]).toContain('*Hagell* +Thomas')
  })

  it('orders by the time, whatever the timestamp format', () => {
    const doc = withLog(
      COMPOUND_DOC(),
      { ...website('log_090', '2026-10-09T19:40:00.500Z', { outcome: 'positive' }), query: { keywords: 'later' } },
      { ...website('log_091', '2026-10-09T19:40:00Z', { outcome: 'positive' }), query: { keywords: 'earlier' } }
    )
    const listed = rows(drawn(doc, { show: 'search' }).container)
    expect(listed[0]).toContain('later')
    expect(listed[1]).toContain('earlier')
  })

  it('a logId input lists that search, and offers its results only when it has them', () => {
    const seen: string[] = []
    const doc = COMPOUND_DOC()
    Object.assign(doc.research!.log!.find((e) => e.id === 'log_002')!, {
      query: { keywords: 'the named search' },
      notes: 'This is the note of the named search. And a second sentence.'
    })
    const view = cardView(doc, { show: 'search', logId: 'log_002' })
    const { container, rerender } = render(<SearchCard view={view} onSeeResults={(id) => seen.push(id)} />)
    const namedRow = container.querySelector('.searches li.named')?.textContent ?? ''
    expect(namedRow).toContain('the named search')
    expect(namedRow).toContain('the note of the named search.')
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

describe('the assess card', () => {
  const labels = (c: HTMLElement) => [...c.querySelectorAll('dt')].map((dt) => dt.textContent)
  /** Clone FLYNN and put a stop on q_002, whose plan is completed. */
  const withStop = (stop: Record<string, unknown>) => {
    const doc = FLYNN_DOC()
    const q = doc.research!.questions!.find((x) => x.id === 'q_002')!
    q.search_stop = { ...q.search_stop, ...stop } as typeof q.search_stop
    return doc
  }

  it('declared: the stop in words and its criteria, first three then a count', () => {
    const card = drawn(FLYNN_DOC(), { show: 'assess', questionId: 'q_002' })
    expect(card.title).toBe('Checking the search is exhaustive')
    expect(card.text).toContain('Declared exhaustive: the question is answered')
    // FLYNN's stop_criteria keys are in schema order (93 of 96 committed
    // documents are); COMPOUND's are alphabetical. Both must read alike.
    const shown = [...card.container.querySelectorAll('.stop-criteria li strong')].map((e) => e.textContent)
    expect(shown).toEqual(['Could anything change the answer', 'Conflicts', 'Fits the goal'])
    expect(card.text).toContain('4 more in the case file.')
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('the criteria are in schema order, not the order the agent serialized them', () => {
    // COMPOUND's stop_criteria keys are alphabetical, so raw Object.entries order
    // would lead with Conflicts. FLYNN's are schema order. Both must read alike.
    const card = drawn(COMPOUND_DOC(), { show: 'assess' })
    const shown = [...card.container.querySelectorAll('.stop-criteria li strong')].map((e) => e.textContent)
    // Doubt first: all seven keys are schema-required, so in schema order the
    // two that carry a reason to doubt the stop would never survive the cap.
    expect(shown).toEqual(['Could anything change the answer', 'Conflicts', 'Fits the goal'])
  })

  it('declined with a high risk: the emphasis and the text', () => {
    const card = drawn(withStop({ stopped_because: 'resources_spent', justification: 'Overturn risk: high - the 1870 census is unsearched.' }), { show: 'assess', questionId: 'q_002' })
    expect(card.text).toContain('the choice is yours')
    expect(card.text).toContain('Could change the answer:')
    expect(card.text).toContain('the 1870 census is unsearched')
  })

  it('declined with a low risk keeps its reasoning, not just the one sentence', () => {
    const card = drawn(withStop({ stopped_because: 'resources_spent', justification: 'Overturn risk: low - exactly five baptism records, a complete enumeration.' }), { show: 'assess', questionId: 'q_002' })
    expect(card.text).toContain('Unlikely to change the answer.')
    expect(card.text).toContain('exactly five baptism records, a complete enumeration')
  })

  it('an unanchored low is not claimed as a verdict, but its text still shows', () => {
    const j = 'Wrapped up at the researcher request. Overturn risk: low, the parish register is a complete enumeration.'
    const card = drawn(withStop({ stopped_because: 'resources_spent', justification: j }), { show: 'assess', questionId: 'q_002' })
    expect(card.text).not.toContain('Unlikely to change the answer')
    expect(card.text).toContain('the parish register is a complete enumeration')
  })

  it('declined with no recorded risk shows the justification itself', () => {
    const card = drawn(withStop({ stopped_because: 'resources_spent', justification: 'Wrapped up at the researcher request with two items unrun.' }), { show: 'assess', questionId: 'q_002' })
    expect(card.text).toContain('Wrapped up at the researcher request')
    expect(card.text).not.toContain('Could change the answer')
    expect(card.text).not.toContain('Unlikely to change the answer')
  })

  it('blocked by a conflict reads as its own verdict, never as the declined choice', () => {
    const card = drawn(withStop({ stopped_because: 'blocked_by_conflict', justification: 'Two records name different fathers.' }), { show: 'assess', questionId: 'q_002' })
    expect(card.text).toContain('a conflict blocks a confident answer')
    expect(card.text).not.toContain('the choice is yours')
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('a conflict-blocked stop shows its justification, never the decline wording', () => {
    const card = drawn(
      withStop({ stopped_because: 'blocked_by_conflict', justification: 'Overturn risk: high - two records name different fathers.' }),
      { show: 'assess', questionId: 'q_002' }
    )
    expect(card.text).toContain('two records name different fathers')
    expect(card.text).not.toContain('Could change the answer')
  })

  it('no stop yet: the active plan open searches, not every plan', () => {
    const card = drawn(FLYNN_DOC(), { show: 'assess', questionId: 'q_001' })
    expect(card.text).toContain('Not yet exhaustive')
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('a stop and open searches together show both', () => {
    const doc = withStop({ stopped_because: 'resources_spent', justification: 'Wrapped up.' })
    const plans = doc.research!.plans!
    const active = plans.find((p) => p.id === 'pl_001')!
    active.status = 'active'
    active.items[0].status = 'planned'
    const card = drawn(doc, { show: 'assess', questionId: 'q_002' })
    expect(card.text).toContain('the choice is yours')
    expect(card.text).toContain('Searching more: 1 planned search open.')
  })

  it('not reached: names the first three leads and counts the rest', () => {
    const lead = (n: number) => ({
      kind: n === 1 ? 'paywalled' : 'nil_search',
      description: `Lead number ${n} description.`,
      log_entry_id: null,
      wiki_title: n === 1 ? 'Schuylkill County' : null
    })
    const doc = withStop({
      stopped_because: 'question_answered',
      not_reached: [1, 2, 3, 4, 5].map(lead)
    })
    const card = drawn(doc, { show: 'assess', questionId: 'q_002' })
    expect(card.text).toContain('Lead number 1 description.')
    expect(card.text).toContain('Lead number 3 description.')
    expect(card.text).not.toContain('Lead number 4 description.')
    expect(card.text).toContain('2 more in the case file.')
    // the kind, the wiki title and the "Needs you" tag all ride along
    expect(card.text).toContain('Behind a paywall')
    expect(card.text).toContain('Needs you')
    expect(card.text).toContain('FamilySearch Wiki: Schuylkill County')
    expect(leftoverIds(card.text)).toEqual([])
  })

  it('a superseded plan contributes nothing: its item shows nowhere', () => {
    const doc = FLYNN_DOC()
    const plans = doc.research!.plans!
    const active = plans.find((p) => p.id === 'pl_002')!
    plans.push({
      ...active, id: 'pl_099', status: 'superseded',
      items: [{ ...active.items[0], id: 'pli_099', status: 'planned', repository: 'Nowhere Archive', rationale: 'A retired rationale that must not appear.' }]
    })
    const card = drawn(doc, { show: 'assess', questionId: 'q_001' })
    expect(card.text).not.toContain('Nowhere Archive')
    expect(card.text).not.toContain('A retired rationale that must not appear')
    // the count must not include it either: pl_002 alone has 1 open item
    expect(card.text).toContain('Not yet exhaustive: 1 planned search open.')
    expect(card.text).not.toContain('2 planned searches')
  })

  it('with no question at all, says so instead of drawing a bare title', () => {
    const card = drawn({ research: {}, derived: { folderName: 'stub' } }, { show: 'assess' })
    expect(card.title).toBe('No question to check yet')
    expect(labels(card.container)).toEqual(['The search'])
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

describe('the conflict card', () => {
  const point = (container: HTMLElement, label: string) => {
    const found = [...container.querySelectorAll('.point')].find((p) => p.querySelector('dt')?.textContent === label)
    return found ? (found.querySelector('dd')?.textContent ?? '').replace(/\s+/g, ' ').trim() : null
  }
  const columns = (container: HTMLElement) => [...container.querySelectorAll('.side-by-side .file-card')].map((c) => (c.textContent ?? '').replace(/\s+/g, ' ').trim())
  const card = (doc: ProjectDocument, questionId = 'q_001') => drawn(doc, { show: 'conflict', questionId })

  it('an unresolved fact conflict sets its records side by side and says it is not settled', () => {
    const drawnCard = card(FLYNN_WITH_CONFLICT({ status: 'unresolved', preferred_assertion_id: null, resolution_rationale: null }))
    expect(drawnCard.title).toBe('Weighing the records that disagree')
    expect(point(drawnCard.container, 'What disagrees')).toContain("Patrick Flynn's birthplace")
    expect(columns(drawnCard.container)).toEqual([
      'age 5, ~1845, Ireland (1850 U.S. Federal Census)',
      'age 15, ~1845, Ireland (1860 U.S. Federal Census)',
      'Born 1845, Pennsylvania (Pennsylvania Death Certificates)'
    ])
    expect(point(drawnCard.container, 'Settled')).toBe('Not settled yet.')
    expect(point(drawnCard.container, 'Weighed so far')).toContain('The census records are contemporary')
    expect(point(drawnCard.container, 'Preferred')).toBeNull()
    expect(leftoverIds(drawnCard.text)).toEqual([])
  })

  it('a competitor resolve names the preferred value and its record, then why', () => {
    const drawnCard = card(FLYNN_WITH_CONFLICT({ resolution_kind: 'competitor', preferred_assertion_id: 'a_012' }))
    expect(point(drawnCard.container, 'Preferred')).toBe('Born 1845, Pennsylvania (Pennsylvania Death Certificates)')
    expect(point(drawnCard.container, 'Why')).toContain('Ireland is accepted as the birthplace.')
    expect(leftoverIds(drawnCard.text)).toEqual([])
  })

  it('a synthesis resolve shows the resolved value and no preferred line', () => {
    const drawnCard = card(
      FLYNN_WITH_CONFLICT({ resolution_kind: 'synthesis', preferred_assertion_id: null, resolved_value: 'Ireland, about 1845, per both censuses' })
    )
    expect(point(drawnCard.container, 'Settled as')).toBe('Ireland, about 1845, per both censuses')
    expect(point(drawnCard.container, 'Preferred')).toBeNull()
    expect(drawnCard.text).not.toMatch(/Preferred\s*(Why|Next|$)/)
    expect(leftoverIds(drawnCard.text)).toEqual([])
  })

  it("a tree resolve says the tree's value stands", () => {
    const drawnCard = card(FLYNN_WITH_CONFLICT({ resolution_kind: 'tree', preferred_assertion_id: null }))
    expect(point(drawnCard.container, 'Settled')).toBe("The tree's existing value stands against these records.")
    expect(point(drawnCard.container, 'Preferred')).toBeNull()
  })

  it('a resolve from before resolution_kind shows the preferred value when set, and no preferred line when not', () => {
    expect(point(card(FLYNN_WITH_CONFLICT()).container, 'Preferred')).toBe('age 5, ~1845, Ireland (1850 U.S. Federal Census)')
    cleanup()
    const bare = card(FLYNN_WITH_CONFLICT({ preferred_assertion_id: null }))
    expect(point(bare.container, 'Preferred')).toBeNull()
    expect(point(bare.container, 'Why')).toContain('Ireland is accepted as the birthplace.')
  })

  it('a moot conflict says it no longer matters, with no preferred line', () => {
    const drawnCard = card(FLYNN_WITH_CONFLICT({ status: 'moot' }))
    expect(point(drawnCard.container, 'Settled')).toBe('Moot: it no longer matters to this question.')
    expect(point(drawnCard.container, 'Preferred')).toBeNull()
  })

  it('the rationale falls back to the weighing when empty', () => {
    const drawnCard = card(FLYNN_WITH_CONFLICT({ resolution_rationale: '' }))
    expect(point(drawnCard.container, 'Why')).toContain('The census records are contemporary')
  })

  it('a retired competing or preferred assertion shows nowhere', () => {
    const doc = FLYNN_WITH_CONFLICT({ resolution_kind: 'competitor', preferred_assertion_id: 'a_091' })
    expect(doc.research!.conflicts![0].competing_assertion_ids).toContain('a_091')
    const drawnCard = card(doc)
    expect(drawnCard.text).not.toContain(RETIRED_VALUE)
    expect(columns(drawnCard.container)).toHaveLength(3)
    expect(point(drawnCard.container, 'Preferred')).toBeNull()
    expect(leftoverIds(drawnCard.text)).toEqual([])
  })

  it('an identity conflict with one assertion shows its question and its one record, with no columns', () => {
    const doc = FLYNN_WITH_CONFLICT()
    doc.research!.conflicts!.push(identityConflict())
    const drawnCard = card(doc)
    expect(point(drawnCard.container, 'The question it raises')).toBe(
      'Is the Patrick Flynn in the 1860 census the same man as the one born about 1845?'
    )
    expect(point(drawnCard.container, 'The records')).toBe('1860 U.S. Federal Census')
    expect(columns(drawnCard.container)).toEqual([])
    expect(leftoverIds(drawnCard.text)).toEqual([])
  })

  it('a record with no link it can name falls back to its case-file title, never an empty name', () => {
    const doc = FLYNN_WITH_CONFLICT()
    doc.research!.conflicts!.push(identityConflict())
    const census = doc.research!.sources!.find((s) => s.id === 'src_003')!
    Object.assign(census, { url: null, citation_detail: { what: 'Patrick in the 1860 census, Schuylkill County' } })
    const drawnCard = card(doc)
    expect(point(drawnCard.container, 'The records')).toBe('Patrick in the 1860 census, Schuylkill County')
    expect(drawnCard.text).not.toContain('()')
    expect(leftoverIds(drawnCard.text)).toEqual([])
  })

  it('an id an agent wrote into a value or a record title reads as words, not an id', () => {
    const doc = FLYNN_WITH_CONFLICT({ resolution_kind: 'competitor', preferred_assertion_id: 'a_012' })
    doc.research!.assertions!.find((a) => a.id === 'a_012')!.value = 'Born 1845, Pennsylvania (rejected, c_001 resolved)'
    const ancestry = doc.research!.sources!.find((s) => s.id === 'src_002')!
    Object.assign(ancestry, { citation_detail: { what: 'Copy of the census entry behind c_001' } })
    doc.research!.assertions!.find((a) => a.id === 'a_002')!.source_id = 'src_002'
    const drawnCard = card(doc)
    expect(drawnCard.text).toContain('Born 1845, Pennsylvania')
    expect(leftoverIds(drawnCard.text)).toEqual([])
  })

  it('unresolved first, then resolved, then moot; the rest are counted', () => {
    const doc = FLYNN_WITH_CONFLICT()
    doc.research!.conflicts!.unshift(identityConflict({ id: 'c_003', status: 'moot', identity_question: 'A moot question.' }))
    doc.research!.conflicts!.push(identityConflict())
    const drawnCard = card(doc)
    expect(point(drawnCard.container, 'The question it raises')).toContain('same man as the one born about 1845')
    expect(point(drawnCard.container, 'More')).toBe('2 more conflicts in the case file.')
    expect(drawnCard.text).not.toContain('A moot question.')
    cleanup()
    doc.research!.conflicts!.find((c) => c.id === 'c_002')!.status = 'resolved'
    doc.research!.conflicts!.find((c) => c.id === 'c_001')!.status = 'unresolved'
    const again = card(doc)
    expect(point(again.container, 'What disagrees')).toContain("Patrick Flynn's birthplace")
  })

  it('counts the open ones among the rest', () => {
    const doc = FLYNN_WITH_CONFLICT({ status: 'unresolved' })
    doc.research!.conflicts!.push(identityConflict(), identityConflict({ id: 'c_004', status: 'resolved' }))
    expect(point(card(doc).container, 'More')).toBe('2 more conflicts in the case file, 1 not settled.')
  })

  it('counts the disagreements no conflict names yet', () => {
    const doc = FLYNN_WITH_CONFLICT()
    const disagreement = { personId: 'I1', fact: 'birth place', assertionIds: ['a_002', 'a_012'] }
    doc.derived!.questions = [status('q_001', 'evidence-gathered', { unregisteredDisagreements: [disagreement, disagreement] }), status('q_002', 'critiqued')]
    expect(point(card(doc).container, 'Not recorded yet')).toBe('2 disagreements between linked records are not recorded as conflicts yet.')
  })

  it('a question with no conflict says so in one line', () => {
    const doc = FLYNN_WITH_CONFLICT()
    doc.research!.conflicts = []
    const drawnCard = card(doc)
    expect(point(drawnCard.container, 'Conflicts')).toBe('No conflicts recorded for this question.')
    expect(drawnCard.text).not.toContain('Settled')
    expect(leftoverIds(drawnCard.text)).toEqual([])
  })

  it('names the next step in words', () => {
    expect(card(FLYNN_WITH_CONFLICT()).text).toContain('Weigh the evidence that disagrees.')
  })
})

describe('the registry', () => {
  it('latest follows the question: concluded shows the conclusion, evidence gathered the link card', () => {
    expect(drawn(MCANDREW_DOC(), { show: 'latest' }).title).toBe('The conclusion')
    expect(drawn(FLYNN_DOC(), { show: 'latest', questionId: 'q_002' }).title).toBe('Linking records to people')
    const framed = FLYNN_DOC()
    framed.derived!.questions = [status('q_001', 'framed')]
    expect(drawn(framed, { show: 'latest', questionId: 'q_001' }).title).toBe('Choosing the question')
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
    expect(unbuilt).not.toContain('question')
    expect(unbuilt.length).toBeGreaterThan(0)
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
