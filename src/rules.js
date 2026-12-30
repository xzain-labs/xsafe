/**
 * Destination and cosmetic rules for the session blocker.
 *
 * Two levels, named the way a browser blocker names them:
 *   standard   ads and the tracking that exists to measure them.
 *   aggressive standard plus annoyances, anti-adblock, push nags, social
 *              widgets and the cosmetic selectors most likely to hide
 *              something a site actually needs.
 *
 * This is a hand-written rule set, not an EasyList parser: the syntax here is
 * our own and every rule is reviewable in one file. SPEC §8.5 records what the
 * full engine adds.
 */

const ADS = 'ads';
const TRACKING = 'tracking';
const ANNOYANCE = 'annoyance';

export const DOMAIN_RULES = [
  // --- ads
  { domain: 'doubleclick.net', level: 'standard', category: ADS },
  { domain: 'googleadservices.com', level: 'standard', category: ADS },
  { domain: 'googlesyndication.com', level: 'standard', category: ADS },
  { domain: 'adservice.google.com', level: 'standard', category: ADS },
  { domain: '2mdn.net', level: 'standard', category: ADS },
  { domain: 'amazon-adsystem.com', level: 'standard', category: ADS },
  { domain: 'adnxs.com', level: 'standard', category: ADS },
  { domain: 'adsrvr.org', level: 'standard', category: ADS },
  { domain: 'criteo.com', level: 'standard', category: ADS },
  { domain: 'criteo.net', level: 'standard', category: ADS },
  { domain: 'pubmatic.com', level: 'standard', category: ADS },
  { domain: 'rubiconproject.com', level: 'standard', category: ADS },
  { domain: 'openx.net', level: 'standard', category: ADS },
  { domain: 'casalemedia.com', level: 'standard', category: ADS },
  { domain: 'smartadserver.com', level: 'standard', category: ADS },
  { domain: 'adform.net', level: 'standard', category: ADS },
  { domain: 'bidswitch.net', level: 'standard', category: ADS },
  { domain: '33across.com', level: 'standard', category: ADS },
  { domain: 'gumgum.com', level: 'standard', category: ADS },
  { domain: 'indexexchange.com', level: 'standard', category: ADS },
  { domain: 'media.net', level: 'standard', category: ADS },
  { domain: 'sovrn.com', level: 'standard', category: ADS },
  { domain: 'teads.tv', level: 'standard', category: ADS },
  { domain: 'yieldmo.com', level: 'standard', category: ADS },
  { domain: 'zedo.com', level: 'standard', category: ADS },
  { domain: 'adsafeprotected.com', level: 'standard', category: ADS },
  { domain: 'moatads.com', level: 'standard', category: ADS },
  { domain: 'lijit.com', level: 'standard', category: ADS },
  { domain: 'districtm.io', level: 'standard', category: ADS },
  { domain: 'spotxchange.com', level: 'standard', category: ADS },
  { domain: 'tremorhub.com', level: 'standard', category: ADS },
  { domain: 'outbrain.com', level: 'standard', category: ADS },
  { domain: 'taboola.com', level: 'standard', category: ADS },

  // --- tracking
  { domain: 'google-analytics.com', level: 'standard', category: TRACKING },
  { domain: 'scorecardresearch.com', level: 'standard', category: TRACKING },
  { domain: 'quantserve.com', level: 'standard', category: TRACKING },
  { domain: 'bluekai.com', level: 'standard', category: TRACKING },
  { domain: 'demdex.net', level: 'standard', category: TRACKING },
  { domain: 'exelator.com', level: 'standard', category: TRACKING },
  { domain: 'krxd.net', level: 'standard', category: TRACKING },
  { domain: 'everesttech.net', level: 'standard', category: TRACKING },
  { domain: 'omtrdc.net', level: 'standard', category: TRACKING },
  { domain: 'hotjar.com', level: 'standard', category: TRACKING },
  { domain: 'fullstory.com', level: 'standard', category: TRACKING },
  { domain: 'mixpanel.com', level: 'standard', category: TRACKING },

  // --- aggressive: popunders, push nags, anti-adblock, social widgets
  { domain: 'popads.net', level: 'aggressive', category: ANNOYANCE },
  { domain: 'popcash.net', level: 'aggressive', category: ANNOYANCE },
  { domain: 'propellerads.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'onclckds.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'adcash.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'revcontent.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'mgid.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'zergnet.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'onesignal.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'pushengage.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'izooto.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'blockadblock.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'pagefair.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'addthis.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'sharethis.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'sumo.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'disqus.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'connect.facebook.net', level: 'aggressive', category: ANNOYANCE },
  { domain: 'platform.twitter.com', level: 'aggressive', category: ANNOYANCE },
  { domain: 'mc.yandex.ru', level: 'aggressive', category: TRACKING },
  { domain: 'top-fwz1.mail.ru', level: 'aggressive', category: TRACKING },
  { domain: 'nr-data.net', level: 'aggressive', category: TRACKING },
  { domain: 'bugsnag.com', level: 'aggressive', category: TRACKING },
];

export const COSMETIC_RULES = [
  { selector: '.adsbygoogle', level: 'standard' },
  { selector: 'ins.adsbygoogle', level: 'standard' },
  { selector: '[id^="google_ads"]', level: 'standard' },
  { selector: '[id^="div-gpt-ad"]', level: 'standard' },
  { selector: '[id*="banner-ad"]', level: 'standard' },
  { selector: '[class*="advertisement"]', level: 'standard' },
  { selector: '[class*="ad-banner"]', level: 'standard' },
  { selector: '[class*="ad-slot"]', level: 'standard' },
  { selector: '[class*="ad-unit"]', level: 'standard' },
  { selector: '[data-ad-slot]', level: 'standard' },
  { selector: '[data-ad-client]', level: 'standard' },
  { selector: 'iframe[src*="doubleclick.net"]', level: 'standard' },
  { selector: 'iframe[src*="googlesyndication.com"]', level: 'standard' },

  { selector: '[class*="sponsored"]', level: 'aggressive' },
  { selector: '[class*="promoted"]', level: 'aggressive' },
  { selector: '[id*="taboola"]', level: 'aggressive' },
  { selector: '[class*="outbrain"]', level: 'aggressive' },
  { selector: '[class*="sticky-ad"]', level: 'aggressive' },
  { selector: '[class*="interstitial"]', level: 'aggressive' },
  { selector: '[class*="newsletter-popup"]', level: 'aggressive' },
  { selector: '[class*="push-notification"]', level: 'aggressive' },
  { selector: '[id*="onesignal"]', level: 'aggressive' },
  { selector: '[class*="social-share"]', level: 'aggressive' },
  { selector: '[class*="share-buttons"]', level: 'aggressive' },
  { selector: '[class*="cookie-banner"]', level: 'aggressive' },
];

export const LEVELS = ['standard', 'aggressive'];

/** Rules in force at a level: standard is a subset of aggressive. */
export function rulesFor(level) {
  const wanted = LEVELS.indexOf(level) === -1 ? 'standard' : level;
  const domains = DOMAIN_RULES.filter((rule) => (wanted === 'aggressive' ? true : rule.level === 'standard')).map(
    (rule) => rule.domain,
  );
  const cosmetic = COSMETIC_RULES.filter((rule) => (wanted === 'aggressive' ? true : rule.level === 'standard')).map(
    (rule) => rule.selector,
  );
  return { level: wanted, domains, cosmetic };
}

/** What each level does, with counts, so the difference is visible in the UI. */
export function summary() {
  const standard = rulesFor('standard');
  const aggressive = rulesFor('aggressive');
  return {
    standard: {
      domains: standard.domains.length,
      cosmetic: standard.cosmetic.length,
      adds: null,
    },
    aggressive: {
      domains: aggressive.domains.length,
      cosmetic: aggressive.cosmetic.length,
      adds: {
        domains: aggressive.domains.length - standard.domains.length,
        cosmetic: aggressive.cosmetic.length - standard.cosmetic.length,
      },
    },
  };
}

export function isBlockedHost(host, domains) {
  const target = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!target) return false;
  return domains.some((domain) => target === domain || target.endsWith(`.${domain}`));
}

/**
 * The decision the service worker makes for one request. Returns the rule that
 * blocked it, or null. `enabled: false` never blocks.
 */
export function blockedRequest(url, config, domains = null) {
  if (!config || !config.enabled) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const list = domains || rulesFor(config.level).domains;
  const host = parsed.hostname.toLowerCase();
  const rule = list.find((domain) => host === domain || host.endsWith(`.${domain}`));
  return rule ? { host, rule } : null;
}
