/**
 * Turns a failure reason into the part that is the same every time the same thing goes wrong.
 *
 * Two mistakes are possible. Splitting one cause into two rows costs a click; merging two causes
 * retries jobs whose cause is not fixed. So only text that looks like an id, a number, an address
 * or a time is masked, wherever it stands, and when in doubt it stays. In particular quoted text,
 * HTTP status and error codes, hosts and ports are kept.
 *
 * Reasons come from customers' jobs and may be hostile. Every expression below reads each
 * character a bounded number of times: either its length is fixed, or it takes a whole run of
 * characters and the next match starts after it.
 */

/** How far back a value's meaning is looked up, as in `status code 404` or `"code": "23505"`. */
const CONTEXT_LENGTH = 40

const URL_CREDENTIALS = /:\/\/[^\s/?#@]{1,256}@/g
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const TIMESTAMP =
  /\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:[.,]\d{1,9})?)?(?: ?(?:Z|UTC|[+-]\d\d:?\d\d))?)?/g
const CLOCK_TIME = /(?<![\w:.])\d\d:\d\d:\d\d(?:[.,]\d{1,9})?(?![\w:])/g
const IP_ADDRESS = /(?<![\w.])\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?![\w.]*\w)|(?<![\w:])::1(?!\w)/g
const RUN = /[^\s"'`<>()[\]{},;|]+/g
const WORD = /[A-Za-z0-9]+/g
const TOKEN = /[A-Za-z0-9_-]{16,}/g
const REPEATED = /<(\w+)>(?:[,.] ?<\1>)+/g

/** Text that names the cause. It is found first, so that no part of it is taken for an id. */
const NAMED = new RegExp(
  [
    // A URL, also mongodb://a:1,b:2/db and http://[::1]:80/. Lists in its query belong to the query.
    String.raw`(?<scheme>[a-z][a-z0-9+.-]{1,20}):\/\/(?<authority>(?:\[[^\s\]]{1,64}\])?[^\s/?#"'\`<>()[\]{};|\\]*)(?<path>[^\s?#"'\`<>()[\]{},;|]*)(?<query>[?#][^\s"'\`<>(){}]*)?`,
    // The server that could not be reached: connect ECONNREFUSED redis:6379
    String.raw`(?<=\b(?:ECONN[A-Z]{1,12}|ETIMEDOUT|EHOST[A-Z]{1,12}|ENET[A-Z]{1,12}|ENOTFOUND|EAI_[A-Z]{1,12}|EADDR[A-Z]{1,12}|EPIPE) )(?=\d*[^\d\s])(?:\[[^\s\]]{1,64}\])?[^\s"'\`<>()[\]{},;|]*`,
    String.raw`(?<=\b(?:connect|connection|connecting|connected) (?:to )?|\b(?:host|server) )[a-z][\w.-]*:\d{1,5}(?!\w)`,
    // reading 'address2', column "field1234", module './user12345'
    String.raw`(?<=(?:reading|setting|property|attribute|field|column|relation|table|index|constraint|function|method|module|package|variable|parameter|param|argument|option) ?["'\`])(?<name>(?=[^\s"'\`]{0,99}[a-z])[a-z_$@./-][^\s"'\`<>]{0,199})`,
  ].join('|'),
  'gi'
)
/** An id in the place of a name, as in `argument "a50e8400-…"` */
const ONLY_UUID = new RegExp(`^${UUID.source}$`, 'i')
/** `localhost:5432`, `db.internal:6379`: another port is another service. */
const BEFORE_PORT = /(?:<ip>|localhost|[a-z0-9-]\.[a-z][a-z0-9-]{1,20}):$/i
/** Systems hand out ports from here on for the near end of a connection. */
const FIRST_EPHEMERAL_PORT = 32_768

const SEPARATOR = String.raw`[\s:=>#("'\[\\_-]{0,6}`
/** `status code 302`, `"code": "23505"`, `[Errno 111]`, `SQLSTATE[HY000] [2002]`, `WinError 10061`. */
const BEFORE_CODE = new RegExp(
  String.raw`(?:(?<!bar|zip|post)code|status|errno|hresult|sqlstate(?:\[\w{5}\]:? ?)?)${SEPARATOR}$`,
  'i'
)
/** Words that often come before a code, and sometimes before a value. */
const BEFORE_SHORT_CODE = new RegExp(
  String.raw`(?:error|err|\b(?:exit|exited with|signal|https?|port|ora|tns|pls|njs|dpi|dpy))${SEPARATOR}$|error \d{1,6} \($|\(#$|^#$`,
  'i'
)
const BEFORE_RESPONSE_STATUS = new RegExp(
  `(?:returned|responded|responded with|response)${SEPARATOR}$`,
  'i'
)
/** `550 5.1.1 User unknown`: the second code of a mail server. */
const MAIL_STATUS = /\b[245]\d\d[ -]$/
const INSIDE_MAIL_STATUS = /\b[245]\d\d[ -][245]\.(?:\d{1,3}\.)?$/

function countDigits(word: string): number {
  let digits = 0
  for (let i = 0; i < word.length; i++) {
    const code = word.charCodeAt(i)
    if (code >= 48 && code <= 57) digits++
  }
  return digits
}

function isCode(word: string, before: string, after: string): boolean {
  const { length } = word
  if (BEFORE_CODE.test(before) && length <= 12) return true
  if (countDigits(word) < length) return false
  if (/^[45]\d\d$/.test(word)) {
    // Not the cents of 0.500 and not the id in /users/500
    return !/\d\.$|[A-Za-z_>-]\/$/.test(before) || BEFORE_SHORT_CODE.test(before)
  }
  if (length <= 6 && BEFORE_SHORT_CODE.test(before)) return true
  if (length === 3 && BEFORE_RESPONSE_STATUS.test(before)) return true
  if (length <= 5 && BEFORE_PORT.test(before)) return Number(word) < FIRST_EPHEMERAL_PORT
  if (length > 3) return false
  return (
    INSIDE_MAIL_STATUS.test(before) || (MAIL_STATUS.test(before) && /^\.\d{1,3}\.\d/.test(after))
  )
}

function maskWord(word: string, before: string, after: string): string {
  const digits = countDigits(word)
  if (digits === 0 || isCode(word, before, after)) return word
  if (digits === word.length) {
    // us-east-1, shard_2, gpt-4: a small number tied to a name is part of it.
    return word.length <= 2 && /[A-Za-z][-_]$/.test(before) ? word : '<n>'
  }
  // Windows and COM errors: 0x80070005, 0xC0000005
  if (/^0x[8c][0-9a-f]{7}$/i.test(word)) return word
  if (/^0x[0-9a-f]+$/i.test(word)) return '<id>'
  if (word.length >= 8 && /^[0-9a-f]+$/i.test(word)) return '<id>'
  // 30000ms, 5MB. The digit in 4xx and 5xx is a status class.
  const quantity = /^\d+([a-z]{1,3})$/i.exec(word)
  if (quantity) return /^\dxx$/i.test(word) ? word : `<n>${quantity[1]}`
  // user12345, but not P2002, sha256 or AADSTS50011
  const numbered = /^([A-Za-z][a-z]+)\d{5,}$/.exec(word)
  if (numbered) return `${numbered[1]}<n>`
  const scattered = /\d[A-Za-z]+\d/.test(word) || digits * 2 > word.length
  return word.length >= 10 && scattered ? '<id>' : word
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

/** Ids such as V1StGXR8_Z5jdHi6B-myT, whose parts alone could be names. */
function maskTokens(run: string): string {
  return run.replace(TOKEN, (token) =>
    /[a-z]/.test(token) && /[A-Z]/.test(token) && (token.match(/\d+/g)?.length ?? 0) >= 3
      ? '<id>'
      : token
  )
}

const TRAILING_PUNCTUATION = '.,;:!]'

/** Keeps which host and endpoint failed, but not the query. */
function maskUrl({ scheme, authority, path, query = '' }: Record<string, string>): string {
  const host = authority.slice(authority.lastIndexOf('@') + 1)
  let end = query.length
  while (end > 1 && TRAILING_PUNCTUATION.includes(query[end - 1])) end--
  return `${scheme}://${host}${maskWords(maskTokens(maskFixedForms(path)), 'host')}${
    query && '?<query>'
  }${query.slice(end)}`
}

function isEmail(run: string): boolean {
  const at = run.indexOf('@')
  if (at < 1) return false
  const dot = run.lastIndexOf('.')
  return dot > at + 1 && /^[a-z]{2,}[.:!?]*$/i.test(run.slice(dot + 1))
}

function maskRuns(text: string): string {
  return text.replace(RUN, (run, offset: number) => {
    if (isEmail(run)) return '<email>'
    const before = text.slice(Math.max(0, offset - CONTEXT_LENGTH), offset)
    // Base64 ends in padding
    if (/^[A-Za-z0-9+/]{12,}={1,2}$/.test(run) && /\d/.test(run)) return '<id>'
    const end = offset + run.length
    return maskWords(maskTokens(run), before, text.slice(end, end + CONTEXT_LENGTH))
  })
}

function maskFixedForms(text: string): string {
  return text
    .replace(UUID, '<id>')
    .replace(TIMESTAMP, '<time>')
    .replace(CLOCK_TIME, '<time>')
    .replace(IP_ADDRESS, '<ip>')
}

/** Returns null for a job that failed without a reason. */
export function toFailurePattern(reason: string | null | undefined): string | null {
  const text = reason?.replace(/\s+/g, ' ').trim()
  if (!text) return null
  const readable = text.replace(URL_CREDENTIALS, '://')
  let pattern = ''
  let end = 0
  for (const match of readable.matchAll(NAMED)) {
    const [span] = match
    const { scheme, name } = match.groups ?? {}
    // Ids and addresses in the place of a name are masked with the text around them.
    if (name && (ONLY_UUID.test(name) || isEmail(name))) continue
    pattern += maskRuns(maskFixedForms(readable.slice(end, match.index)))
    pattern += scheme ? maskUrl(match.groups as Record<string, string>) : span
    end = match.index + span.length
  }
  pattern += maskRuns(maskFixedForms(readable.slice(end)))
  return pattern.replace(REPEATED, '<$1>')
}
