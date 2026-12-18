# stacked-petstore

A fake petstore that stands in for a running web application, so a deploy pipeline has something to deploy, test and break. It is static: every route is a page generated at build time and served from GitHub Pages. Nothing is sold; the forms go nowhere.

Live: https://aygp-dr.github.io/stacked-petstore/ · the pipeline it serves: `jwalsh/stacked-deployments`.

## The gates

```mermaid
flowchart LR
  A[lint-src] --> B[deps] --> C[unit] --> D[build] --> E[secrets] --> F[check-js]
  F --> G[lint-dist] --> H[a11y] --> I[contract] --> J[budget] --> K[e2e] --> L[smoke]
```

Every pull request runs all twelve in order and stops at the first that fails, naming it (`gate: FAIL at <stage>`). `selftest` plants a fault for each and checks that the first stage to fail is the right one. An approval does not get a change past any of them.

| stage | what it refuses | planted fault |
|---|---|---|
| `lint-src` | invalid pet data | `bad-data` |
| `deps` | a dependency that is not allowed, not pinned exactly, or out of step with the lock | `unpinned-dependency` |
| `unit` | wrong answers from the pure functions (`node --test`, no dependencies) | `age-plural` |
| `build` | a build that exits non-zero | `build-crash` |
| `secrets` | anything shaped like a credential, in tracked files or in the built site | `leaked-key` |
| `check-js` | a script that does not parse | `js-syntax` |
| `lint-dist` | missing titles or build stamps, broken or external links | `broken-link` |
| `a11y` | a page without exactly one heading, a field without a label, a control without a name | `unlabelled-input` |
| `contract` | a breaking change: a promised route, JSON field or element that is gone | `field-renamed`, `route-removed` |
| `budget` | page weight over its budget | `bloat` |
| `e2e` | a journey a person can no longer complete, or any script error in the page | `adopt-missing`, `js-error` |
| `smoke` | the served build is not this commit | `wrong-sha` (production only) |

[`contract.json`](contract.json) and [`budget.json`](budget.json) are the promises. Changing one is how a breaking change is declared, and it is a high-risk change ([`REVIEW.md`](REVIEW.md)).

### Passing alone, failing together

Some changes pass every gate by themselves and fail only in combination. That is what a queue is for: each has its approvals and its green checks, and the group still has to be refused.

- **Weight.** Scripts and styles may total 8,000 bytes; they are 2,643 today. Two pull requests that each add 3,000 bytes to `site/app.js`, one at the top and one at the bottom so that they merge cleanly, fit alone (5,643) and not together (8,643): `budget` fails on the group. (A new file under `site/` would not do it: the build copies only `app.js` and `style.css`.)
- **A route and a link.** One pull request removes the FAQ page, its nav link and its line in `contract.json`. Another adds a link to the FAQ from the contact page. Each passes; together `lint-dist` finds a broken link.
- **A function and a caller.** One renames a helper in `lib/pets.mjs` and updates its callers; another adds a new caller of the old name. Together `unit` or `build` fails.

After every pull request merges, `deploy` gates the commit again, deploys it, checks the public URL and moves the `production` tag, or redeploys the last `production` commit.

## Review

How many people must approve a change depends on its risk tier, computed from the diff and shown as a `risk:*` label: [`REVIEW.md`](REVIEW.md).

## Routes

| route | what the e2e tests do |
|---|---|
| `/`, `/pets/` | twelve pets; filter by species |
| `/pets/<id>/` | adopt: open the form, a name is required, then a confirmation |
| `/contact/` | send a message; name and message required |
| `/faq/` | open each answer |
| anything else | `404.html`, with a 404 status |
| `/version.json`, `/health.json` | the build's sha, for the smoke test |

## How it breaks, on purpose

A static site has no server to crash, so the faults are planted in the build. Each breaks exactly one stage. `selftest` plants each one and checks that the first stage to fail is the right one, and that no fault passes. If a stage stops catching its fault, `selftest` fails, and that stage's passes elsewhere prove nothing.

The table above names each fault and the stage that must catch it; `faults.mjs` is the list.

Plant one in a pull request with a `fault.json`:

```json
{"fault": "adopt-missing"}
```

That PR fails at its stage and cannot merge. `wrong-sha` is the only fault that passes the PR gate, so it is the one that exercises deploy, verify and rollback.

## 80% pass, 20% fail

`node fault-plan.mjs SEED N` says which of N test changes carry a fault: 80% none, 20% one fault chosen evenly, the same plan for the same seed. A run opens one PR per change, with `fault.json` where the plan says. It passes only if every change ended where the plan predicted: merged and promoted, stopped at the named stage, or rolled back.

## Locally

Node 22 or later. Servers bind to 127.0.0.1 only.

```sh
npm ci
gmake gate                 # all five stages
gmake selftest             # every fault, caught where it should be
gmake serve                # http://127.0.0.1:4173/
FAULT=js-error gmake gate  # see one fault fail
gmake unit                 # the unit tests alone
```

`CHROME_PATH=/path/to/chrome-headless-shell` uses a browser you already have instead of downloading Playwright's.
