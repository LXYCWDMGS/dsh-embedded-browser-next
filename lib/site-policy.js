/**
 * Site authorization rules: which domains the AI may touch, and how cookies
 * roll up into the site rows the Settings drawer shows.
 *
 * Pure logic, no I/O. The host persists the list in
 * `$DSH_HOME/embedded-browser/settings.json` as `blockedDomains`; the router
 * consults it on every tool call, and the settings routes merge it with the
 * cookies actually present in the persistent profile.
 *
 * A rule is a domain and always covers its whole subtree: `discord.com` matches
 * `discord.com` and `a.b.discord.com`, but never `notdiscord.com`. This is
 * deliberately host-based (no paths, no schemes) so a person can revoke a site
 * in one click without reasoning about URL shapes.
 *
 * @module dsh-embedded-browser/site-policy
 */

/**
 * Second-level labels under country-code TLDs that make a cookie's "root"
 * three labels long. This is a deliberately small, dependency-free subset of
 * the Public Suffix List: enough for the common `co.uk`/`com.cn` shapes a site
 * list has to display sensibly, without shipping a multi-megabyte table.
 */
const SECOND_LEVEL_SUFFIXES = new Set([
  'ac.cn', 'ac.jp', 'ac.kr', 'ac.uk', 'co.in', 'co.jp', 'co.kr', 'co.nz', 'co.uk', 'co.za',
  'com.au', 'com.br', 'com.cn', 'com.hk', 'com.mx', 'com.sg', 'com.tw', 'com.ua', 'com.vn',
  'edu.au', 'edu.cn', 'edu.hk', 'edu.sg', 'edu.tw', 'gov.cn', 'gov.hk', 'gov.uk', 'gov.au',
  'net.au', 'net.cn', 'net.hk', 'net.tw', 'org.au', 'org.cn', 'org.hk', 'org.tw', 'org.uk',
  'ne.jp', 'or.jp', 'or.kr', 'gouv.fr', 'asso.fr', 'com.ar', 'com.co', 'com.my', 'com.ph',
  'com.pk', 'com.sa', 'com.tr', 'co.id', 'co.il', 'co.th', 'in.th', 'com.eg', 'com.ng',
])

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/

/**
 * Normalize a domain, host, or URL-ish host input.
 *
 * Lowercases, removes a leading `*.` or leading/trailing dots, drops a port
 * (and userinfo/path/query when a bolder string is handed in), and unwraps a
 * bracketed IPv6 literal. Returns `''` for anything that cannot be a host, so
 * callers can treat the empty string as "no valid rule" instead of persisting
 * junk that silently matches nothing.
 *
 * @param value - the domain or host string to normalize.
 * @returns canonical lowercase host without port or leading dot, or `''`.
 */
export function normalizeDomain(value) {
  let raw = String(value ?? '').trim().toLowerCase()
  if (raw === '') return ''
  if (raw.startsWith('//') || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      raw = new URL(raw.startsWith('//') ? `https:${raw}` : raw).hostname
    } catch {
      return ''
    }
  } else {
    raw = raw.split(/[/?#]/)[0]
    raw = raw.slice(raw.lastIndexOf('@') + 1)
  }
  raw = raw.trim()
  let bracketed = false
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    if (end < 0) return ''
    raw = raw.slice(1, end)
    bracketed = true
  } else {
    const colon = raw.lastIndexOf(':')
    if (colon > 0 && raw.indexOf(':') === colon) raw = raw.slice(0, colon)
  }
  raw = raw.replace(/^\*\./, '').replace(/^\.+/, '').replace(/\.+$/, '')
  if (raw === '') return ''
  if (/[\s/?#@\\]/.test(raw)) return ''
  if (bracketed !== true && raw.includes(':')) return ''
  return raw
}

/**
 * Extract the host from a URL, or normalize a bare host string.
 *
 * Opaque schemes (`about:blank`, `data:`, `blob:`, `javascript:`) have no
 * blockable host and return `''`. Strings without a scheme are treated as
 * hosts (paths accepted for convenience), so both `new URL(...).href` and the
 * trimmed address bar text work.
 *
 * @param urlOrHost - absolute URL or host string.
 * @returns normalized host, or `''` when there is none.
 */
export function hostOfUrl(urlOrHost) {
  const raw = String(urlOrHost ?? '').trim()
  if (raw === '') return ''
  if (raw.startsWith('//') || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      return normalizeDomain(new URL(raw.startsWith('//') ? `https:${raw}` : raw).hostname)
    } catch {
      return ''
    }
  }
  // A scheme without `//` is either opaque (`about:blank`) or a host:port that
  // merely looks like one (`example.com:8443`). Only the former has no host.
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[^/:]+:\d+(?:$|[/?#])/.test(raw)) {
    try {
      return normalizeDomain(new URL(raw).hostname)
    } catch {
      return ''
    }
  }
  return normalizeDomain(raw)
}

/**
 * Normalize a persisted rule list: drop invalid entries, dedupe, keep order.
 *
 * @param list - untrusted value from settings.json or an HTTP body.
 * @returns new array of lowercase rule domains.
 */
export function normalizeBlockedDomains(list) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const item of list) {
    const domain = normalizeDomain(item)
    if (domain === '' || seen.has(domain)) continue
    seen.add(domain)
    out.push(domain)
  }
  return out
}

