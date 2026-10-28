// @ts-check
// channel-git.mjs — read and write a claims channel (lib/channel.mjs) on a branch of a repo's remote.
//
// Everything here goes through git plumbing in the repo's existing checkout: `fetch` moves a
// remote-tracking ref, and a write builds a commit from blobs and trees without touching the working
// tree, the index or the checked-out branch. A lane or a person working in that checkout notices
// nothing.
//
// THE LOCK. A write builds its commit on the tip it just read and pushes it to the channel branch.
// If anyone moved the branch in between, the push is rejected as non-fast-forward, so the write
// re-reads, re-runs its own conflict check against what is now there, and tries again. Nothing is
// ever force-pushed: a force push would erase the row that won the race, which is the failure the
// channel exists to prevent.
//
// A MISSING BRANCH is a channel nobody has written yet. A read reports it as missing, never as empty:
// the caller decides what an unset channel means. A write creates it with the starting file and any
// extra files the caller hands over (for a repo whose host builds every branch, a file that turns the
// build off for this branch).

import { execFileSync } from 'node:child_process';
import { initialChannelText, parseChannel, addRow, removeRow, channelConflicts } from './channel.mjs';
import { normalizeScope, WHOLE_REPO } from './scope.mjs';

/** A host that builds a preview of every pushed branch (Vercel) skips a branch carrying this file. */
export const DEPLOY_OFF_FILES = Object.freeze({ 'vercel.json': '{\n  "git": { "deploymentEnabled": false }\n}\n' });

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

function run(dir, args, input = null) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8', env: GIT_ENV, input: input ?? undefined,
    stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'], timeout: 60_000,
  });
}

function tryRun(dir, args, input = null) {
  try {
    return { ok: true, out: run(dir, args, input) };
  } catch (e) {
    return { ok: false, err: `${e.stderr ?? ''}${e.message ?? ''}` };
  }
}

const trackingRef = (remote, branch) => `refs/remotes/${remote}/${branch}`;

/**
 * @param {string} dir  any checkout of the repo
 * @param {{remote?:string, branch:string, file:string, fetch?:boolean}} ch
 * @returns {{ok:boolean, missing?:boolean, text?:string, tip?:string, error?:string}}  `ok:false` carries
 *   `error`; `missing:true` is a branch nobody has written; otherwise `text` and `tip` are the file and its commit
 */
