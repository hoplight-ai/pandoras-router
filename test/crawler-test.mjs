// Gate for the crawler count (edge/crawler.mjs, BOTCOUNT1, 2026-12-14). Ported from In My Backyard's
// scripts/crawler-test.mjs. Run: npm test. Offline: every post goes to a fake fetch and a fake waitUntil.
import assert from 'node:assert/strict';
import {
  CRAWLER_LIST, CRAWLER_NAMES, classifyCrawler, isPagePath, crawlerRow, countCrawler, sendCrawlerRow, isServed, SIGNAL_URL, COUNTED_HOSTS,
} from '../edge/crawler.mjs';

const SITE = 'pandoras-router';
const ORIGIN = 'https://router.hoplight.ai';
const HOST = new URL(ORIGIN).hostname;
const PAGE = '/';

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log('ok   ' + name); } catch (e) { failures++; console.log('FAIL ' + name + '\n     ' + e.message); }
}

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SAFARI_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';
const CUBOT = 'Mozilla/5.0 (Linux; Android 12; CUBOT KINGKONG 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

// Real-shaped labels for each listed crawler, with the version and contact text a caller sends.
const LABELS = {
  GPTBot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot',
  'OAI-SearchBot': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot',
  'ChatGPT-User': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
  ClaudeBot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
  'Claude-User': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)',
  'Claude-SearchBot': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +Claude-SearchBot@anthropic.com)',
  PerplexityBot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
  'Perplexity-User': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)',
  Amazonbot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot) Chrome/119.0.6045.214 Safari/537.36',
  'Amzn-SearchBot': 'Mozilla/5.0 (compatible; Amzn-SearchBot/0.1) Chrome/119.0.6045.214 Safari/537.36',
  'Amzn-User': 'Mozilla/5.0 (compatible; Amzn-User/0.1) Chrome/119.0.6045.214 Safari/537.36',
  Bytespider: 'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)',
  CCBot: 'CCBot/2.0 (https://commoncrawl.org/faq/)',
  'meta-externalagent': 'meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)',
  'meta-externalfetcher': 'meta-externalfetcher/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)',
  'meta-webindexer': 'meta-webindexer/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)',
  DuckAssistBot: 'DuckAssistBot/1.2; (+http://duckduckgo.com/duckassistbot.html)',
  'MistralAI-User': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-User/1.0; +https://docs.mistral.ai/robots)',
  'MistralAI-Index': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-Index/1.0; +https://docs.mistral.ai/robots)',
  'MistralAI-Training': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-Training/1.0; +https://docs.mistral.ai/robots)',
  Googlebot: 'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.69 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  Bingbot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36',
  DuckDuckBot: 'DuckDuckBot/1.1; (+http://duckduckgo.com/duckduckbot.html)',
  Applebot: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)',
  YandexBot: 'Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)',
  Baiduspider: 'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)',
  iMessage: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0',
  TelegramBot: 'TelegramBot (like TwitterBot)',
  Slackbot: 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
  LinkedInBot: 'LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)',
  Discordbot: 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
  WhatsApp: 'WhatsApp/2.23.20.0',
  Twitterbot: 'Twitterbot/1.0',
  facebookexternalhit: 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
};

const req = (url, ua, method = 'GET', extra = {}) => new Request(url, { method, headers: { ...(ua ? { 'user-agent': ua } : {}), ...extra } });

function fakeFetch() {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, init }); return new Response('{"ok":true}', { status: 202 }); };
  fn.calls = calls;
  return fn;
}
function fakeContext() {
  const pending = [];
  return { pending, waitUntil: (p) => pending.push(p) };
}

await check('every listed crawler has a test label, and each maps to its own name', () => {
  assert.deepEqual(Object.keys(LABELS).sort(), [...CRAWLER_NAMES].sort());
  for (const { bot, kind } of CRAWLER_LIST) {
    assert.deepEqual(classifyCrawler(LABELS[bot]), { bot, kind }, bot);
  }
});

await check('the list is the same 34 names as hoplight.ai\'s count (20 AI, 6 search, 8 preview)', () => {
  assert.equal(CRAWLER_NAMES.length, 34);
  assert.equal(new Set(CRAWLER_NAMES).size, 34);
  const kinds = (k) => CRAWLER_LIST.filter((c) => c.kind === k).length;
  assert.deepEqual([kinds('ai'), kinds('search'), kinds('preview')], [20, 6, 8]);
});

await check('an unlisted robot is "other"; a phone maker named Cubot is a person', () => {
  assert.deepEqual(classifyCrawler('SomeNewCrawler/1.0'), { bot: 'other', kind: 'other' });
  assert.deepEqual(classifyCrawler('Mozilla/5.0 HeadlessChrome/120.0'), { bot: 'other', kind: 'other' });
  assert.equal(classifyCrawler(CUBOT), null);
});

