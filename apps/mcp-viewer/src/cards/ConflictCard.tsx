import type { Assertion, Conflict, Source } from '@genealogy/schema'
import { statusLabel } from '@genealogy/viewer-ui/status-label'
import type { ReactNode } from 'react'
import { conflictsOf } from '../file/case-model'
import { sourceTitle, valueText } from '../file/model'
import { resolveFieldId } from '../rules/field-id'
import { Prose } from '../rules/Prose'
import type { RuleIndex } from '../rules/rule-index'
import { FieldName } from './kit/FieldName'
import { Shell, type Point } from './kit/Shell'
import { isLive, list, strings } from './kit/view'
import { nextStepWords } from './kit/words'
import type { CardProps } from './registry'

const STATUS_RANK: Record<string, number> = { unresolved: 0, resolved: 1, moot: 2 }

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

function rank(conflict: Conflict): number {
  return STATUS_RANK[conflict.status] ?? 3
}

/** A record by its source id: the record FieldName names, else the case file's title for it. */
function RecordName({ id, sources, index }: { id: string; sources: Map<string, Source>; index: RuleIndex }) {
  if (resolveFieldId(id, index)) return <FieldName id={id} index={index} />
  const source = sources.get(id)
  return source ? <Prose text={sourceTitle(source, index)} index={index} inline /> : <>A record</>
}

function Said({ assertion, sources, index }: { assertion: Assertion; sources: Map<string, Source>; index: RuleIndex }) {
  return (
    <>
      <Prose text={valueText(assertion.value, assertion.date, assertion.place)} index={index} inline />
      {assertion.source_id && (
        <>
          {' '}
          (<RecordName id={assertion.source_id} sources={sources} index={index} />)
        </>
      )}
    </>
  )
}

function settled(conflict: Conflict, live: Map<string, Assertion>, sources: Map<string, Source>, index: RuleIndex): Point | null {
  if (conflict.status === 'moot') return { label: 'Settled', body: `${capitalised(statusLabel('moot'))}: it no longer matters to this question.` }
  if (conflict.status !== 'resolved') return { label: 'Settled', body: 'Not settled yet.' }
  if (conflict.resolution_kind === 'synthesis') {
    return conflict.resolved_value ? { label: 'Settled as', body: <Prose text={conflict.resolved_value} index={index} /> } : null
  }
  if (conflict.resolution_kind === 'tree') {
    return { label: 'Settled', body: "The tree's existing value stands against these records." }
  }
  const preferred = conflict.preferred_assertion_id ? live.get(conflict.preferred_assertion_id) : undefined
  return preferred ? { label: 'Preferred', body: <Said assertion={preferred} sources={sources} index={index} /> } : null
}

function capitalised(words: string): string {
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** The records that disagree on the current question, what each says, and which the research prefers and why. */
export function ConflictCard({ view, heightLimit, actions = [] }: CardProps) {
  const { research, index, question, status } = view
  const conflicts = question
    ? conflictsOf(research, question)
        .map((conflict, at) => ({ conflict, at }))
        .sort((a, b) => rank(a.conflict) - rank(b.conflict) || a.at - b.at)
        .map(({ conflict }) => conflict)
    : []
  const live = new Map(list(research.assertions).filter(isLive).map((a) => [a.id, a]))
  const sources = new Map(list(research.sources).map((src) => [src.id, src]))
  const points: Point[] = []
  if (question) points.push({ label: 'The question', body: <Prose text={question.question} index={index} /> })
  const first = conflicts[0]
  if (!first) {
    points.push({ label: 'Conflicts', body: 'No conflicts recorded for this question.' })
  } else {
    const competing = strings(first.competing_assertion_ids)
      .map((id) => live.get(id))
      .filter((a): a is Assertion => a !== undefined)
    if (first.conflict_type === 'identity') {
      points.push({ label: 'The question it raises', body: <Prose text={first.identity_question || first.description} index={index} /> })
      const records = [...new Set(competing.map((a) => a.source_id).filter((id): id is string => typeof id === 'string'))]
      if (records.length > 0) {
        points.push({
          label: 'The records',
          body: (
            <ul className="people">
              {records.map((id) => (
                <li key={id}>
                  <RecordName id={id} sources={sources} index={index} />
                </li>
              ))}
            </ul>
          )
        })
      }
    } else {
      points.push({ label: 'What disagrees', body: <Prose text={first.description} index={index} /> })
      if (competing.length > 0) {
        points.push({
          label: 'What each record says',
          body: (
            <div className="side-by-side">
              {competing.map((a) => (
                <div key={a.id} className="file-card">
                  <Said assertion={a} sources={sources} index={index} />
                </div>
              ))}
            </div>
          )
        })
      }
    }
    const settledPoint = settled(first, live, sources, index)
    if (settledPoint) points.push(settledPoint)
    const why = first.resolution_rationale || first.weighing_analysis
    if (why) points.push({ label: first.status === 'unresolved' ? 'Weighed so far' : 'Why', body: <Prose text={why} index={index} /> })
    const rest = conflicts.slice(1)
    if (rest.length > 0) {
      const open = rest.filter((c) => c.status === 'unresolved').length
      points.push({
        label: 'More',
        body: `${plural(rest.length, 'more conflict', 'more conflicts')} in the case file${open > 0 ? `, ${open} not settled` : ''}.`
      })
    }
  }
  const unregistered = Array.isArray(status?.unregisteredDisagreements) ? status.unregisteredDisagreements.length : 0
  if (unregistered > 0) {
    const body: ReactNode =
      unregistered === 1
        ? '1 disagreement between linked records is not recorded as a conflict yet.'
        : `${unregistered} disagreements between linked records are not recorded as conflicts yet.`
    points.push({ label: 'Not recorded yet', body })
  }
  const next = nextStepWords(status?.nextStep)
  if (next) points.push({ label: 'Next', body: next })
  return <Shell title="Weighing the records that disagree" points={points} actions={actions} heightLimit={heightLimit} />
}