export function readChannel(dir, { remote = 'origin', branch, file, fetch = true }) {
  if (fetch) {
    const f = tryRun(dir, ['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${branch}:${trackingRef(remote, branch)}`]);
    if (!f.ok) {
      if (/couldn't find remote ref|could not find remote ref/i.test(f.err)) {
        // The branch is gone or was never made. A stale tracking ref must not answer for it.
        tryRun(dir, ['update-ref', '-d', trackingRef(remote, branch)]);
        return { ok: true, missing: true };
      }
      return { ok: false, error: `could not fetch ${remote}/${branch}: ${f.err.split('\n').find(Boolean) ?? 'unknown error'}` };
    }
  }
  const tip = tryRun(dir, ['rev-parse', '--verify', '--quiet', trackingRef(remote, branch)]);
  if (!tip.ok || !tip.out.trim()) return fetch ? { ok: true, missing: true } : { ok: false, error: `${remote}/${branch} has not been fetched into this checkout` };
  const sha = tip.out.trim();
  const body = tryRun(dir, ['show', `${sha}:${file}`]);
  if (!body.ok) return { ok: false, error: `${remote}/${branch} has no ${file}` };
  return { ok: true, missing: false, text: body.out, tip: sha };
}

function treeWith(dir, parent, files) {
  const entries = new Map();
  if (parent) {
    for (const line of run(dir, ['ls-tree', parent]).split('\n').filter(Boolean)) {
      const tab = line.indexOf('\t');
      entries.set(line.slice(tab + 1), line.slice(0, tab));
    }
  }
  for (const [name, content] of Object.entries(files)) {
    if (name.includes('/')) throw new Error(`channel: ${name} must sit at the branch root`);
    const blob = run(dir, ['hash-object', '-w', '--stdin'], content).trim();
    entries.set(name, `100644 blob ${blob}`);
  }
  const listing = [...entries].map(([name, meta]) => `${meta}\t${name}`).join('\n') + '\n';
  return run(dir, ['mktree'], listing).trim();
}

/**
 * Read, transform, push; on a lost race, read again. `transform(text)` returns `{text, ...extra}` or
 * throws to refuse (its error message is returned as the refusal).
 * @param {string} dir
 * @param {{remote?:string, branch:string, file:string, repo:string, message:string,
 *   transform:(text:string)=>any, initFiles?:Record<string,string>, tries?:number, create?:boolean}} o
 *   `create: false` leaves a missing branch missing (a release has nothing to release)
 */
export function writeChannel(dir, { remote = 'origin', branch, file, repo, message, transform, initFiles = {}, tries = 4, create = true }) {
  let lastErr = '';
  for (let attempt = 1; attempt <= tries; attempt++) {
    const r = readChannel(dir, { remote, branch, file });
    if (!r.ok) return { ok: false, error: r.error };
    if (r.missing && !create) return { ok: true, unchanged: true, missing: true, removed: [] };
    const base = r.missing ? initialChannelText(repo) : r.text;
    let result;
    try {
      result = transform(base);
    } catch (e) {
      return { ok: false, refused: true, error: e.message, conflicts: e.conflicts ?? [] };
    }
    if (!r.missing && result.text === base) return { ok: true, unchanged: true, tip: r.tip, ...result };
    const files = r.missing ? { ...initFiles, [file]: result.text } : { [file]: result.text };
    const tree = treeWith(dir, r.missing ? null : r.tip, files);
    const commit = run(dir, ['commit-tree', tree, ...(r.missing ? [] : ['-p', r.tip]), '-m', message]).trim();
    const push = tryRun(dir, ['push', '--quiet', '--no-verify', remote, `${commit}:refs/heads/${branch}`]);
    if (push.ok) {
      tryRun(dir, ['update-ref', trackingRef(remote, branch), commit]);
      return { ok: true, commit, created: r.missing, attempts: attempt, ...result };
    }
    lastErr = push.err;
    if (!/non-fast-forward|fetch first|rejected|stale info|cannot lock ref|failed to update ref/i.test(push.err)) {
      return { ok: false, error: `push to ${remote}/${branch} failed: ${push.err.split('\n').find(Boolean) ?? 'unknown error'}` };
    }
  }
  return { ok: false, error: `lost the race for ${remote}/${branch} ${tries} times in a row: ${lastErr.split('\n').find(Boolean) ?? ''}` };
}

/** The scope a claim row declares, normalized; naming nothing means the whole repo. */
export function rowScope(row, repo) {
  const s = normalizeScope([...(row.paths ?? []), ...(row.tables ?? [])], repo);
  return s.length ? s : [WHOLE_REPO];
}

/**
 * Publish one claim row. Refuses (and writes nothing) when an open row of another builder meets it.
 * Idempotent: a row with this id already open is left as it is.
 * @param {string} dir
 * @param {{remote?:string, branch:string, file:string}} channel
 * @param {{repo:string, row:{id:string, builder:string, opened:string, paths?:string[], tables?:string[], what?:string},
 *   exclusive?:string[], groups?:Map<string,string>|null, ignoreBuilders?:string[], initFiles?:Record<string,string>}} o
 */
export function publishClaim(dir, channel, { repo, row, exclusive = [], groups = null, ignoreBuilders = [], initFiles = {} }) {
  return writeChannel(dir, {
    ...channel, repo, initFiles,
    message: `claim ${row.id} (${row.builder}): ${[...(row.paths ?? []), ...(row.tables ?? [])].join(' ') || 'whole repo'}`,
    transform(text) {
      const { rows, marker } = parseChannel(text);
      if (!marker) throw new Error(`the channel file has no claims table; fix it by hand before anyone claims`);
      if (rows.some((x) => x.id === row.id && !x.expired)) return { text, already: true };
      const conflicts = channelConflicts(rows, { scope: rowScope(row, repo), repo, exclusive, groups, excludeId: row.id, ignoreBuilders });
      if (conflicts.length) {
        const e = new Error(conflicts.map((c) => `${c.row.builder ?? '?'} holds "${c.row.id ?? c.row.raw}"${c.row.what ? ` (${c.row.what})` : ''}, meeting at ${c.pairs.slice(0, 3).map(([a, b]) => (a === b ? a : `${a} ~ ${b}`)).join(', ')}`).join('; '));
        // @ts-ignore attach the rows for the caller
        e.conflicts = conflicts;
        throw e;
      }
      const stale = rows.filter((x) => x.id === row.id && x.expired);
      const cleared = stale.length ? removeRow(text, row.id).text : text;
      return { text: addRow(cleared, row) };
    },
  });
}

/** Delete the row with this id. A missing row is not an error: it was already released. */
export function releaseChannelClaim(dir, channel, { repo, id, by = 'router' }) {
  return writeChannel(dir, {
    ...channel, repo, create: false,
    message: `release ${id} (${by})`,
    transform(text) {
      const r = removeRow(text, id);
      return { text: r.text, removed: r.removed };
    },
  });
}

/**
 * Read every channel the policy names, once per run. repo -> `{rows, missing, error, where, dir}` in the
 * shape `allocate` takes. `fetch: false` reads what the last fetch left behind (offline), and says so.
 * @param {string} root  the workspace root
 * @param {{repos: Map<string, any>}} policy
 * @param {{fetch?:boolean, dirFor:(repo:string)=>string, now?:number}} o
 */
export function readChannels(root, policy, { fetch = true, dirFor, now = Date.now() }) {
  const out = new Map();
  for (const [repo, rp] of policy.repos) {
    if (!rp.channel) continue;
    const dir = dirFor(repo);
    const where = `${rp.channel.remote}/${rp.channel.branch}:${rp.channel.file}${fetch ? '' : ', last fetch, not refreshed'}`;
    const r = readChannel(dir, { ...rp.channel, fetch });
    if (!r.ok) out.set(repo, { error: r.error, where, dir });
    else if (r.missing) out.set(repo, { missing: true, rows: [], where, dir });
    else out.set(repo, { rows: parseChannel(r.text, { now }).rows, tip: r.tip, where, dir });
  }
  return out;
}
