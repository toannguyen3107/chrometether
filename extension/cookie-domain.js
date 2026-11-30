// Cookie Domain rules (RFC 6265 section 5.3, steps 5-6) with the full Public Suffix List.
// Single implementation shared by the extension and the hub (src/cdp-hub/public-suffix.js re-exports it).
import { getPublicSuffix, parse } from './vendor/tldts.esm.min.js';

export function normalizeCookieDomain(value) {
  return String(value ?? '').trim().toLowerCase().replace(/^\.+/, '');
}

export function isIpHost(host) {
  const h = normalizeCookieDomain(host);
  return Boolean(h) && parse(h).isIp === true;
}

/** True for "com", "co.uk", "github.io" ... (ICANN and private PSL sections) and for empty input. */
export function isPublicSuffixDomain(domain) {
  const d = normalizeCookieDomain(domain);
  if (!d) return true;
  if (isIpHost(d)) return false;
  return getPublicSuffix(d, { allowPrivateDomains: true }) === d;
}

/**
 * Resolve a Set-Cookie Domain attribute for a request host.
 * Returns { domain, hostOnly } when the cookie may be stored, or null when it must be ignored.
 */
export function resolveCookieDomain(requestHost, domainAttr) {
  const host = normalizeCookieDomain(requestHost);
  if (!host) return null;
  const attr = domainAttr === undefined || domainAttr === null ? '' : normalizeCookieDomain(domainAttr);
  if (!attr) return { domain: host, hostOnly: true };
  if (isIpHost(host)) {
    return attr === host ? { domain: host, hostOnly: true } : null;
  }
  if (isPublicSuffixDomain(attr)) {
    // A public suffix may only become a host-only cookie on that exact host.
    return attr === host ? { domain: host, hostOnly: true } : null;
  }
  if (host === attr || host.endsWith(`.${attr}`)) {
    return { domain: attr, hostOnly: false };
  }
  return null;
}

/** Filter for cookies coming from storage or another process (hub <-> extension sync). */
export function isStorableCookie(cookie) {
  if (!cookie || !cookie.name || !cookie.domain) return false;
  return Boolean(cookie.hostOnly) || !isPublicSuffixDomain(cookie.domain);
}
