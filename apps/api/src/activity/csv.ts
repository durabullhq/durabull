import type { ActivityDetail } from '@durabull/dal'

/**
 * Names in the log come from customers and their jobs. A spreadsheet runs a cell that starts
 * with one of these as a formula, so it gets an apostrophe in front. Spaces and quotes before it
 * are skipped, because some programs drop them first. The same goes for what follows a character
 * at which a program may split the line instead of at the comma.
 */
const FORMULA_START = /(^|[;\t\r\n|])(?=[\s"]*[=+\-@\t\r＝＋－＠])/g

export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') return `"${value}"`
  return `"${value.replace(FORMULA_START, "$1'").replaceAll('"', '""')}"`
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
    detail.unfinished && `${detail.unfinished} not finished`,
  ]
    .filter(Boolean)
    .join('; ')
}