await check('a normal browser label is no crawler', () => {
  for (const ua of [CHROME, SAFARI_IPHONE, FIREFOX, '', null, undefined]) assert.equal(classifyCrawler(ua), null, String(ua));
});

await check('pages count; assets, data, api routes, robots.txt and sitemap.xml do not', () => {
  for (const p of ['/', '/about', '/x/y', '/x.html', '/x.HTM', PAGE]) {
    assert.equal(isPagePath(p), true, p);
  }
  for (const p of ['/robots.txt', '/sitemap.xml', '/favicon.ico', '/icons/icon-180.png', '/data.json', '/app.js', '/a/style.css', '/f.woff2',
    '/x.svg', '/x.webp', '/api/signal', '/api', '/_next/static/x.js', '/_vercel/insights/script.js', '/.well-known/security.txt', '/manifest.webmanifest', 'about']) {
    assert.equal(isPagePath(p), false, p);
  }
});

await check('the counted hosts are this site\'s public hosts only', () => {
  assert.ok(COUNTED_HOSTS.has(HOST));
  for (const h of COUNTED_HOSTS) assert.ok(!/-[a-z0-9]{9}-/.test(h) && !h.includes('-git-'), h + ' looks like a per-deploy address');
});

await check('a crawler on a page of the public host makes one row, path without query', () => {
  assert.deepEqual(crawlerRow(req(ORIGIN + PAGE + '?utm_source=x&q=1', LABELS.GPTBot)), {
    kind: 'event', tool: SITE, action: 'bot', path: PAGE, props: { host: HOST, bot: 'GPTBot', kind: 'ai' },
  });
  for (const h of COUNTED_HOSTS) assert.equal(crawlerRow(req('https://' + h + PAGE, LABELS.ClaudeBot)).props.host, h);
});

await check('a per-deploy host, another host, a POST, an asset and a browser make no row', () => {
  assert.equal(crawlerRow(req('https://' + SITE + '-abc123xyz-whit-2730s-projects.vercel.app' + PAGE, LABELS.GPTBot)), null);
  assert.equal(crawlerRow(req('https://' + SITE + '-git-main-whit-2730s-projects.vercel.app' + PAGE, LABELS.GPTBot)), null);
  assert.equal(crawlerRow(req('http://localhost:3000' + PAGE, LABELS.GPTBot)), null);
  assert.equal(crawlerRow(req(ORIGIN + PAGE, LABELS.GPTBot, 'POST')), null);
  assert.equal(crawlerRow(req(ORIGIN + PAGE, LABELS.GPTBot, 'HEAD')), null);
  assert.equal(crawlerRow(req(ORIGIN + '/icons/icon-180.png', LABELS.GPTBot)), null);
  assert.equal(crawlerRow(req(ORIGIN + '/robots.txt', LABELS.GPTBot)), null);
  assert.equal(crawlerRow(req(ORIGIN + PAGE, CHROME)), null);
  assert.equal(crawlerRow(req(ORIGIN + PAGE, null)), null);
});

