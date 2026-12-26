import type { ActivityDetail } from '@durabull/dal'

/**
 * Names in the log come from customers and their jobs. A spreadsheet runs a cell that starts
 * with one of these as a formula, so such a cell gets a leading apostrophe. Spaces before it are
 * skipped, because some programs trim them first.
 */
const FORMULA_START = /^\s*[=+\-@\t\r＝＋－＠]/

export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') return String(value)
  const safe = FORMULA_START.test(value) ? `'${value}` : value
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
}

export function csvRow(values: Array<string | number | null | undefined>): string {
  return `${values.map(csvCell).join(',')}\r\n`
}

/** One readable line, for the CSV file. */
export function describeDetail(detail: ActivityDetail | null): string {
  if (!detail) return ''
  return [
    detail.from && `from ${detail.from}`,
    detail.to && `to ${detail.to}`,
    detail.changed?.length && `changed ${detail.changed.join(' ')}`,
    detail.statuses?.length && `statuses ${detail.statuses.join(' ')}`,
    detail.failed && `${detail.failed} failed`,
  ]
    .filter(Boolean)
    .join('; ')
}
