// The hub uses the extension's implementation so both sides apply identical cookie-domain rules.
export {
  isIpHost,
  isPublicSuffixDomain,
  isStorableCookie,
  normalizeCookieDomain,
  resolveCookieDomain
} from '../../extension/cookie-domain.js';