await check('the post carries the row and nothing else: no raw label, no address, no Origin', async () => {
  const ua = LABELS.GPTBot + ' secret-marker-77';
  const r = req(ORIGIN + PAGE + '?q=1', ua, 'GET', { 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.9', cookie: 'a=b', referer: 'https://x.test/' });
  const f = fakeFetch();
  const ok = await sendCrawlerRow(crawlerRow(r), f);
  assert.equal(ok, true);
  assert.equal(f.calls.length, 1);
  const { url, init } = f.calls[0];
  assert.equal(url, SIGNAL_URL);
  assert.equal(url, 'https://hoplight.ai/api/signal');
  assert.equal(init.method, 'POST');
  assert.deepEqual(Object.keys(init.headers), ['Content-Type']);
  assert.equal(init.headers['Content-Type'], 'application/json');
  const body = JSON.parse(init.body);
  assert.deepEqual(body, { kind: 'event', tool: SITE, action: 'bot', path: PAGE, props: { host: HOST, bot: 'GPTBot', kind: 'ai' } });
  for (const bad of ['Mozilla', 'openai.com', 'secret-marker', '203.0.113', 'cookie', 'x.test', 'q=1']) assert.ok(!init.body.includes(bad), bad);
  assert.ok(init.signal, 'a timeout signal is set');
});

await check('every label in the list leaves its raw text out of the body', async () => {
  for (const [bot, ua] of Object.entries(LABELS)) {
    const f = fakeFetch();
    await sendCrawlerRow(crawlerRow(req(ORIGIN + PAGE, ua)), f);
    const body = f.calls[0].init.body;
    if (ua.length > bot.length + 2) assert.ok(!body.includes(ua), bot);
    assert.ok(!body.includes('http') && !body.includes('Mozilla') && !body.includes('compatible'), bot);
  }
});

await check('a failing or hanging post never throws', async () => {
  const row = crawlerRow(req(ORIGIN + PAGE, LABELS.GPTBot));
  assert.equal(await sendCrawlerRow(row, async () => { throw new Error('down'); }), false);
  assert.equal(await sendCrawlerRow(row, async () => new Response('slow down', { status: 429 })), false);
  assert.equal(countCrawler(row, undefined, { waitUntil: () => { throw new Error('boom'); } }), false);
});

await check('only a served answer counts: hand-on, next and rewrite yes; redirect, 404, 401 and a sign-in page no', () => {
  assert.equal(isServed(undefined), true);
  assert.equal(isServed(new Response(null, { status: 200, headers: { 'x-middleware-rewrite': ORIGIN + '/x' } })), true);
  assert.equal(isServed(new Response(null, { status: 200, headers: { 'x-middleware-next': '1' } })), true);
  assert.equal(isServed(new Response(null, { status: 308, headers: { Location: ORIGIN + '/' } })), false);
  assert.equal(isServed(new Response('Not found', { status: 404 })), false);
  assert.equal(isServed(new Response('Not open.', { status: 401 })), false);
  assert.equal(isServed(new Response('<form>sign in</form>', { status: 200, headers: { 'Content-Type': 'text/html' } })), false);
});

await check('countCrawler posts once through waitUntil for a served page, and never for a person', async () => {
  const f = fakeFetch();
  const ctx = fakeContext();
  assert.equal(countCrawler(crawlerRow(req(ORIGIN + PAGE, LABELS.GPTBot)), undefined, ctx, f), true);
  await Promise.all(ctx.pending);
  assert.equal(f.calls.length, 1);
  assert.equal(countCrawler(crawlerRow(req(ORIGIN + PAGE, CHROME)), undefined, ctx, f), false);
  assert.equal(countCrawler(crawlerRow(req(ORIGIN + PAGE, LABELS.GPTBot)), undefined, undefined, f), false);
  assert.equal(f.calls.length, 1);
});

// ---- This site's own middleware, end to end ----
const { default: middleware, config } = await import('../middleware.js');
const PAGES = ['/', '/index.html', '/gates.html'];
const NOT_MATCHED = ['/style.css', '/og.png', '/manifest.json', '/favicon.ico', '/robots.txt', '/contrast-proof.mjs', '/gates', '/icon-192.png', '/apple-touch-icon.png'];
const realFetch = globalThis.fetch;
async function throughMiddleware(url, ua, extra = {}) {
  const f = fakeFetch();
  globalThis.fetch = f;
  const ctx = fakeContext();
  try {
    const answer = await middleware(req(url, ua, 'GET', extra), ctx);
    await Promise.all(ctx.pending);
    return { answer, posts: f.calls, waits: ctx.pending.length };
  } finally {
    globalThis.fetch = realFetch;
  }
}
// Vercel reads each matcher entry as a path pattern; these entries use only a group and a lookahead,
// which read the same as a JavaScript pattern anchored at both ends.
const matched = (p) => config.matcher.some((m) => new RegExp('^' + m + '$').test(p));

await check('middleware: the matcher takes page addresses and leaves assets, data, api routes, robots.txt and sitemap.xml alone', () => {
  for (const p of PAGES) assert.ok(matched(p), p);
  for (const p of NOT_MATCHED) assert.ok(!matched(p), p);
});

await check('middleware: it never answers; a crawler and a browser both get the request handed on, and only the crawler is posted', async () => {
  for (const p of PAGES) {
    for (const h of COUNTED_HOSTS) {
      const bot = await throughMiddleware('https://' + h + p, LABELS.GPTBot);
      const person = await throughMiddleware('https://' + h + p, CHROME);
      assert.equal(bot.answer, undefined, p);
      assert.equal(person.answer, undefined, p);
      assert.equal(bot.posts.length, 1, p);
      assert.deepEqual(JSON.parse(bot.posts[0].init.body), { kind: 'event', tool: SITE, action: 'bot', path: p, props: { host: h, bot: 'GPTBot', kind: 'ai' } });
      assert.equal(person.posts.length, 0, p);
      assert.equal(person.waits, 0, p);
    }
  }
});

await check('middleware: a per-deploy address, a POST and a missing context send nothing and throw nothing', async () => {
  const r = await throughMiddleware('https://' + SITE + '-abc123xyz-whit-2730s-projects.vercel.app' + PAGES[0], LABELS.GPTBot);
  assert.equal(r.answer, undefined);
  assert.equal(r.posts.length, 0);
  const f = fakeFetch();
  globalThis.fetch = f;
  try {
    assert.equal(await middleware(req(ORIGIN + PAGES[0], LABELS.GPTBot, 'POST'), fakeContext()), undefined);
    assert.equal(await middleware(req(ORIGIN + PAGES[0], LABELS.GPTBot)), undefined);
    assert.equal(await middleware({}), undefined);
    assert.equal(f.calls.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// Throws rather than exits, as every suite here does, so test/run.mjs can report the other suites too.
if (failures) throw new Error(`crawler count: ${failures} failed`);
console.log('\ncrawler count: all checks pass');
