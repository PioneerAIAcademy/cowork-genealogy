import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { cardView } from '../src/cards/kit/view'
import { CARDS, cardFor, cardKind } from '../src/cards/registry'
import { ConclusionCard } from '../src/cards/ConclusionCard'
import type { ProjectDocument } from '../src/contract'
import { leftoverIds } from '../src/rules/id-check'
import { Prose } from '../src/rules/Prose'
import { McpAppResearchTransport } from '../src/transport/McpAppResearchTransport'
import { FileContext, type FileView } from '../src/file/FileContext'
import { LogPage } from '../src/file/LogPage'
import type { PaneTarget } from '../src/file/model'
import { Pane } from '../src/file/Panes'
import { SourcesPage } from '../src/file/SourcesPage'
import { CasePage } from '../src/file/CasePage'
import { compareFindings, compareLine, type CompareView } from '../src/file/compare-model'
import { ComparePage } from '../src/file/ComparePage'
import { PeoplePage } from '../src/file/PeoplePage'
import { buildRuleIndex } from '../src/rules/rule-index'
import type { RuleIndex } from '../src/rules/rule-index'

// `make mcp-viewer-sweep`: the page over every committed end state, as
// packages/engine/mcp-server/dev/sweep-stage.ts dumped them into $SWEEP_DIR.

const PID_IN_TEXT = /(?<![\w-])(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{4}(?:-[A-Z0-9]{3,4})+(?![\w-])/g
const URL = /https?:\/\/[^\s<>]+|\]\([^)]*\)/g
const REVIEWED = ['compound-objective-fully-covered', 'compound-objective-part-unframed']
const CRAFT_ONLY = 'flynn-prior-craft-verdict'
/** Compare on real data: each named assertion must be found, on that person, with that tag. */
const COMPARE_EXPECTED = [
  { project: 'hannah-earnest-children--run-2026-07-22_19-18-50', personId: 'PQQT-5G1', assertionId: 'a_137', tag: 'already', why: 'a Darlaston birth with United Kingdom added' },
  { project: 'hannah-earnest-children--run-2026-07-22_19-18-50', personId: 'GN29-3TT', assertionId: 'a_148', tag: 'new', why: 'the tube trade occupation' }
]

/**
 * The link card on real data: each named question must read so, with nothing else asked of it.
 * No committed end state has rejected_links since joao-sousa-death run-2026-11-09_20-41-44 was
 * deleted under issue #4899, so this checks the namesakes half of the Ruled out line only.
 */
const LINK_EXPECTED = [
  {
    project: 'joao-sousa-death--run-2026-12-01_10-09-41',
    questionId: 'q_001',
    text: /Ruled out\s*5 namesakes\./,
    why: 'namesakes on the subject, with no rejected link'
  }
]

interface Staged {
  name: string
  document: ProjectDocument
}

function staged(): Staged[] {
  const dir = process.env.SWEEP_DIR
  if (!dir || !existsSync(join(dir, 'count.txt'))) throw new Error('No staged projects: run make mcp-viewer-sweep.')
  const expected = Number(readFileSync(join(dir, 'count.txt'), 'utf-8'))
  const files = readdirSync(join(dir, 'docs')).filter((f) => f.endsWith('.json'))
  if (!(expected > 0) || files.length !== expected) {
    throw new Error(`Staged ${expected} projects but found ${files.length} documents.`)
  }
  return files.sort().map((f) => ({
    name: f.slice(0, -'.json'.length),
    document: JSON.parse(readFileSync(join(dir, 'docs', f), 'utf-8')) as ProjectDocument
  }))
}

function texts(document: ProjectDocument): string[] {
  const research = document.research ?? {}
  const out: string[] = []
  for (const ps of research.proof_summaries ?? []) if (typeof ps?.narrative_markdown === 'string') out.push(ps.narrative_markdown)
  for (const pe of research.person_evidence ?? []) if (typeof pe?.rationale === 'string') out.push(pe.rationale)
  return out
}

function knownPids(text: string, index: RuleIndex): string[] {
  const prose = text.replace(URL, ' ')
  return [...new Set([...prose.matchAll(PID_IN_TEXT)].map((m) => m[0]))].filter(
    (pid) => index.pidToPerson.has(pid) || index.records.has(pid)
  )
}

