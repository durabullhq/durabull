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

/** What follows is the server that could not be reached: `connect ECONNREFUSED redis:6379`. */
const UNREACHABLE =
  /\b(?:ECONN[A-Z]+|ETIMEDOUT|EHOST[A-Z]+|ENET[A-Z]+|ENOTFOUND|EAI_[A-Z]+|EADDR[A-Z]+|EPIPE) $/
const CONNECTING = /\b(?:connect|connection|connecting|connected) (?:to )?$|\b(?:host|server) $/i
const HOST_AND_PORT = /^[a-z][\w.-]*:\d{1,5}[.:]?$/i
/** `localhost:5432`, `db.internal:6379`: another port is another service. */
const BEFORE_PORT = /(?:<ip>|localhost|[a-z0-9-]\.[a-z][a-z0-9-]{1,20}):$/i
/** Systems hand out ports from here on for the near end of a connection. */
const FIRST_EPHEMERAL_PORT = 32_768

/** `reading 'address2'`, `column "field1234"`: the name is the cause, whatever it looks like. */
const BEFORE_NAME =
  /(?:reading|setting|property|attribute|field|column|relation|table|index|constraint|function|method|module|package|variable|parameter|param|argument|option) ?["'`]$/i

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

/** Keeps which host and endpoint failed. Credentials and the query never reach the pattern. */
function maskUrl(run: string, schemeEnd: number): string {
  const rest = run.slice(schemeEnd + 3)
  const authorityEnd = rest.search(/[/?#]/)
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd)
  const tail = authorityEnd === -1 ? '' : rest.slice(authorityEnd)
  const queryStart = tail.search(/[?#]/)
  const path = queryStart === -1 ? tail : tail.slice(0, queryStart)
  const host = authority.slice(authority.lastIndexOf('@') + 1)
  return `${run.slice(0, schemeEnd)}://${host}${maskWords(maskTokens(path), 'host')}${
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
    const before = text.slice(Math.max(0, offset - CONTEXT_LENGTH), offset)
    if (UNREACHABLE.test(before) && /\D/.test(run)) return run
    if (CONNECTING.test(before) && HOST_AND_PORT.test(run)) return run
    if (BEFORE_NAME.test(before) && /^[A-Za-z_$@]/.test(run)) return run
    // Base64 ends in padding
    if (/^[A-Za-z0-9+/]{12,}={1,2}$/.test(run) && /\d/.test(run)) return '<id>'
    const end = offset + run.length
    return maskWords(maskTokens(run), before, text.slice(end, end + CONTEXT_LENGTH))
  })
}

/** Returns null for a job that failed without a reason. */
export function toFailurePattern(reason: string | null | undefined): string | null {
  const text = reason?.replace(/\s+/g, ' ').trim()
  if (!text) return null
  const withoutFixedForms = text
    .replace(URL_CREDENTIALS, '://')
    .replace(UUID, '<id>')
    .replace(TIMESTAMP, '<time>')
    .replace(CLOCK_TIME, '<time>')
    .replace(IP_ADDRESS, (ip, offset: number, all: string) => {
      const before = all.slice(Math.max(0, offset - CONTEXT_LENGTH), offset)
      // The server that failed, not one of many clients
      return before.endsWith('://') || UNREACHABLE.test(before) ? ip : '<ip>'
    })
  return maskRuns(withoutFixedForms).replace(REPEATED, '<$1>')
}
