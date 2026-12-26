/**
 * Turns a failure reason into the part that is the same every time the same thing goes wrong.
 *
 * Two mistakes are possible. Splitting one cause into two rows is a nuisance; merging two causes
 * would let someone retry jobs whose cause is not fixed. So whatever tells causes apart stays:
 * HTTP status and error codes, hosts and ports, and names of columns, properties or modules.
 *
 * Reasons come from customers' jobs and may be hostile. Every expression below reads each
 * character a bounded number of times: either its length is fixed, or it takes a whole run of
 * characters and the next match starts after it.
 */

/**
 * Long enough for the code frames some libraries print before the error. Shorter than what is read
 * of a long reason, so that where the reading stopped does not show.
 */
const MAX_PATTERN_LENGTH = 1_000
/** How far back a value's meaning is looked up, as in `status code 404` or `column "email"`. */
const CONTEXT_LENGTH = 32

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const TIMESTAMP =
  /\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:[.,]\d{1,9})?)?(?: ?(?:Z|UTC|[+-]\d\d:?\d\d))?)?/g
const CLOCK_TIME = /(?<![\w:.])\d\d:\d\d:\d\d(?:[.,]\d{1,9})?(?![\w:])/g
const IP_ADDRESS = /(?<![\w.])\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?![\w.]*\w)|(?<![\w:])::1(?!\w)/g
/** The quotes of "can't" and "users'" are not opening quotes. Backticks hold code, not values. */
const QUOTED = /(?<![\w\\])(?:"[^"]*"|'[^']*'(?!\w))/g
const RUN = /[^\s"'`<>()[\]{},;|]+/g
const WORD = /[A-Za-z0-9]+/g
const REPEATED = /<(\w+)>(?:[,.] ?<\1>)+/g

/** A quoted name after one of these is part of the cause: `column "email" does not exist`. */
const NAME_CONTEXT =
  /(?:reading|setting|property|properties|attribute|field|column|relation|table|view|index|constraint|key|function|method|procedure|operator|module|package|plugin|class|type|enum|schema|database|role|variable|parameter|param|argument|option|command|queue|topic|bucket|event|error|code|status|name|reason)["']?\s?[:=(]?\s?$/i
const NAME = /^[A-Za-z_$@.][\w$.@/-]{0,99}$/
/** In a JSON body the text of these keys is the error itself. */
const MESSAGE_CONTEXT = /["'](?:message|error|reason|detail|details|title|description)["']\s?:\s?$/i

const CODE_CONTEXT =
  /(?:\b(?:status|code|http|https|http\/\d(?:\.\d)?|errno|error|exit|exited with|signal|sqlstate|responded|responded with|returned|response|port)[\s:=#("'_-]{0,3}(?:code)?[\s:=#("'_-]{0,3}|\bora-|\berr[-_])$/i
const HTTP_PHRASE =
  /^\s?[-:]?\s?(?:bad|unauthorized|payment|forbidden|not found|method|request|conflict|gone|precondition|payload|unprocessable|too many|internal|not implemented|service|gateway|client error|server error)/i
/** `localhost:5432`, `db.internal:6379`: another port is another service. */
const HOST_CONTEXT = /(?:<ip>|localhost|[a-z0-9-]\.[a-z][a-z0-9-]{1,20}):$/i

function maskWord(word: string, before: string, after: string): string {
  let digits = 0
  for (let i = 0; i < word.length; i++) {
    const code = word.charCodeAt(i)
    if (code >= 48 && code <= 57) digits++
  }
  if (digits === 0) return word

  if (digits === word.length) {
    if (word.length <= 5 && (CODE_CONTEXT.test(before) || HOST_CONTEXT.test(before))) return word
    if (/^[45]\d\d$/.test(word) && HTTP_PHRASE.test(after)) return word
    return '<n>'
  }
  if (/^0x[0-9a-f]+$/i.test(word)) return '<id>'
  if (word.length >= 8 && /^[0-9a-f]+$/i.test(word)) return '<id>'
  // 30000ms, 5MB. The digit in 4xx and 5xx is a status class.
  const quantity = /^\d+([a-z]{1,3})$/i.exec(word)
  if (quantity) return /^\dxx$/i.test(word) ? word : `<n>${quantity[1]}`
  // user12345, INV12345. Short ones such as sha256, P2002 and E11000 are names.
  const numbered = /^([A-Za-z][a-z]+)\d{4,}$/.exec(word) ?? /^([A-Z]{3,})\d{5,}$/.exec(word)
  if (numbered) return `${numbered[1]}<n>`
  return word.length >= 10 && digits >= 2 ? '<id>' : word
}

function maskWords(text: string, before = '', after = ''): string {
  return text.replace(WORD, (word, offset: number) => {
    const end = offset + word.length
    return maskWord(
      word,
      (before + text.slice(Math.max(0, offset - CONTEXT_LENGTH), offset)).slice(-CONTEXT_LENGTH),
      (text.slice(end, end + CONTEXT_LENGTH) + after).slice(0, CONTEXT_LENGTH)
    )
  })
}

/** Keeps which host and endpoint failed. Credentials and the query never reach the pattern. */
function maskUrl(run: string, schemeEnd: number): string {
  const rest = run.slice(schemeEnd + 3)
  const authorityEnd = rest.search(/[/?#]/)
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd)
  const tail = authorityEnd === -1 ? '' : rest.slice(authorityEnd)
  const queryStart = tail.search(/[?#]/)
  const path = queryStart === -1 ? tail : tail.slice(0, queryStart)
  const host = authority.slice(authority.lastIndexOf('@') + 1)
  return `${run.slice(0, schemeEnd)}://${maskWords(host)}${maskWords(path)}${
    queryStart === -1 ? '' : '?<query>'
  }`
}

function isEmail(run: string): boolean {
  const at = run.indexOf('@')
  if (at < 1) return false
  const dot = run.lastIndexOf('.')
  return dot > at + 1 && /^[a-z]{2,}[.:!?]*$/i.test(run.slice(dot + 1))
}

function maskRuns(text: string): string {
  return text.replace(RUN, (run, offset: number) => {
    const schemeEnd = run.indexOf('://')
    if (schemeEnd > 0) return maskUrl(run, schemeEnd)
    if (isEmail(run)) return '<email>'
    const end = offset + run.length
    return maskWords(
      run,
      text.slice(Math.max(0, offset - CONTEXT_LENGTH), offset),
      text.slice(end, end + CONTEXT_LENGTH)
    )
  })
}

function maskQuoted(text: string): string {
  return text.replace(QUOTED, (quoted, offset: number) => {
    const quote = quoted[0]
    const value = quoted.slice(1, -1)
    // The whole reason in quotes is a message, not a value.
    if (value === '' || quoted.length === text.length) return quoted
    const before = text.slice(Math.max(0, offset - CONTEXT_LENGTH), offset)
    const isJsonKey = /^\s?:/.test(text.slice(offset + quoted.length, offset + quoted.length + 2))
    const isName = NAME.test(value) && (isJsonKey || NAME_CONTEXT.test(before))
    return isName || MESSAGE_CONTEXT.test(before) ? quoted : `${quote}<value>${quote}`
  })
}

/** Returns null for a job that failed without a reason. */
export function toFailurePattern(reason: string | null | undefined): string | null {
  const text = reason?.replace(/\s+/g, ' ').trim()
  if (!text) return null
  const withoutFixedForms = text
    .replace(UUID, '<id>')
    .replace(TIMESTAMP, '<time>')
    .replace(CLOCK_TIME, '<time>')
    .replace(IP_ADDRESS, '<ip>')
  return maskRuns(maskQuoted(withoutFixedForms))
    .replace(REPEATED, '<$1>')
    .slice(0, MAX_PATTERN_LENGTH)
}
