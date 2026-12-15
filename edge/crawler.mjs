// CRAWLER COUNT FOR PANDORA'S ROUTER (BOTCOUNT1, 2026-12-14). Copied from In My Backyard's
// lib/crawler.mjs; only the site name, the public hosts and these site lines differ.
//
// Whit, 2026-12-12: "i want max analytics gathering across all my properties and products." The
// page's visit count is a browser script, and crawlers run no scripts, so a crawler fetching a page
// is counted here, on the server, in middleware.js (Vercel Routing Middleware; it only counts and never answers). Ported from hoplight.ai's own count
// (hoplight-site/src/lib/crawler.ts, live there since 2026-12-14): the same fixed crawler list, the
// same page test, the same row. Tested in test/crawler-test.mjs.
//
// What is sent, per counted fetch: kind 'event', tool 'pandoras-router', action 'bot', the page path without
// its query, and props { host, bot, kind }. `bot` is a canonical name from the fixed list below (or
// 'other'), never the label the caller sent; no visitor address, no header is passed on.
//
// Where it goes: hoplight.ai's public signal route, server to server, with no Origin header (that
// route lets a request with no Origin post) and no secret. This project holds no store settings and
// none are to be added.
//
// Rules: it never slows or breaks a page. A person's request is classified and left alone; the post
// runs after the answer (the platform's waitUntil), times out after 3 seconds and swallows every
// error. With no waitUntil (a test, the local server) nothing is sent.
//
// LOSS IS ACCEPTED: hoplight.ai takes at most 150 posts per sending address per ten minutes, so a
// crawl burst loses the rows past that. There are no retries and no queue, on purpose.
//
// The list was checked on 2026-12-14 (hoplight.ai's lane) against each company's own crawler page
// where one exists. Google-Extended and Applebot-Extended are left out on purpose: both are robots.txt
// tokens only and never appear as a caller's label. Names marked "unverified" had no first-party page
// that could be read that day.

// Order matters only where one label carries two names (iMessage's previewer, first).
// Each entry: [canonical name, kind, lower-case substring that identifies it].
const LIST = [
  // AI systems' crawlers and fetchers
  ['GPTBot', 'ai', 'gptbot'], // OpenAI
  ['OAI-SearchBot', 'ai', 'oai-searchbot'], // OpenAI
  ['ChatGPT-User', 'ai', 'chatgpt-user'], // OpenAI
  ['ClaudeBot', 'ai', 'claudebot'], // Anthropic
  ['Claude-User', 'ai', 'claude-user'], // Anthropic
  ['Claude-SearchBot', 'ai', 'claude-searchbot'], // Anthropic
  ['PerplexityBot', 'ai', 'perplexitybot'], // Perplexity
  ['Perplexity-User', 'ai', 'perplexity-user'], // Perplexity
  ['Amazonbot', 'ai', 'amazonbot'], // Amazon
  ['Amzn-SearchBot', 'ai', 'amzn-searchbot'], // Amazon
  ['Amzn-User', 'ai', 'amzn-user'], // Amazon
  ['Bytespider', 'ai', 'bytespider'], // ByteDance, unverified
  ['CCBot', 'ai', 'ccbot'], // Common Crawl
  ['meta-externalagent', 'ai', 'meta-externalagent'], // Meta
  ['meta-externalfetcher', 'ai', 'meta-externalfetcher'], // Meta
  ['meta-webindexer', 'ai', 'meta-webindexer'], // Meta
  ['DuckAssistBot', 'ai', 'duckassistbot'], // DuckDuckGo
  ['MistralAI-User', 'ai', 'mistralai-user'], // Mistral
  ['MistralAI-Index', 'ai', 'mistralai-index'], // Mistral
  ['MistralAI-Training', 'ai', 'mistralai-training'], // Mistral
  // Search engines
  ['Googlebot', 'search', 'googlebot'], // Google (also Googlebot-Image, -Video, -News)
  ['Bingbot', 'search', 'bingbot'], // Microsoft, unverified
  ['DuckDuckBot', 'search', 'duckduckbot'], // DuckDuckGo
  ['Applebot', 'search', 'applebot'], // Apple
  ['YandexBot', 'search', 'yandexbot'], // Yandex
  ['Baiduspider', 'search', 'baiduspider'], // Baidu, unverified
  // Link-preview fetchers. iMessage's previewer sends both Facebook's and Twitter's names in one
  // label, so the pair is read as iMessage before either alone (unverified: Apple publishes no page).
  // Twitterbot and facebookexternalhit come last because other previewers name them in their own
  // labels ("TelegramBot (like TwitterBot)").
  ['iMessage', 'preview', 'facebookexternalhit/1.1 facebot twitterbot'],
  ['TelegramBot', 'preview', 'telegrambot'], // Telegram, unverified
  ['Slackbot', 'preview', 'slackbot'], // Slack
  ['LinkedInBot', 'preview', 'linkedinbot'], // LinkedIn, unverified
  ['Discordbot', 'preview', 'discordbot'], // Discord, unverified
  ['WhatsApp', 'preview', 'whatsapp'], // WhatsApp, unverified
  ['Twitterbot', 'preview', 'twitterbot'], // X, unverified
  ['facebookexternalhit', 'preview', 'facebookexternalhit'], // Meta
];

