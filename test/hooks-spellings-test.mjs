// hooks-spellings-test.mjs — ordinary spellings of the commands the irreversible-action guard says
// it refuses, that walked past it.
//
// The README promises "every spelling of force-push, branch deletion, worktree removal and history
// rewrite", and the guard's own header names `--delete`, combined flags, any git global option
// between `git` and the verb, and any delete or update with no narrow WHERE. The guard matched the
// raw command string, so a quote, a tab, a `;` with no space before it, or a closing bracket was
// enough to change the answer. Nothing here is hidden: no script file, no variable, no encoding.
// Those stay out of scope (docs/THREAT-MODEL.md).
//
// Every group also carries the ordinary commands closest to it, because a guard that fires on
// routine work is muted within a week.
//
// No payload carries a session id, so nothing is ever written to guard-log.jsonl by this suite.

import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUARDS = process.env.PANDORAS_GUARDS_DIR ? path.resolve(process.env.PANDORAS_GUARDS_DIR) : path.join(HERE, '..', 'hooks');
const IRREVERSIBLE = path.join(GUARDS, 'guard-irreversible.mjs');

const env = { ...process.env };
delete env.PANDORAS_UNLOCK_PHRASE;

/** @returns {Promise<string>} `deny`, `allow`, or what the guard printed when it was neither */
function verdict(payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [IRREVERSIBLE], { env });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', () => {
      if (err) return resolve(`stderr: ${err.slice(0, 120)}`);
      if (!out.trim()) return resolve('allow');
      try { resolve(JSON.parse(out).hookSpecificOutput.permissionDecision); } catch { resolve(`unparseable: ${out.slice(0, 120)}`); }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const sql = (query) => ({ tool_name: 'mcp__demo__execute_sql', tool_input: { query } });

/** Every command in the list must get this verdict; the failure names each one that did not. */
async function all(want, make, list) {
  const got = await Promise.all(list.map((c) => verdict(make(c))));
  const wrong = list.filter((_, i) => got[i] !== want);
  assert.deepEqual(wrong, [], `${wrong.length} of ${list.length} did not get "${want}": ${wrong.map((c) => JSON.stringify(c)).join('  ')}`);
}

const tests = [];
const T = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------- H1: force-push and remote deletion
T('RED-PROOF H1: `git push -d`, `--mirror` and `--prune` delete or overwrite remote branches and are refused', () => all('deny', bash, [
  'git push -d origin old-branch', 'git push origin -d old-branch', 'git push -qd origin old-branch',
  'git push --mirror origin', 'git push --prune origin',
]));
T('RED-PROOF H1: a quoted refspec or a quoted flag is the same force-push', () => all('deny', bash, [
  "git push origin '+main'", 'git push origin "+main"', 'git push origin ":old-branch"', "git push origin ':old-branch'",
  'git push "-f" origin main', 'git "push" --force', '"git" push --force',
]));
T('RED-PROOF H1: `-f` straight before `;`, `&&`, `)` or a closing quote is still a force flag', () => all('deny', bash, [
  'git push -f; ls', 'git push -f&& ls', '(git push -f)', 'bash -c "git push -f"', "bash -c 'git push origin main -f'",
]));
T('RED-PROOF H1: a tab between the words, a CRLF continuation and `git.exe` are still git push', () => all('deny', bash, [
  'git\tpush\t--force', 'git push\t-f', 'git push origin\t+main', 'git push \\\r\n--force', 'git.exe push -f',
]));
T('H1: ordinary pushes stay ungated', () => all('allow', bash, [
  'git push origin main', 'git push -u origin feature-dev', 'git push origin HEAD:refs/heads/x', 'git push --follow-tags',
  'git push origin main; tail -f log', 'git push origin main && rm -f x', 'git push -o ci.skip origin main',
  'git push origin main 2>&1 | grep -f patterns', 'git -C "my dir" push origin main', '(git push origin fix-f)',
]));