it('every card and every narrative renders with no id left, every known pid linked, and the reviewer where the fixtures say', () => {
  const host = document.createElement('div')
  const problems: string[] = []
  const render = (element: React.ReactElement) => {
    host.innerHTML = renderToStaticMarkup(element)
    return {
      text: (host.textContent ?? '').replace(/\s+/g, ' '),
      hrefs: [...host.querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '')
    }
  }
  const check = (where: string, text: string) => {
    for (const hit of leftoverIds(text)) {
      const token = hit.slice(hit.indexOf(': ') + 2)
      const at = text.indexOf(token)
      problems.push(`${where}: ${hit} | …${text.slice(Math.max(0, at - 60), at + token.length + 30)}…`)
    }
  }

  const states = staged()
  let narratives = 0
  let cards = 0
  for (const { name, document } of states) {
    const base = cardView(document, {})
    for (const text of texts(document)) {
      narratives++
      const shown = render(<Prose text={text} index={base.index} />)
      check(name, shown.text)
      for (const pid of knownPids(text, base.index)) {
        if (!shown.hrefs.some((h) => h.endsWith(pid))) problems.push(`${name}: known ${pid} not linked`)
      }
    }
    const questionIds = (document.research?.questions ?? []).map((q) => q?.id).filter((id) => typeof id === 'string')
    for (const questionId of [undefined, ...questionIds]) {
      for (const show of [...Object.keys(CARDS), 'latest']) {
        const where = `${name} ${show}${questionId ? ` ${questionId}` : ''}`
        cards++
        try {
          const view = cardView(document, { show, questionId })
          const Card = cardFor(cardKind(show, view))
          check(where, render(<Card view={view} />).text)
        } catch (error) {
          problems.push(`${where}: threw ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    const conclusion = render(
      (() => {
        const view = cardView(document, { show: 'conclusion' })
        return <ConclusionCard view={view} />
      })()
    ).text
    if (REVIEWED.includes(name) && !conclusion.includes("A reviewer's verdict")) problems.push(`${name}: no reviewer shown`)
    if (name === CRAFT_ONLY && conclusion.includes("A reviewer's verdict")) problems.push(`${name}: a craft read shown as the verdict`)
  }

  console.log(`projects ${states.length}, narratives ${narratives}, cards ${cards}, problems ${problems.length}`)
  if (process.env.SWEEP_OUT) writeFileSync(process.env.SWEEP_OUT, problems.join('\n'), 'utf-8')
  expect(problems.length, problems.slice(0, 40).join('\n')).toBe(0)
})

it('the link card reads as expected on the named end states', () => {
  const host = document.createElement('div')
  const states = staged()
  const problems: string[] = []
  for (const want of LINK_EXPECTED) {
    const state = states.find((s) => s.name === want.project)
    if (!state) {
      problems.push(`${want.project}: not staged`)
      continue
    }
    const view = cardView(state.document, { show: 'link', questionId: want.questionId })
    const Card = cardFor(cardKind('link', view))
    host.innerHTML = renderToStaticMarkup(<Card view={view} />)
    const text = (host.textContent ?? '').replace(/\s+/g, ' ')
    if (!want.text.test(text)) problems.push(`${want.project} ${want.questionId}: no ${want.text} (${want.why}) | ${text.slice(0, 300)}`)
  }
  let named = 0
  for (const { name, document } of states) {
    for (const question of document.research?.questions ?? []) {
      const view = cardView(document, { show: 'link', questionId: question.id })
      const Card = cardFor(cardKind('link', view))
      host.innerHTML = renderToStaticMarkup(<Card view={view} />)
      for (const li of host.querySelectorAll('ul.people li')) {
        named++
        const line = (li.textContent ?? '').trim()
        if (!line || line.startsWith(':')) problems.push(`${name} ${question.id}: a linked person with no name | ${line}`)
      }
    }
  }
  console.log(`link card: ${named} linked-person lines`)
  expect(problems, problems.slice(0, 40).join('\n')).toEqual([])
})

it('the new case file draws its pages and every pane with no id left, for every project', () => {
  const host = document.createElement('div')
  const problems: string[] = []
  let drawn = 0
  const draw = (where: string, view: FileView, body: React.ReactElement) => {
    drawn++
    try {
      host.innerHTML = renderToStaticMarkup(<FileContext.Provider value={view}>{body}</FileContext.Provider>)
    } catch (error) {
      problems.push(`${where}: threw ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    const text = (host.textContent ?? '').replace(/\s+/g, ' ')
    for (const hit of leftoverIds(text)) {
      const token = hit.slice(hit.indexOf(': ') + 2)
      const at = text.indexOf(token)
      problems.push(`${where}: ${hit} | …${text.slice(Math.max(0, at - 60), at + token.length + 30)}…`)
    }
  }
  const compareRuns: Array<{ name: string; compare: CompareView }> = []
  for (const { name, document: doc } of staged()) {
    const research = doc.research ?? {}
    const transport = new McpAppResearchTransport({ read: async () => ({ found: false }) })
    const base: FileView = {
      research,
      tree: doc.tree,
      startingTree: doc.startingTree,
      collections: doc.collections,
      derived: doc.derived ?? {},
      index: buildRuleIndex({ research, tree: doc.tree }),
      transport,
      pane: null,
      focus: null,
      open: () => {},
      close: () => {}
    }
    draw(`${name} sources`, base, <SourcesPage />)
    for (const question of research.questions ?? []) {
      draw(`${name} case ${question.id}`, { ...base, focus: { questionId: question.id } }, <CasePage />)
    }
    if ((research.questions ?? []).length === 0) draw(`${name} case`, base, <CasePage />)
    const caseText = (questionId: string | undefined) => {
      host.innerHTML = renderToStaticMarkup(
        <FileContext.Provider value={{ ...base, focus: questionId ? { questionId } : null }}>
          <CasePage />
        </FileContext.Provider>
      )
      return host.textContent ?? ''
    }
    if (REVIEWED.includes(name) && !/Verdict: looks solid/.test(caseText(undefined))) problems.push(`${name}: The case shows no reviewer`)
    if (REVIEWED.includes(name) && !(host.querySelector('#case-reviewer .prose'))) problems.push(`${name}: The case shows no reviewer notes`)
    if (name === CRAFT_ONLY && /Verdict:/.test(caseText('q_001'))) problems.push(`${name}: The case shows a craft read as the verdict`)
    draw(`${name} log`, base, <LogPage />)
    draw(`${name} people`, base, <PeoplePage />)
    const compare = compareFindings(research, doc.tree, doc.startingTree, base.index)
    if (compare) {
      draw(`${name} compare`, base, <ComparePage />)
      compareRuns.push({ name, compare })
    }
    const targets: Array<Extract<PaneTarget, { id: string }>> = [
      ...(research.sources ?? []).map((s) => ({ kind: 'record' as const, id: s.id })),
      ...(research.log ?? []).map((e) => ({ kind: 'search' as const, id: e.id })),
      ...[...base.index.persons.keys()].map((id) => ({ kind: 'person' as const, id }))
    ]
    for (const target of targets) draw(`${name} ${target.kind} ${target.id}`, { ...base, pane: target }, <Pane />)
  }
  for (const want of COMPARE_EXPECTED) {
    const run = compareRuns.find((r) => r.name === want.project)
    const person = run && [...run.compare.people, ...run.compare.possibleRelatives].find((p) => p.personId === want.personId)
    const finding = person?.findings.find((f) => f.assertionIds.includes(want.assertionId))
    if (!finding) problems.push(`${want.project}: Compare has no finding for ${want.assertionId} on ${want.personId} (${want.why})`)
    else if (finding.tag !== want.tag) problems.push(`${want.project}: ${want.why} reads ${finding.tag}, not ${want.tag}`)
  }
  const tags: Record<string, number> = {}
  for (const { compare } of compareRuns) {
    for (const p of [...compare.people, ...compare.possibleRelatives]) for (const f of p.findings) tags[f.tag] = (tags[f.tag] ?? 0) + 1
  }
  const totals = compareRuns.map(({ compare }) => compare.counts.relatives + compare.counts.facts).sort((a, b) => a - b)
  const at = (q: number) => totals[Math.min(totals.length - 1, Math.floor(totals.length * q))] ?? 0
  console.log(
    `compare: ${compareRuns.length} projects; tags ${JSON.stringify(tags)}; card count median ${at(0.5)}, 75th ${at(0.75)}, 90th ${at(0.9)}, max ${totals[totals.length - 1] ?? 0}, at zero ${totals.filter((t) => t === 0).length}`
  )
  const lines = compareRuns.map(({ compare }) => compareLine(compare.counts)).filter(Boolean)
  console.log(`compare: ${lines.length} card lines, e.g. "${lines[Math.floor(lines.length / 2)] ?? ''}"`)
  console.log(`new case file: drawn ${drawn}, problems ${problems.length}`)
  if (process.env.SWEEP_OUT) writeFileSync(`${process.env.SWEEP_OUT}.new`, problems.join('\n'), 'utf-8')
  expect(problems.length, problems.slice(0, 40).join('\n')).toBe(0)
})
