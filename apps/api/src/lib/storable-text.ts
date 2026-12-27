/**
 * Postgres stores no NUL, and rejects JSON with half an emoji, which cutting a string can leave.
 * One such text from a customer's Redis would fail the whole statement, so clean it first.
 */
export function storableText(value: string, maxLength = Number.POSITIVE_INFINITY): string {
  const text = value.replaceAll('\0', '')
  const cut = text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
  // The round trip replaces halves of surrogate pairs.
  return Buffer.from(cut, 'utf8').toString('utf8')
}