// ---------------------------------------------------------------- H2: a directory with a space in it
T('RED-PROOF H2: `git -C "my dir"` does not hide the verb after it', () => all('deny', bash, [
  'git -C "my dir" push --force', "git -C 'my dir' push -f", 'git -C "my dir" reset --hard',
  'git -C "my dir" branch -D x', 'git -C "my dir" worktree remove ../x', 'git -c user.name="A B" rebase main',
]));
T('H2: reading a repository in such a directory stays ungated', () => all('allow', bash, [
  'git -C "my dir" status', 'git -C "my dir" log --oneline', 'git -C "my dir" worktree list', 'git -C "my dir" branch --list',
]));

// ---------------------------------------------------------------- H3: history rewrites and branch deletion
T('RED-PROOF H3: `--hard` anywhere after `reset`, and a rebase spelled as a pull, are refused', () => all('deny', bash, [
  'git reset HEAD~1 --hard', 'git reset -q --hard', 'git reset "--hard" HEAD~1', 'git pull --rebase', 'git pull --rebase=merges origin main', 'git pull -r',
]));
T('RED-PROOF H3: `git update-ref -d` is a branch deletion', () => all('deny', bash, [
  'git update-ref -d refs/heads/x', 'git update-ref --delete refs/heads/x',
]));
T('RED-PROOF H3: an alias defined with `git -c` on the same line is refused', () => all('deny', bash, [
  "git -c alias.x='push -f' x", 'git -c "alias.x=push -f" x',
]));
T('H3: a soft reset, a merging pull and a plain `-c` stay ungated', () => all('allow', bash, [
  'git reset HEAD file.txt', 'git reset --soft HEAD~1', 'git pull', 'git pull --rebase=false', 'git pull --no-rebase origin main',
  'git pull --ff-only', 'git pull -Xours', 'git -c core.pager=cat log', 'git update-ref refs/heads/x HEAD', 'git branch dev', 'git switch -c dev',
]));

// ---------------------------------------------------------------- H4: rm and git clean
T('RED-PROOF H4: a tab, a quoted flag, a closing quote or a quoted `&` in a name does not hide a forced recursive rm', () => all('deny', bash, [
  'rm\t-rf\tbuild', 'rm "-rf" build', 'bash -c "rm build -rf"', '(rm -r build -f)', "ssh host 'rm build -rf'", 'rm -r "a & b" -f', 'rm.exe -rf build',
]));
T('RED-PROOF H4: `git clean -Xf` is a forced clean', () => all('deny', bash, ['git clean -Xf', 'git clean -dXf']));
T('H4: ordinary deletes stay ungated', () => all('allow', bash, [
  'grep "rm -rf" notes.txt', "rg 'git push -f' docs", 'rm -r build', 'rm -f a.log', 'rm -r build; rm -f a.log', 'rm "my file"', 'git clean -n', 'git clean -ndX',
]));

// ---------------------------------------------------------------- H5: a single-quoted message ends at its quote
T('RED-PROOF H5: a commit message ending in a backslash does not swallow the force-push after it', () => all('deny', bash, [
  "git commit -m 'path C:\\build\\' && git push --force origin 'main'",
]));
T('H5: a commit message that only names a dangerous command stays ungated', () => all('allow', bash, [
  "git commit -m 'git push --force is refused'", 'git commit -m "it is \\"rm -rf\\" again"', "git commit -m 'path C:\\build\\'",
]));

