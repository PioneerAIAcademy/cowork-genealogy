import type { PlanItem } from '@genealogy/schema'
import { statusLabel } from '@genealogy/viewer-ui/status-label'
import type { ReactNode } from 'react'
import { Prose } from '../../rules/Prose'
import type { RuleIndex } from '../../rules/rule-index'

/** A plan item as "record type, place, years, where". The place and years are agent-written, so they go through Prose. */
export function PlanItemWords({ item, index, capitalised = false }: { item: PlanItem; index: RuleIndex; capitalised?: boolean }) {
  const parts: ReactNode[] = []
  if (item.record_type) {
    const kind = statusLabel(item.record_type)
    parts.push(capitalised ? kind.charAt(0).toUpperCase() + kind.slice(1) : kind)
  }
  if (item.jurisdiction) parts.push(<Prose key="place" text={item.jurisdiction} index={index} inline />)
  if (item.date_range) parts.push(<Prose key="years" text={item.date_range} index={index} inline />)
  if (item.repository) parts.push(statusLabel(item.repository))
  return (
    <>
      {parts.map((part, i) => (
        <span key={i}>
          {i > 0 && ', '}
          {part}
        </span>
      ))}
    </>
  )
}