// Anything else that names itself a robot, crawler or spider, or a headless browser. "cubot" is a
// phone maker whose model names would otherwise read as a robot.
const OTHER = /bot|crawler|spider|headlesschrome|phantomjs/;
const NOT_A_BOT = /cubot/;

export const CRAWLER_NAMES = Object.freeze(LIST.map(([bot]) => bot));
export const CRAWLER_LIST = Object.freeze(LIST.map(([bot, kind, needle]) => Object.freeze({ bot, kind, needle })));

/** The canonical crawler for a caller's label, or null for a person's browser. */
export function classifyCrawler(label) {
  if (!label || typeof label !== 'string') return null;
  const l = label.toLowerCase();
  for (const [bot, kind, needle] of LIST) if (l.includes(needle)) return { bot, kind };
  if (OTHER.test(l) && !NOT_A_BOT.test(l)) return { bot: 'other', kind: 'other' };
  return null;
}

/**
 * A page (an HTML document), as against an asset, image, script, style, font, data file, api route
 * or Vercel's own files. A path with no extension, or ending .html or .htm, is a page; robots.txt,
 * sitemap.xml and every other file with an extension are not.
 */
export function isPagePath(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return false;
  if (pathname.startsWith('/_') || pathname.startsWith('/api/') || pathname === '/api') return false;
  if (pathname.startsWith('/.well-known/')) return false;
  const last = pathname.slice(pathname.lastIndexOf('/') + 1);
  const dot = last.lastIndexOf('.');
  if (dot === -1) return true;
  const ext = last.slice(dot + 1).toLowerCase();
  return ext === 'html' || ext === 'htm';
}

/** The public addresses only, never a per-deploy address: Vercel's own deploy checks fetch those. */
export const COUNTED_HOSTS = new Set(['router.hoplight.ai']);

export const SIGNAL_URL = 'https://hoplight.ai/api/signal';

/** The row for one request, or null when it is not a known crawler fetching a page on the public host. */
export function crawlerRow(request) {
  if (!request || request.method !== 'GET') return null;
  let url;
  try { url = new URL(request.url); } catch { return null; }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!COUNTED_HOSTS.has(host)) return null;
  if (!isPagePath(url.pathname)) return null;
  const crawler = classifyCrawler(request.headers.get('user-agent'));
  if (!crawler) return null;
  return {
    kind: 'event',
    tool: 'pandoras-router',
    action: 'bot',
    path: url.pathname.slice(0, 256),
    props: { host, bot: crawler.bot, kind: crawler.kind },
  };
}

/**
 * Post the row. Never throws; resolves false on any failure. The only header is Content-Type: no
 * Origin, no visitor address, nothing from the crawler's request.
 */
export async function sendCrawlerRow(row, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(SIGNAL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(row),
      // @ts-ignore -- Node's pinned type list for fetch has no `cache`; the edge runtime honours it.
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// The platform's waitUntil: the middleware's second argument on Vercel, else the request context
// Vercel's own helper (@vercel/functions) reads. Neither exists in a test or the local server.
function platformWaitUntil(context) {
  if (context && typeof context.waitUntil === 'function') return (p) => context.waitUntil(p);
  const ctx = globalThis[Symbol.for('@vercel/request-context')]?.get?.();
  if (ctx && typeof ctx.waitUntil === 'function') return (p) => ctx.waitUntil(p);
  return null;
}

/**
 * Whether the middleware's answer means the page is served: handed on (undefined, or Next's
 * NextResponse.next()) or a rewrite to a file. A redirect, a 404, a 401 or a sign-in page is not
 * counted.
 */
export function isServed(answer) {
  if (answer === undefined || answer === null) return true;
  return answer instanceof Response && answer.status === 200
    && (answer.headers.has('x-middleware-rewrite') || answer.headers.has('x-middleware-next'));
}

/**
 * Count a crawler's page fetch after the answer goes out. `row` is crawlerRow(request), worked out
 * before the gate; null (every person's browser) returns at once. Never throws.
 */
export function countCrawler(row, answer, context, fetchImpl = fetch) {
  try {
    if (!row || !isServed(answer)) return false;
    const waitUntil = platformWaitUntil(context);
    if (!waitUntil) return false;
    waitUntil(sendCrawlerRow(row, fetchImpl));
    return true;
  } catch {
    // counting is never allowed to touch the page
    return false;
  }
}