// ---------------------------------------------------------------- H6: SQL, one statement at a time
T('RED-PROOF H6: a WHERE in another statement, a subquery or a string does not narrow this DELETE or UPDATE', () => all('deny', sql, [
  'DELETE FROM users; SELECT * FROM logs WHERE id = 1',
  'SELECT * FROM logs WHERE id = 1; DELETE FROM users',
  "UPDATE users SET note = 'ask where to go'",
  'UPDATE users SET a = (SELECT b FROM c WHERE c.id = 1)',
  'WITH gone AS (DELETE FROM users RETURNING id) SELECT * FROM logs WHERE id = 1',
]));
T('RED-PROOF H6: `--` inside a string does not hide the statement after it', () => all('deny', sql, [
  "INSERT INTO t VALUES ('a--b'); DROP TABLE users",
  "SELECT '--'; DELETE FROM users",
]));
T('RED-PROOF H6: a WHERE that is always true is not narrow, in any of its plain forms', () => all('deny', sql, [
  'DELETE FROM users WHERE (1=1)', 'DELETE FROM users WHERE (true)', "DELETE FROM users WHERE 'a'='a'", 'DELETE FROM users WHERE id = id',
  'DELETE FROM users WHERE 2 = 2', 'DELETE FROM users WHERE id = 3 OR 1=1', 'DELETE FROM users WHERE id = 3 OR true',
]));
T('RED-PROOF H6: a table name with a digit or an alias is still an unbounded UPDATE', () => all('deny', sql, [
  'UPDATE orders2024 SET paid = true', 'UPDATE users u SET a = 1', 'UPDATE users AS u SET a = 1', 'update only users set a = 1',
]));
T('RED-PROOF H6: every CREATE writes schema, whatever word follows it', () => all('deny', sql, [
  'CREATE UNIQUE INDEX i ON t (a)', 'CREATE MATERIALIZED VIEW v AS SELECT 1', 'CREATE EXTENSION x', 'create sequence s', 'CREATE ROLE r',
]));
T('H6: reads and narrow row changes stay ungated', () => all('allow', sql, [
  'SELECT * FROM users', "SELECT * FROM logs WHERE action = 'create user'", 'DELETE FROM users WHERE id = 3;',
  "DELETE FROM users WHERE name = 'a;b'", "UPDATE users SET note = 'a;b' WHERE id = 3", 'DELETE FROM users WHERE (id = 3)',
  'DELETE FROM users u WHERE u.id = 3 OR u.id = 4', 'UPDATE a SET x = 1 WHERE a.id = 3 AND a.k = 4',
  'DELETE FROM a WHERE id IN (SELECT id FROM b WHERE b.old = 1)', 'INSERT INTO t VALUES (1) ON CONFLICT (id) DO UPDATE SET a = 1',
  "SELECT 'it''s -- fine' FROM t", 'SELECT created_at FROM t', 'SELECT * FROM t FOR UPDATE',
]));

// ---------------------------------------------------------------- H7: the same SQL through psql
T('RED-PROOF H7: psql schema and unbounded row changes are refused past the first `;`, across lines and piped in', () => all('deny', bash, [
  'psql -c "select 1; drop table users"', 'psql -c "delete\nfrom users"', 'psql <<EOF\ndrop table users;\nEOF', 'echo "drop table users" | psql',
  'psql "postgres://u@h/d?a=1&b=2" -c "drop table users"', 'psql --host=h -c "update users set a = 1"',
  'psql -c "alter table users add y int"', 'psql -c "create table t (id int)"',
]));
T('H7: psql reads, and searching for the word psql, stay ungated', () => all('allow', bash, [
  'psql -c "select 1"', 'psql --host=h -c "select * from users where id = 1"', 'rg psql docs; rg alter src', 'psql -c "update users set a = 1 where id = 3"',
]));

// ---------------------------------------------------------------- H11: abbreviations and digits
T('RED-PROOF H11: git takes any unambiguous start of a long option, and each one is refused like the whole word', () => all('deny', bash, [
  'git push --del origin x', 'git push origin --de x', 'git push --mir origin', 'git push --m origin', 'git push --prun origin', 'git push --pru origin',
  'git branch --del x', 'git branch --d x', 'git reset --har', 'git reset --h HEAD~1', 'git pull --reb', 'git pull --rebas=merges origin main',
  'rm --r --f build', 'rm --recurs build --forc',
]));
T('RED-PROOF H11: a digit in a cluster of short flags does not hide the force beside it', () => all('deny', bash, [
  'git push -4f origin main', 'git push -f4 origin main', 'git push -6d origin old-branch', 'git pull -4r',
]));
T('H11: the options that only look like them stay ungated', () => all('allow', bash, [
  'git push --dry-run origin main', 'git push --progress origin main', 'git push -4 origin main', 'git push origin my--demo', 'git branch --merged main',
  'git reset --help', 'git pull --recurse-submodules', 'git pull -4', 'git fetch --prune', 'rm --force a.log',
]));

