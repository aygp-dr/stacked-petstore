# stacked-petstore

A fake petstore that stands in for a running web application, so a deploy pipeline has something to deploy, test and break. It is static: every route is a page generated at build time and served from GitHub Pages. Nothing is sold; the forms go nowhere.

Live: https://aygp-dr.github.io/stacked-petstore/ · the pipeline it serves: `jwalsh/stacked-deployments`.

## The gate

```mermaid
flowchart LR
  A[lint-src: pets.json] --> B[build: every route to dist/]
  B --> C[lint-dist: titles, build stamp, links, no external URLs]
  C --> D[e2e: Playwright drives the pages]
  D --> E[smoke: version.json serves this sha]
  E --> M[merge to main]
  M --> P[deploy to Pages]
  P --> V{smoke and e2e on the public URL}
  V -->|healthy| T[move the production tag]
  V -->|unhealthy| R[redeploy the production tag]
  R -->|unhealthy again| H[halt: a person repairs]
```

Every pull request runs `gate` (the first five stages) and `selftest`; both are required to merge. After the merge, `deploy` gates the commit again, deploys it, checks the public URL and moves the `production` tag, or redeploys the last `production` commit.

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

| fault | what it breaks | caught by |
|---|---|---|
| `bad-data` | two pets share an id | lint-src |
| `build-crash` | the build exits non-zero | build |
| `broken-link` | the nav links to a page that does not exist | lint-dist |
| `adopt-missing` | pet pages have no adopt button | e2e |
| `js-error` | `app.js` throws on load; every page still returns 200, so only a browser sees it | e2e |
| `wrong-sha` | production serves a different build from the one deployed; a PR build can't show it | smoke on the public URL, after deploy |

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
```

`CHROME_PATH=/path/to/chrome-headless-shell` uses a browser you already have instead of downloading Playwright's.
