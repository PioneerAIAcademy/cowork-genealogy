import { statusLabel } from '@genealogy/viewer-ui/status-label'
import { Prose } from '../rules/Prose'
import { FieldName } from './kit/FieldName'
import { questionHypotheses, type HypothesisRow } from './kit/hypotheses'
import { Shell, type Point } from './kit/Shell'
import { moreInFile, nextStepWords } from './kit/words'
import type { CardProps } from './registry'

const NAMED = 3

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

const STANDING_WORDS: Record<string, string> = { active: 'still being tested', supported: 'supported so far' }

function support(row: HypothesisRow): string {
  if (row.supporting === 0 && row.contradicting === 0) return 'No records cited for or against it yet.'
  return `Supported by ${plural(row.supporting, 'record', 'records')}, contradicted by ${plural(row.contradicting, 'record', 'records')}.`
}

/** The competing identities hypothesis-tracking set out for the current question, and which have been ruled out. */
export function HypothesisCard({ view, heightLimit, actions = [] }: CardProps) {
  const { research, index, question, status } = view
  const { standing, ruledOut } = questionHypotheses(research, question)
  const parents = (status?.competingParentSets ?? []).filter((set) => Array.isArray(set.parentIds) && set.parentIds.length > 0)
  const points: Point[] = []
  if (question) points.push({ label: 'The question', body: <Prose text={question.question} index={index} /> })
  if (standing.length + ruledOut.length === 0 && parents.length === 0) {
    points.push({ label: 'Competing identities', body: 'No competing identities set out for this question yet.' })
  }
  if (standing.length > 0) {
    points.push({
      label: 'Still standing',
      body: (
        <>
          <ul className="people">
            {standing.slice(0, NAMED).map((row) => (
              <li key={row.id}>
                <Prose text={row.claim} index={index} /> ({STANDING_WORDS[row.status] ?? statusLabel(row.status)}): {support(row)}
              </li>
            ))}
          </ul>
          {moreInFile(standing.length - NAMED) && <p>{moreInFile(standing.length - NAMED)}</p>}
        </>
      )
    })
  }
  if (ruledOut.length > 0) {
    points.push({
      label: 'Ruled out',
      body: (
        <>
          <ul className="people">
            {ruledOut.slice(0, NAMED).map((row) => (
              <li key={row.id}>
                <Prose text={row.claim} index={index} />
                {row.ruledOutReason && <Prose text={row.ruledOutReason} index={index} />}
                <p>{support(row)}</p>
              </li>
            ))}
          </ul>
          {moreInFile(ruledOut.length - NAMED) && <p>{moreInFile(ruledOut.length - NAMED)}</p>}
        </>
      )
    })
  }
  if (parents.length > 0) {
    points.push({
      label: 'Competing parents in the tree',
      body: (
        <>
          {parents.slice(0, NAMED).map((set) => (
            <div key={set.personId}>
              <p>
                <FieldName id={set.personId} index={index} /> has {set.parentIds.length} parents in the tree, and the tree does not say which go together:
              </p>
              <ul className="people">
                {set.parentIds.map((id) => (
                  <li key={id}>
                    <FieldName id={id} index={index} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {moreInFile(parents.length - NAMED) && <p>{moreInFile(parents.length - NAMED)}</p>}
        </>
      )
    })
  }
  const next = nextStepWords(status?.nextStep)
  if (next) points.push({ label: 'Next', body: next })
  return <Shell title="Sorting out the competing identities" points={points} actions={actions} heightLimit={heightLimit} />
}