/**
 * Which rule (if any) revokes this URL or host.
 *
 * @param urlOrHost - page URL or bare host to test.
 * @param blockedDomains - rules the user revoked.
 * @returns the matching normalized rule, or `undefined` when allowed.
 */
export function matchBlockedRule(urlOrHost, blockedDomains) {
  const host = hostOfUrl(urlOrHost)
  if (host === '') return undefined
  if (!Array.isArray(blockedDomains)) return undefined
  for (const item of blockedDomains) {
    const rule = normalizeDomain(item)
    if (rule === '') continue
    if (host === rule || host.endsWith(`.${rule}`)) return rule
  }
  return undefined
}

/**
 * Whether the AI is banned from a URL or host.
 *
 * @param urlOrHost - page URL or bare host to test.
 * @param blockedDomains - rules the user revoked.
 * @returns true when any rule covers the host.
 */
export function isDomainBlocked(urlOrHost, blockedDomains) {
  return matchBlockedRule(urlOrHost, blockedDomains) !== undefined
}

/**
 * Root-domain grouping for the cookie inventory.
 *
 * `Storage.getCookies` reports `.example.com` for a domain cookie and
 * `accounts.example.com` for a host-only one; the Settings drawer wants one
 * row per site a person recognizes. This collapses subdomains to the
 * registrable root (`example.com`, `example.co.uk`) and leaves IPs,
 * `localhost`, and single-label hosts alone. It is separate from
 * {@link normalizeDomain} on purpose: a *rule* may target `mail.example.com`
 * and must stay narrow.
 *
 * @param value - cookie domain (leading dot allowed) or hostname.
 * @returns root domain for display and grouping.
 */
export function cookieGroupDomain(value) {
  let host = normalizeDomain(value)
  if (host === '') return ''
  if (host.startsWith('www.') && host.split('.').length === 3) host = host.slice(4)
  if (host.includes(':') || host === 'localhost' || IPV4.test(host)) return host
  const parts = host.split('.')
  if (parts.length <= 2) return host
  const lastTwo = parts.slice(-2).join('.')
  if (SECOND_LEVEL_SUFFIXES.has(lastTwo)) return parts.slice(-3).join('.')
  return lastTwo
}

/**
 * Build the `sites` array the settings API returns.
 *
 * Aggregates cookie counts per root domain, then merges every blocked rule so
 * a site the user revoked *before* logging in still shows up as an unchecked
 * row. Each row's `blocked` flag is evaluated against the full rule list, not
 * merely the row's own domain: a rule for a parent covers subdomain rows.
 *
 * @param cookies - raw CDP cookies (`{ domain }` objects); other fields ignored.
 * @param blockedDomains - rules in force.
 * @returns sorted `{ domain, cookieCount, blocked }[]`.
 */
export function buildSiteInventory(cookies, blockedDomains) {
  const rules = normalizeBlockedDomains(blockedDomains)
  const counts = new Map()
  for (const cookie of Array.isArray(cookies) ? cookies : []) {
    const domain = cookieGroupDomain(cookie?.domain)
    if (domain === '') continue
    counts.set(domain, (counts.get(domain) ?? 0) + 1)
  }
  const rows = new Map()
  for (const [domain, cookieCount] of counts) {
    rows.set(domain, { domain, cookieCount, blocked: isDomainBlocked(domain, rules) })
  }
  for (const rule of rules) {
    if (rows.has(rule) !== true) rows.set(rule, { domain: rule, cookieCount: 0, blocked: true })
  }
  return [...rows.values()].sort((a, b) => (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0))
}
