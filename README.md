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

What happens once the gates are green:

```mermaid
flowchart LR
  E[all twelve gates green] --> Q[label queue: the queue takes it from here]
  Q --> S[staging: the gates again, on the group commit]
  S --> P[production: deploy that build, smoke and e2e on the public URL]
  P -->|healthy| T[land: main and the production tag move together]
  P -->|unhealthy| R[redeploy the production tag]
  R -->|unhealthy again| H[halt: a person repairs]
```

Every pull request runs the gate (all twelve stages, the check `exec / gate`) and the selftest (`exec / selftest`); both must be green before the queue will take it. Nothing merges by hand: the label `queue` hands a pull request to [the queue](#the-queue-one-path-to-main-and-to-production), which runs the gate again on the group it is landed with, deploys that build, checks the public URL, and only then moves `main` and the `production` tag, or redeploys the last `production` commit and lands nothing.

## The workflows, in flow order

GitHub reads workflows only from the top of `.github/workflows`, so the structure is in the names: a two-digit stage, then what it is. The Actions list shows them in this order, and every check says its tier before its name. `queue/names.mjs` holds the names for the code, and `queue/lint-workflows.mjs` fails the build if a file, its `name:` or a check the queue waits for drifts from them.

| stage | file | reports | starts on | what green means |
|---|---|---|---|---|
| 10 code | `10-code.yml` | `code / static` | a pull request | lint, the dependency rule and the unit tests pass on this head. Nothing was run in a browser |
| 20 exec | `20-exec.yml` | `exec / gate`, `exec / selftest`, `exec / queue-test` | a pull request | the change, alone, builds and passes all twelve stages; every planted fault is still caught; the queue's own driver passes its cases and its faults. **The queue waits for the first two**, and for every other check on the head |
| 30 policy | `30-policy-risk.yml` | `policy / risk` (and `policy / recheck`, which re-runs it when a review arrives) | a pull request; a review | enough people have approved this head for its tier. Advice only: it is the pull request's own copy. The queue runs the rule itself, from `main` |
| 40 queue admit | `40-queue-admit.yml` | `queue / kick` | the label `queue` or `queue:first` | a run of the drain was asked for. Not a verdict on the change |
| 41 queue drain | `41-queue-drain.yml` | the status `queue`, on a group commit | that ask; by hand on `main`; a schedule that is best effort (it asks for every fifteen minutes; GitHub has run it three to six hours apart) | staging validated this commit and production served it. **The only status `main` requires** |
| 50 staging | `50-env-staging.yml` | `exec / gate`, `exec / selftest`, on the group commit | the drain (and `merge_group`, for GitHub's own queue) | the group, as one commit, passes the same gates. The driver reads it; the ruleset does not count it |
| 60 production | `60-env-production.yml` | `production / build`, `production / deploy`, `production / verify` | the drain; the owner, for a `sync` | the build staging validated is served at the public URL, and the site says it is that commit |
| 61 lab production | `61-env-lab.yml` | `lab production / build`, `lab production / deploy`, `lab production / verify` | the drain, for the lab lane | the same, against a mock: the validated build, stamped, served on loopback in the runner. It deploys nowhere ([the lab lane](#the-lab-lane-the-same-queue-on-a-branch-of-its-own)) |

Stages 10 to 40 run on pull request events, so each is the pull request's own copy of the file: evidence, not authority. Stages 41 to 61 run only from `main` (41 and 61 also from `lab`, for the lab lane only). A check that the queue waits for and that has never run on a head is not green ([`docs/sicp-framing.md`](docs/sicp-framing.md), exercise 3.31): when a check is renamed, pull requests opened before the rename wait until the new name has reported on them.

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
| `/version.json`, `/health.json` | the build's sha, for the smoke test; in production `version.json` also names the deploy run and its attempt |

## How it breaks, on purpose

A static site has no server to crash, so the faults are planted in the build. Each breaks exactly one stage. `selftest` plants each one and checks that the first stage to fail is the right one, and that no fault passes. If a stage stops catching its fault, `selftest` fails, and that stage's passes elsewhere prove nothing.

The table above names each fault and the stage that must catch it; `faults.mjs` is the list.

Plant one in a pull request with a `fault.json`:

```json
{"fault": "adopt-missing"}
```

That PR fails at its stage and the queue will not take it. `wrong-sha` is the only fault that passes the PR gate and staging, so it is the one that exercises deploy, verify and rollback: it reaches production, fails there, and never reaches `main`.

## 80% pass, 20% fail

`node fault-plan.mjs SEED N` says which of N test changes carry a fault: 80% none, 20% one fault chosen evenly, the same plan for the same seed. A run opens one PR per change, with `fault.json` where the plan says. It passes only if every change ended where the plan predicted: landed, stopped at the named stage, or rolled back. `queue/scenario.mjs` is that run ([Trying it](#trying-it)).

## The queue: one path to `main` and to production

This repository is a lab: it shows a set of invariants for landing changes and the procedure that tests them, on a site small enough to break on purpose. The queue is the centre of it. A pull request does not merge; it is labelled `queue`, and the queue does the rest. A change is on `main` only after production has served it.

```mermaid
flowchart TD
  PR[pull request: checks green, approvals as REVIEW.md asks] -->|label: queue| A[admit: oldest label first, up to GROUP_MAX]
  A --> B[build the group commit on main: one merge commit per pull request]
  B -->|a member conflicts| XC[queue:conflict, paths named]
  B --> S[staging: the gate on the group commit]
  S -->|fails| SP{more than one member?}
  SP -->|yes| H2[split in two, each half in turn]
  SP -->|no| RT{retried already?}
  RT -->|no| S
  RT -->|yes| XE[queue:ejected, stage named]
  H2 --> B
  S -->|passes| P[production: deploy that build, verify on the public URL]
  P -->|fails| RB[roll back to the production tag]
  RB -->|verified| SP2{more than one member?}
  SP2 -->|yes| H2
  SP2 -->|no| XP[queue:ejected, no retry]
  RB -->|not verified| HALT[halt: a person repairs]
  P -->|verified| L[land: main, production tag and log record in one push]
  L -->|refused, or not what was validated| HALT
  L --> D[queue:landed, pull request merged]
```

The model behind the picture, with every state, message and invariant numbered, is [`docs/queue-model.md`](docs/queue-model.md). A second reading of it, as the circuit simulator and the constraint propagator of SICP 3.3.4 and 3.3.5, is [`docs/sicp-framing.md`](docs/sicp-framing.md). [`AGENTS.md`](AGENTS.md) is the short version for whoever has a change to land.

### The rules, stated so they can be tested

| | rule | tested by |
|---|---|---|
| 1 | `main` moves only when the queue lands a group. Nothing else can write it: the ruleset takes only a fast-forward to a commit carrying the status `queue`, which the queue sets after staging and production passed on that commit, and the queue halts if it finds `main` anywhere but where it left it. | T06, T14, T20, T22; the scenario |
| 2 | Every commit on `main` was the head of a group validated on staging, in exactly that form: the commit staging reports is compared with the commit built, and with the commit on `main` after landing. | T01, T11 |
| 3 | Production takes a group only as the build its staging run made (by run id and digest), and goes backwards only by the queue's rollback to the `production` tag. | T03, T13, T21; `60-env-production.yml` refuses anything else |
| 4 | After every run, `main` and the `production` tag hold the same tree. They move in one push. | every case; the scenario |
| 5 | A revert takes the same path, first in line (`queue:first`, title `revert: ...`). | T15 |
| 6 | One staging environment, one group at a time: the workflows `staging`, `deploy` and `queue` each run alone. | by construction; T14 plants two drivers |
| 7 | A halt is recorded, stops admission and landing, and is cleared only by a logged act with a reason. | T06, T10, T11, T20, T21 |
| 8 | Every landing, ejection, halt and clear is one numbered record in an append-only log (`refs/queue/log`). | every case |

`gmake queue-test` runs the cases (T01 to T80 and T90 to T106) against scratch repositories and a stand-in for GitHub; each says what must happen and fails if anything else does. `gmake queue-test lane=lab` runs the same cases in the lab lane. The cases about the platform failing (T36 on) run twice in the main lane: against the stand-in forge, and against the real adapter (`queue/forge-github.mjs`) over a stand-in for GitHub, and T50 fails on any difference between the two. `gmake queue-selftest` plants a hundred faults in the driver itself (one that lands without validating, one that skips the rollback, one that ignores the halt, one that lands on the other lane's branch, one that ejects a change because a runner was lost, one that promotes a candidate nobody has data for, and so on) and requires the case named for each to fail. A fault that survives means the test proves nothing.

### What a failure costs

- **A conflict** while the group is built costs that pull request: it is ejected with the paths, and the group goes on. Renames are not followed: a rename against an edit of the old path is a conflict.
- **A group that fails on staging** is split in two and each half goes through again, the second on top of whatever the first landed. A single change that fails alone is retried once, then ejected with the stage the gate named. This is how two changes that pass alone and fail together are told apart: the first lands, the second fails on top of it.
- **A group that fails in production** is rolled back first, then split. A single change that fails in production is ejected without a retry.
- **The platform failing** costs time and no change. A forge that answers 5xx, a workflow that will not start, a run that never reports or ends before its gate has said anything, a deploy that stops half way, a production nobody can read: none of these is a verdict, so nothing is ejected. Every answer the queue judges is pass, fail or unknown, and only a fail may cost a change anything. The attempt is abandoned, production is put back if it was touched, every change keeps its label and its place, and the log gets an `infra` record. A run that ends that way exits 4; three, one after another, halt the queue.
- **A change that ends its own runner** gets no verdict from any gate. After every staging run that ends with no report, the queue validates `main` alone (a control). If that gives no report either, it is the platform: the queue halts and nobody is ejected. If it passes, a group is tried again and then halved like a red one, and a change is ejected only when it has ended its run twice, alone, each time between two controls of its own that passed. That is evidence, not a verdict: the comment says so and names the runs ([`docs/queue-model.md`](docs/queue-model.md), section 13).
- **Anything the queue cannot explain** halts it: `main` moved by something else, production serving something other than the tag, a rollback that does not verify, a landing push refused. `gmake queue-status` shows the reason.

### Settings

Repository variables, all optional.

| variable | default | |
|---|---|---|
| `GROUP_MAX` | 4 | most pull requests in one group |
| `MERGE_AFTER` | `production` | `staging` (land when staging passes, deploy afterwards) is designed in the model and not built: the driver refuses to start with it |
| `BREAKER_WINDOW`, `BREAKER_THRESHOLD` | 10, 3 | the circuit breaker: when more than 3 changes have been ejected for a verdict (a failed gate, or production) within the last 10 landings, each counted once, the queue goes on in groups of one and the risk rule is asked for one tier higher, until someone clears it with a reason. It never stops the queue |
| `EVIDENCE_LIMIT` | 2 | how many changes may be ejected on evidence (`ends-runner`), one after another with nothing landing between them, before the queue stops believing the evidence and halts as `evidence-streak` |
| `INFRA_RETRIES`, `INFRA_LIMIT` | 1, 3 | the platform failing: how many times one run builds and validates a group again after staging gave no verdict, and how many runs in a row may end for the platform before the queue halts |
| `ASK_RETRIES`, `PENDING_MINUTES` | 2, 120 | how many more times a call to the forge that is safe to repeat is made; how long a required check may stay unreported on a queued head before its author is told, once |
| `ROLLOUT` | `verify` | `telemetry`: in the lab lane, on the local stand-in only, a rollout in steps judged against the stable build ([`docs/rollout-model.md`](docs/rollout-model.md) has its own settings). The drain workflow does not pass it, and the main lane refuses it |
| `REQUIRED_CHECKS` | `gate,selftest` | checks that must be present and green on a head; every other check on it must be green too |
| `QUEUE_CLEAR_PERMISSION` | `admin` | the role needed to clear a halt or the breaker |
| `QUEUE_LAB_CLEAR_PERMISSION` | `write` | the same for the lab lane, and for resetting it: it has no production to answer for |

### Decided, and what is not here

- **Flat.** Nothing long-lived sits between a pull request and `main`. An intermediate branch (`stable`, `devel`) as the head of the deploy stack was considered and set aside; the group ref that exists for one run plays that part. [`docs/queue-model.md`](docs/queue-model.md) describes what adding it would take, as the worked example of its "Adding an option" procedure.
- **Merge only after production.** The alternative, merging after staging and deploying afterwards, is designed there too and not built.
- **A mock.** GitHub's merge queue is not available to this repository, so `queue/driver.mjs` stands in for it. The validation steps live in one place (`.github/actions/validate-group`, run by `50-env-staging.yml`) and are used both by the mock and by the `merge_group` trigger, so moving to the real queue changes the trigger and the ruleset, not the pipeline. The model lists what the mock does differently, what it cannot guarantee (above all: the `queue` status is set by a workflow, so the path is only as closed as the set of workflows that may write statuses, which `queue/lint-workflows.mjs` keeps at one), and what has to be checked on the real queue.

### Which runs to trust, and what the mock cannot guarantee

- **Trusted:** a run of `41-queue-drain.yml` started by hand on `main`, or by its schedule. (The schedule asks for a run every fifteen minutes. GitHub ran it every three to six hours: see `docs/queue-model.md`, section 6. The label's kick is what makes the queue prompt; the schedule is what makes it certain.) Both execute `main`'s copy of the workflow and of the driver, and the driver reads every fact (labels, checks, approvals, refs) from the API itself, not from whatever started it.
- **Not trusted:** `40-queue-admit.yml`. It runs on a pull request event, so it is the pull request's own copy of the file. It is given one permission, to start a workflow, and if it never fires the schedule admits the change anyway.
- **The `queue` status is set by a workflow.** `main` accepts a commit that carries it, so the path is only as closed as the set of workflows allowed to write statuses. That set is one (`41-queue-drain.yml`), `queue/lint-workflows.mjs` fails the build if it grows, and the queue never admits a change under `.github/` or `queue/`. A collaborator can still run a workflow of their own from a branch; the queue would find `main` moved and halt, which is detection, not prevention.
- **People, not owners.** The queue runs the risk rule from `main` and counts approvals on the head commit. It does not check that an approver is a code owner: on GitHub that is part of a ruleset's pull request rule, and `main` has no pull request rule here because the queue lands by pushing. GitHub's own merge queue can require the owner; this mock cannot.
- **The gate that validates a group is the group's own.** A change to the gate is validated by the changed gate. Review covers that, not the queue: pipeline paths are high risk in [`REVIEW.md`](REVIEW.md).
- **Not yet shown here:** that this repository accepts the landing push. It was proved on a private repository; the first landing here is the confirmation, and a refusal rolls production back and halts with GitHub's words in the log.

### Setting the queue up (the owner)

In this order, as an admin of the repository:

```sh
sh queue/owner-setup.sh labels
gh workflow run 60-env-production.yml --ref main -f mode=sync -f sha="$(git ls-remote origin refs/heads/main | cut -f1)"
# when that run is green:
gh workflow run 41-queue-drain.yml --ref main -f action=clear -f reason="queue installed; main deployed and verified"
sh queue/owner-setup.sh ruleset
```

The first makes the labels. The second deploys `main` as it is and verifies it. The third makes the queue take that `main` as its baseline and moves the `production` tag to it; until it has run, the queue halts with `no-baseline` rather than assume anything. The fourth replaces the ruleset's rules with [`queue/ruleset.json`](queue/ruleset.json): no deletion, no force push, and the status `queue` from GitHub Actions on any commit pushed to `main`. (Staging's `gate` and `selftest` cannot be required there: GitHub does not count a check from a dispatched run toward a push. See `docs/queue-model.md`, section 6.) It has no pull request rule (the queue lands by pushing) and must not gain a linear-history rule (the queue lands merge commits). The previous ruleset is saved first and `owner-setup.sh restore` puts it back.

A change under `.github/` or `queue/` (the pipeline and the queue itself) is never landed by the queue. The owner lands it by hand, and then repeats the second and third commands: the queue halts when it finds `main` moved, and the clear, with its reason, is the record of who moved it and why.

### The lab lane: the same queue on a branch of its own

A second queue, the lab lane, runs the same driver on the branch `lab`: pull requests whose base is `lab`, group refs under `queue/lab/`, a log and a halt of its own, the tag `lab/production`, the status `queue-lab`, and a mock production (`61-env-lab.yml`) that deploys nowhere. It exists so that scenarios, and changes to the queue's own code, can be run on GitHub without moving `main`, the `production` tag or the public site. A run of one lane writes none of the other's refs, takes none of its pull requests and deploys to none of its production; `queue/git.mjs` refuses the push, and T29 to T31 plant each mistake. `lab` is created and brought back to `main`'s tree by a reset, a logged act that validates and deploys the commit it makes and rewrites nothing.

```sh
sh queue/owner-setup.sh lab-ruleset   # the owner, once: the ruleset on refs/heads/lab
gh workflow run 41-queue-drain.yml --ref main -f lane=lab -f action=reset -f reason="create the lab lane"
gh pr create --base lab ...           # a pull request for the lab lane; label it queue as usual
gmake queue-status lane=lab
```

The lab lane takes changes under `queue/` (not under `.github/`: the workflow token cannot push a workflow file), so a change to the driver can be landed on `lab` and run from there (`gh workflow run 41-queue-drain.yml --ref lab -f lane=lab`) before the owner lands it on `main` by hand. That comes before the hand landing; it does not replace it. What the lab lane cannot show, and what keeps it apart, is in [`docs/queue-model.md`](docs/queue-model.md), section 10.

Because its production is a mock, the lab lane is also where a different kind of deploy is modelled: a rollout judged on telemetry. The validated build goes in beside what is served, traffic moves to it in steps, and at each step it is compared with the stable build over the same minutes. The answer is one of three, as everywhere in the queue. A worse error rate is a verdict and the change is ejected. A worse business metric alone sets that one change aside for a person (`queue:held`) and the queue goes on. Telemetry that cannot be read, is not there, or is not counts anybody can use is unknown: nothing is promoted and nobody is blamed. A change that carries a migration with no down is not rolled out at all: it is refused at admission, for a person to land. It runs on the local stand-in only (`ROLLOUT=telemetry`, cases T56 to T75 and T90 to T106); `61-env-lab.yml` is unchanged and has not run it. The public site keeps its verify step: one static site cannot split traffic between two builds, and the main lane refuses the setting. The rules, and the table of what ends where, are in [`docs/rollout-model.md`](docs/rollout-model.md).

### Trying it

```sh
gmake queue-test                      # the cases, locally
gmake queue-test lane=lab             # the same cases, in the lab lane
gmake queue-selftest                  # the faults planted in the driver
gmake scenario-local seed=7 n=12      # a seeded plan against the stand-in
node queue/scenario.mjs --seed 4 --n 10 --pairs 1 --dry-run   # a plan for GitHub: prints it, pushes nothing
node queue/scenario.mjs --seed 4 --n 10 --pairs 1             # on GitHub, in the lab lane: opens the pull requests, labels them, waits, asserts
node queue/scenario.mjs --seed 4 --n 10 --pairs 1 --lane main # the same on main and the public site; only when that is what is being tested
```

Seed 4 is a plan with both kinds of fault: one its own gate stops and one only production shows. The scenario on GitHub opens one pull request per change in the plan (and, with `--pairs`, two changes that pass alone and fail together), waits for their checks, labels them `queue` in order, and passes only if every one ended where the plan predicted, the lane's branch and its production tag hold the same tree, its production serves that commit, and no pull request branch was rewritten.

It runs in the lab lane unless told otherwise: the pull requests have `lab` as their base, nothing reaches `main` or the public site, and the lane is reset to `main`'s tree before the run and after it. With `--lane main` it runs on `main` as it always did, and then opens one more pull request that reverts everything it landed, labels it `queue` and `queue:first`, and checks that `main` is back on the tree it started from, which exercises the revert path. A change other than documentation needs an approver ([`REVIEW.md`](REVIEW.md)); an agent running the scenario passes `--co-author "Name <email>"`, its own trailer, and the person directing it counts as one.

## Locally

Node 22 or later. Servers bind to 127.0.0.1 only.

```sh
npm ci
gmake gate                 # all five stages
gmake selftest             # every fault, caught where it should be
gmake serve                # http://127.0.0.1:4173/
gmake queue-test           # the queue driver, against scratch repositories
FAULT=js-error gmake gate  # see one fault fail
gmake unit                 # the unit tests alone
```

`CHROME_PATH=/path/to/chrome-headless-shell` uses a browser you already have instead of downloading Playwright's.
