// readme-links-test.mjs — every file and section the front-page documents send a reader to is there,
// in the repository and in the installed package.
//
// The package ships README.md, CONTRIBUTING.md and SECURITY.md. A reader who installed it from the git
// URL reads them from node_modules, where only what `files` in package.json lists exists, and SECURITY.md
// calls the threat model "the first thing to read". No network and nothing installed: links and the
// `files` list are read and matched.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
const SHIPPED = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md'];
// npm puts these in the tarball whatever `files` says.
const ALWAYS = [/^package\.json$/, /^README(\.|$)/i, /^LICEN[CS]E(\.|$)/i];

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

/** Every relative link target in a document, as { target, anchor }; absolute URLs are not followed. */
function links(doc) {
  const text = fs.readFileSync(path.join(REPO, doc), 'utf8').replace(/```[\s\S]*?```/g, '');
  return [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1])
    .filter((l) => !/^[a-z]+:/i.test(l))
    .map((l) => ({ target: l.split('#')[0], anchor: l.split('#')[1] ?? null }));
}
const inTarball = (file) => ALWAYS.some((re) => re.test(file)) || pkg.files.some((f) => file === f || file.startsWith(`${f}/`));
const slug = (heading) => heading.trim().toLowerCase().replace(/[^\w\- ]/g, '').replace(/ /g, '-');

T('every relative link in the front-page documents names a file and a heading that exist', () => {
  let seen = 0;
  for (const doc of SHIPPED) {
    for (const { target, anchor } of links(doc)) {
      seen++;
      const file = path.join(REPO, target || doc);
      assert.ok(fs.existsSync(file), `${doc} links to ${target}, which does not exist`);
      if (!anchor) continue;
      const headings = [...fs.readFileSync(file, 'utf8').matchAll(/^#+ (.+)$/gm)].map((m) => slug(m[1]));
      assert.ok(headings.includes(anchor), `${doc} links to #${anchor}, and no heading makes that anchor`);
    }
  }
  assert.ok(seen > 10, `only ${seen} links were found, so this read the wrong thing`);
});
T('RED-PROOF every file those documents link to is in the installed package too', () => {
  const missing = SHIPPED.flatMap((doc) => links(doc).filter((l) => l.target && !inTarball(l.target)).map((l) => `${doc} -> ${l.target}`));
  assert.deepEqual([...new Set(missing)], [], `dead in an installed copy: ${[...new Set(missing)].join(', ')}`);
});
T('everything `files` lists exists, so nothing is promised to the package and left out of it', () => {
  for (const f of pkg.files) assert.ok(fs.existsSync(path.join(REPO, f)), `package.json files lists ${f}, which does not exist`);
});

// ---------------------------------------------------------------- run
let pass = 0;
const fails = [];
for (const t of tests) {
  try { t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n')[0]}`);
const red = tests.filter((t) => t.name.startsWith('RED-PROOF')).length;
console.log(`README LINK ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${red} of them is RED-PROOF: it names each document an installed copy links to and does not carry.`);
if (fails.length) throw new Error(`readme-links-test.mjs: ${fails.length}/${tests.length} assertion(s) failed.`);
