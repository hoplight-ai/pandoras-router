# POLICY — the per-repo facts the router carries, so no lane has to reason them out

> Copy this file to `_handoffs/_lanes/POLICY.md` at your workspace root and edit it.
>
> Machine-read by `src/lib/policy.mjs`. Every table is found by the HTML comment marker above it,
> never by its heading, so you can rewrite all the prose you like and the columns keep parsing.
> A table is read whole or refused: a row cut off from its table by a blank line, a comment or a
> sentence, a row with more cells than columns, and a marker used twice each refuse to load. Write a
> literal pipe in a cell as `\|`, and put a marker you only mention in backticks.
>
> **A repo that is not in the `repos` table routes nothing.** The allocator refuses to card it and
> says so by name. Guessing a deploy style or a verification method is how a lane ships a change
> nobody proved, so the router does not guess.

## Seats

A **seat** is one dispatcher: a person or an agent session that owns a set of repos and fires lanes
in them. Every repo names exactly one, in the `dispatch` column below, so ownership is a column
rather than prose typed into several places that drift apart.

This table is OPTIONAL. Leave it out and any seat name is accepted, which is what you want on day
one. Declare it once your seats are real, and a typo in the `dispatch` column starts failing loudly
instead of routing work to a seat nobody is sitting in.

<!-- table: seats -->

| seat | who sits in it |
|---|---|
| product | the product dispatcher |
| infra | the infrastructure dispatcher |

## Repos

`tier` is a **scarcity rule only**. On an unconstrained day it gates nothing: everything fires in
parallel. It decides one thing — when capacity is short and something has to yield, the higher tier
number yields first.

`writers` is a real limit at all times: how many sessions may hold this repo at once. A repo above
1 is only safe because the allocator proves every concurrent pair's declared file scopes disjoint
by path comparison (`src/lib/scope.mjs`), never by judgment.

`deploy` is one of `push` (pushing main deploys), `push+fns` (functions ship by a separate command
first, then push), `cli` (push deploys nothing; a command does), `none`.

`build` is OPTIONAL, and a table with no `build` column at all is read exactly as it was before the
column existed: every repo is built with npm. It is described under `verify` below.

`verify` is how a close proves the deploy, and the close runs exactly the form named here, never
another one in its place:

* `sha:<path>:<jsonField>` — the url plus path answers JSON whose field names a commit containing
  the lane's commit. Cannot pass on stale bytes.
* `header:<path>:<headerName>` — the same echo, read from one response header.
* `string` — the repo's `liveness` row below: its url must answer 200 and carry its `expect`
  string. Best-effort evidence.
* `script:<name>` — `npm run <name>` in the lane's checkout; the exit code is the grade.
* `none` — nothing to prove; the gate records `n/a`.

Any other value refuses to load, and the error lists these five. When a sha or header probe cannot
reach its endpoint, the gate records skip or no with the reason; it never falls back to the string
probe. The sha and header forms take auth and timeout from the repo's `liveness` row when it has one.

`url` is an absolute `http://` or `https://` URL, or `-` for a repo that serves nothing. Anything
else refuses to load and names the repo and the value — the same rule the liveness table's own url
has always been held to.

`build` is how this repository is built, for a repository that npm cannot build. **A value is an
argument array, never a command line:** the command and its arguments separated by spaces, handed
to the operating system as a list and never to a shell. So `pnpm build`, `yarn build`,
`bun run build`, `cargo build --release`, `go build ./...` and `make build` all work, and a pipeline,
a redirect, a variable or a second command does not — the column refuses `|`, `&`, `;`, `<`, `>`,
`$`, a backtick and a newline at load, by name, before any close starts anything. The first token
must be a bare command name, looked up on PATH and nowhere else, so a repository cannot point its
own gate at a file it ships. `-` means "build this with npm", which is the behaviour every repo had
before this column existed; a blank cell is refused, because a blank is an unfinished row rather
than a decision.

The time limit, the kill and the output cap are the dispatcher's, not the repository's, and nothing
in this file can change them. See "What this touches on your machine" in the README.

<!-- table: repos -->