// ---------------------------------------------------------------- H12: what psql was given, and what is only beside it
T('RED-PROOF H12: a search, a redirect or a file name beside a psql read is not a schema change', () => all('allow', bash, [
  'psql -c "select * from t" | grep alter', 'psql -c "select * from pg_roles" > grant.txt', 'psql -f migrations/alter.sql', 'psql -U me -d app -f sql/alter.sql -v x=1',
  'psql -c "select 1"; rg "alter table" src', "psql -c \"select 1\" | grep -i 'revoke all'", 'psql -c "select 1" && grep alter src/a.sql', 'psql -c "select 1" | grep "drop"',
]));
T('RED-PROOF H12: a here-string is read like a heredoc', () => all('deny', bash, [
  'psql app <<< "alter table x add y int"', "psql app <<<'update users set a = 1'", 'psql <<<"create table t (id int)"',
]));
T('RED-PROOF H12: a wrapper before psql does not hide the statement it is handed', () => all('deny', bash, [
  'sudo -u postgres psql <<EOF\nalter table x add y int;\nEOF', 'docker exec -i db psql -U p <<EOF\nupdate users set a = 1;\nEOF', 'timeout 5 psql app <<EOF\ncreate table t (id int);\nEOF',
  'echo "alter table x add y int" | sudo -u postgres psql app', 'echo "alter table x add y int" | docker exec -i db psql',
]));
T('RED-PROOF H12: a quoted table name in a heredoc is still the table being changed', () => all('deny', bash, [
  'psql app <<EOF\nupdate "Users" set a = 1;\nEOF', "psql app <<EOF\ndelete from users where 'a' = 'a';\nEOF", 'psql app <<EOF\ntruncate "Users";\nEOF',
]));
T('H12: a narrow change in a heredoc, and a document that mentions psql, stay ungated', () => all('allow', bash, [
  "psql app <<'SQL'\nupdate t set a = 'x' where id = 2;\nSQL", 'psql app <<EOF\nselect * from "T" where "a" = "b";\nEOF', 'cat > db.md <<EOF\nUse psql here.\nNever alter table x by hand.\nEOF',
]));
T('RED-PROOF H12: a temporary table is gone with its session, so making one is not a schema change', () => all('allow', sql, [
  'CREATE TEMP TABLE x AS SELECT 1', 'create temporary table x (a int)', 'SELECT 1; CREATE TEMP TABLE y (a int); SELECT * FROM y',
]));
T('H12: a table that is not temporary is still schema, whatever it is called', () => all('deny', sql, [
  'CREATE TABLE temp (a int)', 'CREATE UNLOGGED TABLE t (a int)', 'CREATE TEMP TABLE y (a int); CREATE TABLE z (a int)', 'CREATE TEMP TABLE y (a int); DELETE FROM users',
]));

// ---------------------------------------------------------------- run
let pass = 0;
const fails = [];
for (const t of tests) {
  try { await t.fn(); pass++; } catch (e) { fails.push({ name: t.name, message: e.message }); }
}
for (const f of fails) console.log(`FAIL  ${f.name}\n      ${String(f.message).split('\n')[0]}`);
const red = tests.filter((t) => t.name.startsWith('RED-PROOF')).length;
console.log(`HOOK SPELLING ASSERTIONS  ${pass}/${tests.length} pass, ${fails.length} fail`);
console.log(`  ${red} of them are RED-PROOF: each feeds the guard plain spellings that once walked past it and asserts every one is refused.`);
if (fails.length) throw new Error(`hooks-spellings-test.mjs: ${fails.length}/${tests.length} assertion(s) failed.`);
