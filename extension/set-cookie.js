import { resolveCookieDomain } from './cookie-domain.js';

export function domainMatches(requestHost, cookieDomain, hostOnly = false) {
  const host = String(requestHost || '').toLowerCase().replace(/^\.+/, '');
  const dom = String(cookieDomain || '').toLowerCase().replace(/^\.+/, '');
  if (!host || !dom) return false;
  if (host === dom) return true;
  if (hostOnly) return false;
  return host.endsWith(`.${dom}`);
}

export function computeDefaultCookiePath(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/') || pathname === '/') {
    return '/';
  }
  const lastSlash = pathname.lastIndexOf('/');
  return lastSlash <= 0 ? '/' : pathname.slice(0, lastSlash);
}

export function parseSetCookieHeaderLocal(setCookieStr, requestUrl) {
  if (typeof setCookieStr !== 'string' || !setCookieStr.trim()) return null;
  let parsedUrl;
  try {
    parsedUrl = new URL(requestUrl);
  } catch {
    return null;
  }

  const parts = setCookieStr.split(';').map(p => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const firstEq = parts[0].indexOf('=');
  if (firstEq <= 0) return null;

  const name = parts[0].slice(0, firstEq).trim();
  const value = parts[0].slice(firstEq + 1).trim();
  if (!name) return null;

  const reqHost = parsedUrl.hostname.toLowerCase();
  let domainAttr = null;
  let path = computeDefaultCookiePath(parsedUrl.pathname);
  let secure = false;
  let httpOnly = false;
  let sameSite = 'Lax';
  let expires = null;
  let hasMaxAge = false;

  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    const eqIdx = part.indexOf('=');
    const attrName = (eqIdx === -1 ? part : part.slice(0, eqIdx)).trim().toLowerCase();
    const attrVal = eqIdx === -1 ? '' : part.slice(eqIdx + 1).trim();

    if (attrName === 'domain') {
      // RFC 6265 section 5.2.3: an empty value is ignored; the last Domain attribute wins.
      if (attrVal) domainAttr = attrVal;
    } else if (attrName === 'path' && attrVal) {
      path = attrVal.startsWith('/') ? attrVal : computeDefaultCookiePath(parsedUrl.pathname);
    } else if (attrName === 'secure') {
      secure = true;
    } else if (attrName === 'httponly') {
      httpOnly = true;
    } else if (attrName === 'samesite' && attrVal) {
      const lower = attrVal.toLowerCase();
      sameSite = lower === 'strict' ? 'Strict' : lower === 'none' ? 'None' : 'Lax';
    } else if (attrName === 'max-age' && attrVal !== '') {
      const sec = Number.parseInt(attrVal, 10);
      if (!Number.isNaN(sec)) {
        hasMaxAge = true;
        expires = sec <= 0 ? 0 : Date.now() + sec * 1000;
      }
    } else if (attrName === 'expires' && attrVal && !hasMaxAge) {
      const ts = Date.parse(attrVal);
      if (!Number.isNaN(ts)) expires = ts;
    }
  }

  const resolved = resolveCookieDomain(reqHost, domainAttr);
  if (!resolved) return null;
  const { domain, hostOnly } = resolved;

  const isHttps = parsedUrl.protocol === 'https:' || parsedUrl.protocol === 'wss:';
  if (name.startsWith('__Secure-') && (!secure || !isHttps)) {
    return null;
  }
  if (name.startsWith('__Host-') && (!secure || !isHttps || domainAttr !== null || !hostOnly || path !== '/')) {
    return null;
  }

  return {
    name,
    value,
    domain,
    hostOnly,
    path,
    secure,
    httpOnly,
    sameSite,
    expires,
    createdAt: Date.now()
  };
}