| repo | tier | writers | dispatch | port | deploy | verify | url | build |
|---|---|---|---|---|---|---|---|---|
| `web` | 1 | 3 | product | 5173 | push | `sha:/api/status:release` | https://web.example.com | - |
| `api` | 1 | 2 | product | 5174 | push+fns | `string` | https://api.example.com | - |
| `repo-a` | 2 | 1 | infra | 5175 | cli | `string` | https://repo-a.example.com | `cargo build --release` |
| `docs` | 3 | 1 | infra | - | push | `none` | - | - |

## Liveness — the probe that proves a merged change is actually serving

OPTIONAL, and the close SKIPS any repo missing from it, out loud, with the reason. A skip is never
a pass: an unmeasured deployment cannot grade DONE.

Columns:

* `url` — the absolute http(s) URL to GET.
* `expect` — a string that must appear in the response body, or `-` for "a 200 is enough". A blank
  is refused, because passing any page that answers 200 has to be a decision.
* `auth` — `-`, `basic:<ENV_VAR>`, `cookie:<ENV_VAR>`, or `header:<Name>:<ENV_VAR>`.
* `timeout` — milliseconds, or `-` for 10000.

**A credential is NAMED here, never written here.** `auth` carries the NAME of an environment
variable; the value is read at probe time and never printed, not in a verdict and not in an error.
If the variable is unset, the gate SKIPS rather than sending the request bare — grading the
resulting 401 would measure the credential instead of the deployment.

The two rows below are the two shapes worth copying: a public URL with no auth, and a URL behind
HTTP basic auth whose `user:password` pair lives in an environment variable you choose.

<!-- table: liveness -->

| repo | url | expect | auth | timeout |
|---|---|---|---|---|
| `web` | https://web.example.com/ | - | - | - |
| `repo-a` | https://repo-a.example.com/health | `build-ok` | `basic:PANDORAS_REPO_A_PROBE_AUTH` | 8000 |

## Surfaces — where a changed file shows up on the deployed site

OPTIONAL. It lets the `string` verify form probe the file a lane actually changed instead of the
site's root URL. `self` means the file is served verbatim at its own path under the site root;
`none` means the path reaches no rendered page at all, so nothing can be probed and the gate is
EXEMPT rather than failed.

A repo with no rows here keeps the root-URL behaviour.

<!-- table: surfaces -->

| repo | path | surface |
|---|---|---|
| `repo-a` | `public/tools` | self |
| `repo-a` | `.github` | none |

## Exclusive paths — the paths a lane must hold alone

OPTIONAL. Some paths are global machinery rather than lane-local files: a numbered migrations
directory is a sequence applied in order, a deploy-all command ships every function in one folder
including a neighbour's half-merged one, and `package.json` merges as text but breaks as semantics.

A lane whose declared scope touches one of these is widened to that path for comparison, so two
lanes sharing the hazard serialize and two lanes sharing nothing still run side by side.

<!-- table: exclusive -->

| repo | path |
|---|---|
| `api` | `db/migrations` |
| `api` | `db/functions` |
| `web` | `package.json` |

## Env — the allowlist for a fresh worktree's `.env.local`

OPTIONAL, and it is the only thing that lets a credential out of a repository. `lane-open` copies
`.env.local` keys into a fresh worktree so a lane's first job doesn't fail cold on a missing
credential, and it copies exactly the keys a row here names — space-separated, names only, no
values live in this file. **A repo absent from this table gets nothing**, and `open` prints one
line naming the row to add. That default used to be the whole file into every checkout; it was
flipped so a credential leaves a repository only because somebody wrote its name down.

<!-- table: env -->

| repo | keys |
|---|---|
| `api` | `DATABASE_URL STRIPE_KEY` |

## Traps — what a lane must know before it opens here

OPTIONAL. Free text, printed on the lane card.

<!-- table: traps -->

| repo | trap |
|---|---|
| `repo-a` | push does not deploy; run the deploy command once and verify by content string |
| `api` | functions do not ship on a push — run the functions deploy FIRST, then push |

## Models

OPTIONAL. The names a brief's `Model:` line may use, and the exact id each resolves to. The code
ships with NO roster: without this table every model line reads as unrecognised on the card, which
is the honest answer. No fuzzy matching, ever; a name not in this table is named as unknown.

<!-- table: models -->

| name | id |
|---|---|
| `large 5` | `vendor-large-5` |
| `medium 5` | `vendor-medium-5` |
| `small 4.5` | `vendor-small-4-5` |
