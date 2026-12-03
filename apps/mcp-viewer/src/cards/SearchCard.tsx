import type { LogEntry } from '@genealogy/schema'
import { queryWords, toolWords } from '../file/model'
import { resolveFieldId } from '../rules/field-id'
import { Prose } from '../rules/Prose'
import type { RuleIndex } from '../rules/rule-index'
import { FieldName } from './kit/FieldName'
import {
  closedHandOffIds,
  firstSentence,
  handOffLink,
  openHandOffs,
  outcomeWords,
  questionSearches,
  recordsKept,
  searchCounts,
  searchRows,
  thisSearch
} from './kit/searches'
import { Shell, type Point } from './kit/Shell'
import { moreInFile, nextStepWords } from './kit/words'
import type { CardProps } from './registry'

const RECORDS_NAMED = 2
/** Rows the card lists before "And N earlier searches"; pinned rows are listed past it. */
const SEARCHES_SHOWN = 6

function countLine(total: number, found: number, nothing: number, failed: number, waiting: number): string {
  const parts = [`${found} found something`, `${nothing} found nothing`]
  if (waiting > 0) parts.push(`${waiting} waiting for you`)
  if (failed > 0) parts.push(`${failed} did not run`)
  return `${total} ${total === 1 ? 'search' : 'searches'}: ${parts.join(', ')}.`
}

/** One search in the case file's words (plain text, as its log line shows them: a query's
 *  `*` wildcard is not markup), its outcome, and a website search's link. An open hand-off has
 *  run nowhere yet, so it says so instead of an outcome. The named search adds its note. */
function SearchRow({ entry, open, named, index }: { entry: LogEntry; open: boolean; named: boolean; index: RuleIndex }) {
  const words = queryWords(entry.query, index).plain
  const outcome = open ? 'waiting for you' : outcomeWords(entry.outcome)
  const link = handOffLink(entry)
  const note = named ? firstSentence(entry.notes) : null
  return (
    <li className={named ? 'named' : undefined}>
      <span>{[toolWords(entry), words.join(', ')].filter(Boolean).join(': ')}</span>
      {outcome && <span className="outcome"> — {outcome}.</span>}
      {link && (
        <>
          {' '}
          <a href={link}>Open the search</a>
        </>
      )}
      {note && <Prose text={note} index={index} />}
    </li>
  )
}

/** The searches on the current question, each with its outcome and a website search's link;
 *  what was kept; what is next. */
export function SearchCard({ view, heightLimit, actions = [], onSeeResults }: CardProps) {
  const { research, derived, index, question, status, input } = view
  const open = openHandOffs(research, derived, question?.id)
  const openIds = new Set(open.map((entry) => entry.id))
  const asked = questionSearches(research, question?.id)
  const closed = closedHandOffIds(asked, openIds)
  const own = asked.filter((entry) => !closed.has(entry.id))
  const searches = [...own, ...open.filter((entry) => !own.some((o) => o.id === entry.id))]
  const points: Point[] = []
  if (question) points.push({ label: 'The question', body: <Prose text={question.question} index={index} /> })
  if (searches.length === 0) {
    points.push({ label: 'Searches', body: 'No searches yet.' })
    return <Shell title="Searching" points={points} actions={actions} heightLimit={heightLimit} />
  }

  // The search the results button opens: the named one, else the question's own newest that
  // ran (an open hand-off, on the plan or not, has run nowhere and has no results to show).
  const namedSearch = typeof input.logId === 'string' ? searches.find((entry) => entry.id === input.logId) : undefined
  const search = namedSearch ?? thisSearch(own.filter((entry) => !openIds.has(entry.id)), undefined)
  const { rows, earlier } = searchRows(searches, [...open, ...(namedSearch ? [namedSearch] : [])], SEARCHES_SHOWN)
  const counts = searchCounts(searches.filter((entry) => !openIds.has(entry.id)))
  points.push({
    label: 'Searches',
    body: (
      <>
        <p>{countLine(searches.length, counts.found, counts.nothing, counts.failed, openIds.size)}</p>
        <ul className="searches">
          {rows.map((entry) => (
            <SearchRow key={entry.id} entry={entry} open={openIds.has(entry.id)} named={entry === namedSearch} index={index} />
          ))}
        </ul>
        {earlier > 0 && <p>And {earlier} earlier {earlier === 1 ? 'search' : 'searches'} in the case file.</p>}
      </>
    )
  })
  const kept = recordsKept(research, searches)
  if (kept.length > 0) {
    // Two sources can name one record (two people on one census page): name it once.
    const labels = new Set<string>()
    const named = kept
      .filter((source) => {
        const label = resolveFieldId(source.id, index)?.label
        if (!label || labels.has(label)) return false
        labels.add(label)
        return true
      })
      .slice(0, RECORDS_NAMED)
    points.push({
      label: kept.length === 1 ? 'Record kept' : `${kept.length} records kept`,
      body: (
        <ul className="records">
          {named.map((source) => (
            <li key={source.id}>
              <FieldName id={source.id} index={index} />
            </li>
          ))}
        </ul>
      )
    })
  }
  const next = nextStepWords(status?.nextStep)
  if (next) points.push({ label: 'Next', body: next })

  const seeResults =
    search?.results_ref && onSeeResults
      ? [
          <button key="results" type="button" onClick={() => onSeeResults(search.id)}>
            See the results
          </button>
        ]
      : []
  return (
    <Shell
      title="Searching"
      points={points}
      footer={kept.length > RECORDS_NAMED ? moreInFile(kept.length - RECORDS_NAMED) : null}
      actions={[...seeResults, ...actions]}
      heightLimit={heightLimit}
    />
  )
}
