// THE CRAWLER COUNT FOR THE PROJECT SITE (BOTCOUNT1, 2026-12-14). Vercel Routing Middleware.
//
// Whit, 2026-12-14: "let's me be clear i want all sites to get the same treatment." The site's visit
// counter is a browser script, and crawlers run no scripts, so this file counts a known crawler
// fetching a page, on the server (edge/crawler.mjs, copied from In My Backyard). It is not part of the
// npm package: package.json's "files" list leaves it out.
//
// This file NEVER answers a request. It returns nothing, so every request goes on exactly as it did
// before this file existed: the static files in site/, their headers and their cache are untouched. A
// person's request is classified (method, host, path, user-agent: no network, no await) and gets no
// row. A known crawler's page fetch on router.hoplight.ai is posted to hoplight.ai after the answer,
// with the platform's waitUntil, a 3 second timeout and every error swallowed.
//
// The matcher names the site's three page addresses and nothing else, so the middleware never runs
// for a style sheet, an image, the manifest, robots.txt or an address that would be a 404.
//
// The runtime is named: a project with no framework runs an unnamed middleware on Node, where Vercel's
// loader refused ESM imports (measured on In My Backyard's first deployment, 2026-12-06).
// Gate: test/crawler-test.mjs, run by npm test.
import { crawlerRow, countCrawler } from './edge/crawler.mjs';

export const config = { matcher: ['/', '/index.html', '/gates.html'], runtime: 'edge' };

export default function middleware(request, context) {
  try {
    const row = crawlerRow(request);
    if (row) countCrawler(row, undefined, context);
  } catch {
    // counting is never allowed to touch the page
  }
}
