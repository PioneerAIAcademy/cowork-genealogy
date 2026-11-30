// The places are the items' own jurisdictions: nothing links a plan item to a `localities` entry.
import { statusLabel } from '@genealogy/viewer-ui/status-label'
import type { PlanItem } from '@genealogy/schema'
import type { ReactNode } from 'react'
import { planItemsOf } from '../file/case-model'
import { Prose } from '../rules/Prose'
import type { RuleIndex } from '../rules/rule-index'
import { Shell, type Point } from './kit/Shell'
import { moreInFile, nextStepWords } from './kit/words'
import type { CardProps } from './registry'

const NAMED = 4

function isOpen(item: PlanItem): boolean {
  return item.status === 'planned' || item.status === 'in_progress'
}

function SearchLine({ item, index }: { item: PlanItem; index: RuleIndex }) {
  const parts: ReactNode[] = []
  if (item.record_type) {
    const kind = statusLabel(item.record_type)
    parts.push(kind.charAt(0).toUpperCase() + kind.slice(1))
  }
  if (item.jurisdiction) parts.push(<Prose key="place" text={item.jurisdiction} index={index} inline />)
  if (item.date_range) parts.push(<Prose key="years" text={item.date_range} index={index} inline />)
  if (item.repository) parts.push(statusLabel(item.repository))
  return (
    <li>
      {parts.map((part, i) => (
        <span key={i}>
          {i > 0 && ', '}
          {part}
        </span>
      ))}
    </li>
  )
}

/** The searches research-plan set out for the current question, in the order they will run. */
export function PlanCard({ view, heightLimit, actions = [] }: CardProps) {
  const { research, index, question, status } = view
  const items = question ? planItemsOf(research, question, { activeOnly: true }) : []
  const points: Point[] = []
  if (question) points.push({ label: 'The question', body: <Prose text={question.question} index={index} /> })
  if (items.length === 0) {
    points.push({ label: 'Searches', body: 'No searches are planned for this question.' })
  } else {
    const open = items.filter(isOpen)
    const toRun = open.filter((item) => !item.fallback_for)
    const fallbacks = open.length - toRun.length
    if (toRun.length === 0) {
      points.push({ label: 'Searches', body: 'Every planned search has run.' })
    } else {
      const more = moreInFile(toRun.length - NAMED)
      points.push({
        label: 'Searches, in order',
        body: (
          <>
            <ol className="people">
              {toRun.slice(0, NAMED).map((item) => (
                <SearchLine key={item.id} item={item} index={index} />
              ))}
            </ol>
            {more && <p>{more}</p>}
          </>
        )
      })
      const places = [...new Set(toRun.map((item) => item.jurisdiction).filter((place) => typeof place === 'string' && place.trim() !== ''))]
      if (places.length > 0) {
        const morePlaces = moreInFile(places.length - NAMED)
        points.push({
          label: places.length === 1 ? 'Where' : 'Places',
          body: (
            <>
              <ul className="people">
                {places.slice(0, NAMED).map((place) => (
                  <li key={place}>
                    <Prose text={place} index={index} inline />
                  </li>
                ))}
              </ul>
              {morePlaces && <p>{morePlaces}</p>}
            </>
          )
        })
      }
    }
    if (fallbacks > 0) {
      points.push({
        label: 'Fallbacks',
        body:
          fallbacks === 1
            ? '1 more search waits, to run only if the search it backs up finds nothing.'
            : `${fallbacks} more searches wait, each to run only if the search it backs up finds nothing.`
      })
    }
  }
  const next = nextStepWords(status?.nextStep)
  if (next) points.push({ label: 'Next', body: next })
  return <Shell title="Planning the searches" points={points} actions={actions} heightLimit={heightLimit} />
}
