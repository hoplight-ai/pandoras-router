// liveness-inputs-test.mjs: the probes against a real local server, fed the inputs that go wrong.
//
// WHY A SERVER. liveness-test.mjs injects `fetchImpl`, so it never meets what the real client does
// with a bad value. Node's own fetch quotes an invalid header value back in its error message, and
// the probe printed that message in the verdict: a credential with a line break in it (a secret pasted
// from two lines, a file read with its newline in the middle) was printed in full. No injected fetch
// would show that. Every request here goes to 127.0.0.1 on a port the OS picked.

import assert from 'node:assert/strict';
import http from 'node:http';
import { probeLiveness, probeShaEcho, probeHeaderEcho, LIVE_YES, LIVE_NO, LIVE_SKIPPED, BODY_CAP_BYTES } from '../src/lib/liveness.mjs';

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------- the server

let asked = 0;
/** @type {http.RequestListener} */
let answer = (req, res) => { res.end(); };
const server = http.createServer((req, res) => { asked++; answer(req, res); });
await new Promise((r) => server.listen(0, '127.0.0.1', () => r(null)));
const BASE = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;

const SHA = 'abc1234def5678900000000000000000000000ff';
// 15 s: a first fetch loads the HTTP client inside the probe's own timer, which is slow on a busy machine.
const config = (more = {}) => ({ repo: 'web', url: `${BASE}/`, expect: null, auth: null, timeoutMs: 15_000, ...more });
const probe = (body, more = {}, status = 200) => {
  answer = (req, res) => { res.writeHead(status); res.end(body); };
  return probeLiveness({ config: config(more), repo: 'web' });
};

// ---------------------------------------------------------------- a credential never reaches a verdict

const AUTHS = [
  { kind: 'cookie', envVar: 'PANDORAS_T' },
  { kind: 'header', header: 'X-Deploy-Token', envVar: 'PANDORAS_T' },
  { kind: 'basic', envVar: 'PANDORAS_T' },
];

T('RED-PROOF a credential the HTTP client refuses is never printed, in any of the three probes', async () => {
  answer = (req, res) => { res.end('{}'); };
  for (const auth of AUTHS) {
    for (const value of ['Basic first-hunter2\nsecond-hunter2', 'Basic hunter2\u0000', 'Basic hunter2\u2019s']) {
      const env = { PANDORAS_T: value };
      const base = { url: BASE, auth, timeoutMs: 15_000 };
      const verdicts = {
        string: await probeLiveness({ config: config({ auth }), env }),
        sha: await probeShaEcho({ config: { ...base, verify: { kind: 'sha', path: '/s', field: 'release' } }, sha: SHA, env }),
        header: await probeHeaderEcho({ config: { ...base, verify: { kind: 'header', path: '/s', header: 'x-release' } }, sha: SHA, env }),
      };
      for (const [form, v] of Object.entries(verdicts)) {
        assert.doesNotMatch(v.why, /hunter2/, `the ${form} probe printed the ${auth.kind} credential`);
        assert.equal(v.value, LIVE_SKIPPED, v.why);
        assert.match(v.why, /\$PANDORAS_T/, `the ${form} probe's skip does not name the variable to fix`);
      }
    }
  }
});

T('a credential with only a trailing newline is still trimmed and sent', async () => {
  let got = null;
  answer = (req, res) => { got = req.headers.cookie; res.end(); };
  const v = await probeLiveness({ config: config({ auth: AUTHS[0] }), env: { PANDORAS_T: 'session=abc\n' } });
  assert.equal(v.value, LIVE_YES, v.why);
  assert.equal(got, 'session=abc');
});

// ---------------------------------------------------------------- an expect string that proves nothing

T('RED-PROOF a blank expect string is never a yes: every page carries it', async () => {
  for (const expect of ['', ' ', ' \t\n']) {
    const v = await probe('<h1>last week</h1> \t\n page', { expect });
    assert.equal(v.value, LIVE_SKIPPED, `expect ${JSON.stringify(expect)} graded ${v.value}: ${v.why}`);
    assert.match(v.why, /skip is not a pass/);
  }
  assert.equal((await probe('anything', { expect: null })).value, LIVE_YES, 'null is still the policy asking for a 200 and nothing more');
});

// ---------------------------------------------------------------- held up when attacked: kept as guards

T('only a 200 can carry the string: 201, 203, 206, 404 and 500 with it in the body are no', async () => {
  for (const status of [201, 203, 206, 404, 500]) {
    const v = await probe('build-ok', { expect: 'build-ok' }, status);
    assert.equal(v.value, LIVE_NO, `${status} graded ${v.value}`);
  }
});

T('a string split across two chunks, inside a multi-byte character, is found; one past the 1 MB cap is not', async () => {
  const bytes = Buffer.from('caf\u00e9-build');
  answer = (req, res) => { res.write(bytes.subarray(0, 4)); setTimeout(() => res.end(bytes.subarray(4)), 20); };
  assert.equal((await probeLiveness({ config: config({ expect: 'caf\u00e9-build' }) })).value, LIVE_YES);
  assert.equal((await probe(`${'x'.repeat(BODY_CAP_BYTES)}build-ok`, { expect: 'build-ok' })).value, LIVE_NO);
});

T('a body cut off after the string, or that never ends, is a skip rather than a yes', async () => {
  answer = (req, res) => { res.writeHead(200, { 'content-length': 1000 }); res.write('build-ok'); setTimeout(() => res.destroy(), 20); };
  assert.equal((await probeLiveness({ config: config({ expect: 'build-ok' }) })).value, LIVE_SKIPPED);
  answer = (req, res) => { res.write('build-ok'); };
  assert.equal((await probeLiveness({ config: config({ expect: 'build-ok', timeoutMs: 500 }) })).value, LIVE_SKIPPED);
});

T('a sha field that is an array, an object, a boolean, blank or three characters long is never a yes', async () => {
  for (const release of [[SHA], { sha: SHA }, true, '', null, SHA.slice(0, 3)]) {
    answer = (req, res) => { res.end(JSON.stringify({ release })); };
    const v = await probeShaEcho({ config: { url: BASE, verify: { kind: 'sha', path: '/s', field: 'release' }, timeoutMs: 15_000 }, sha: SHA });
    assert.equal(v.value, LIVE_NO, `${JSON.stringify(release)} graded ${v.value}`);
  }
});

// ---------------------------------------------------------------- run

let pass = 0;
const fails = [];
try {
  for (const t of tests) {
    try { await t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
  }
} finally {
  server.closeAllConnections();
  await new Promise((r) => server.close(() => r(null)));
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n')[0]}`);
console.log('');
console.log(`LIVENESS INPUTS ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail (${asked} requests to 127.0.0.1)`);
console.log(`  ${tests.filter((t) => t.name.startsWith('RED-PROOF')).length} of them are RED-PROOF: each asserts a refusal, so dropping the check turns them red.`);
if (fails.length) {
  throw new Error(`liveness-inputs-test.mjs: ${fails.length}/${tests.length} assertion(s) failed — see FAIL lines above.`);
}
