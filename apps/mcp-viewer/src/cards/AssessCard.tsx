import { statusLabel } from '@genealogy/viewer-ui/status-label'
import type { Plan, PlanItem } from '@genealogy/schema'
import { leadKindWords, leadsOf, needsResearcher, overturnRisk, stopCriteria } from '../file/case-model'
import { Prose } from '../rules/Prose'
import { Shell, type Point } from './kit/Shell'
import { list } from './kit/view'
import { isDeclaredExhaustive, moreInFile, nextStepWords, stoppedBecauseWords } from './kit/words'
import type { CardProps } from './registry'

const LEADS_NAMED = 3
const CRITERIA_NAMED = 3
const ITEMS_NAMED = 3

/**
 * The order the criteria are shown in, doubt first.
 *
 * Two reasons it is a fixed list rather than the stored order. First,
 * `stopCriteria` returns `Object.entries` order — whatever the agent
 * serialized — and 93 committed documents use the schema order while 3 are
 * alphabetical, so "the first three" is not a defined set until they are
 * sorted.
 *
 * Second, and the reason this is NOT the schema order: all seven keys are
 * `required` (`research.schema.json`, `$defs.stop_criteria`), so every declared
 * stop carries all seven and only `CRITERIA_NAMED` of them show. In schema
 * order `conflict_resolution` is 6th and `overturn_risk` 7th, so the two that
 * carry a reason to doubt the stop would never appear on a card whose whole job
 * is to say whether the search went far enough. They lead instead; the rest
 * keep the schema order and are counted by `moreInFile`.
 */
const CRITERIA_ORDER = [
  'Could anything change the answer',
  'Conflicts',
  'Fits the goal',
  'Where it looked',
  'Originals over indexes',
  'Independent sources',
  'Kind of evidence'
]

function orderedCriteria(criteria: Array<{ label: string; text: string }>) {
  const rank = (label: string) => {
    const i = CRITERIA_ORDER.indexOf(label)
    return i === -1 ? CRITERIA_ORDER.length : i
  }
  return [...criteria].sort((a, b) => rank(a.label) - rank(b.label))
}

/**
 * The open searches of the question's ACTIVE plan only.
 *
 * Not `planItemsOf`: that flattens every plan for the question, including
 * completed and superseded ones, and after "Search more" a question has two
 * plans by design — so it would count retired work as open. A question with no
 * active plan at all reads as no open searches, not as an error.
 */
function openItems(plans: Plan[], questionId: string): PlanItem[] {
  return plans
    .filter((p) => p.question_id === questionId && p.status === 'active')
    .flatMap((p) => list(p.items as unknown as PlanItem[]))
    .filter((item) => item.status === 'planned' || item.status === 'in_progress')
    .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
}

/** A plan item in words, as the case file names it (`file/CasePage.tsx:241`). */
function itemWords(item: PlanItem): string {
  return [statusLabel(item.record_type), item.jurisdiction, item.date_range, item.repository]
    .filter(Boolean)
    .join(', ')
}

/**
 * The stop after research-exhaustiveness: has the search gone far enough to
 * conclude? It ends four ways, and on a declined stop the researcher makes a
 * real choice, so the card has to say which.
 */
export function AssessCard({ view, heightLimit, actions = [] }: CardProps) {
  const { research, index, question, status } = view
  if (!question) {
    return (
      <Shell
        title="No question to check yet"
        points={[{ label: 'The search', body: 'The research has not framed a question yet.' }]}
        actions={actions}
        heightLimit={heightLimit}
      />
    )
  }

  const stop = question.search_stop ?? null
  const stoppedBecause = stop?.stopped_because ?? null
  const open = openItems(list(research.plans) as Plan[], question.id)
  const points: Point[] = [{ label: 'The question', body: <Prose text={question.question} index={index} /> }]

  // The verdict. With no stop the open searches are what there is to say; with
  // a stop they are the "Search more" plan running under it, and both show.
  const verdict = stoppedBecauseWords(stoppedBecause)
  const openLine =
    open.length > 0 ? `Searching more: ${open.length} planned search${open.length === 1 ? '' : 'es'} open.` : null
  points.push({
    label: 'The verdict',
    body:
      verdict === null ? (
        <>
          <p>
            Not yet exhaustive
            {open.length > 0
              ? `: ${open.length} planned search${open.length === 1 ? '' : 'es'} open.`
              : ' — no open searches.'}
          </p>
          {open.length > 0 && (
            <>
              <ul className="open-searches">
                {open.slice(0, ITEMS_NAMED).map((item) => (
                  <li key={item.id}>
                    {itemWords(item)}
                    {item.rationale && <Prose text={item.rationale} index={index} />}
                  </li>
                ))}
              </ul>
              {moreInFile(open.length - ITEMS_NAMED) && <p>{moreInFile(open.length - ITEMS_NAMED)}</p>}
            </>
          )}
        </>
      ) : (
        <>
          <p>{verdict}</p>
          {openLine && <p>{openLine}</p>}
        </>
      )
  })

  // Why. A declared stop shows its criteria; a decline shows the recorded risk
  // or, with none recorded, the justification; a conflict block shows its own.
  const risk = overturnRisk(stop?.justification)
  const justification = typeof stop?.justification === 'string' ? stop.justification : null
  if (isDeclaredExhaustive(stoppedBecause)) {
    const criteria = orderedCriteria(stopCriteria(question))
    if (criteria.length > 0) {
      const rest = criteria.length - CRITERIA_NAMED
      points.push({
        label: 'Why',
        body: (
          <>
            <ul className="stop-criteria">
              {criteria.slice(0, CRITERIA_NAMED).map((c) => (
                <li key={c.label}>
                  <strong>{c.label}</strong> <Prose text={c.text} index={index} inline />
                </li>
              ))}
            </ul>
            {moreInFile(rest) && <p>{moreInFile(rest)}</p>}
          </>
        )
      })
    }
  } else if (stoppedBecause === 'resources_spent' && risk !== null) {
    points.push({
      label: 'Why',
      body: (
        <>
          {risk.before && <Prose text={risk.before} index={index} />}
          {risk.level === 'high' ? (
            <p>
              <strong>Could change the answer:</strong>
            </p>
          ) : (
            <p>Unlikely to change the answer.</p>
          )}
          <Prose text={risk.text} index={index} />
        </>
      )
    })
  } else if (justification) {
    points.push({ label: 'Why', body: <Prose text={justification} index={index} /> })
  }

  const leads = leadsOf(question)
  if (leads.length > 0) {
    const rest = leads.length - LEADS_NAMED
    points.push({
      label: 'Not reached',
      body: (
        <>
          <ul className="leads">
            {leads.slice(0, LEADS_NAMED).map((lead, i) => (
              <li key={i}>
                <strong>{leadKindWords(lead.kind)}</strong>
                {needsResearcher(lead.kind) && <span className="file-tag">Needs you</span>}
                <Prose text={lead.description} index={index} />
                {lead.wiki_title && <p className="file-meta">FamilySearch Wiki: {lead.wiki_title}</p>}
              </li>
            ))}
          </ul>
          {moreInFile(rest) && <p>{moreInFile(rest)}</p>}
        </>
      )
    })
  }

  const next = nextStepWords(status?.nextStep)
  if (next) points.push({ label: 'Next', body: next })
  return <Shell title="Checking the search is exhaustive" points={points} actions={actions} heightLimit={heightLimit} />
}
