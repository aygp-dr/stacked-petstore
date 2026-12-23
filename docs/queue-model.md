# The queue, as a model

This repository is a lab: a small, isolated project that shows a set of invariants for getting changes to production, and the procedure that tests them. This page is the model the code is tested against: the states a change and the queue can be in, the messages of one group from start to end, the invariants, and where each invariant is enforced, tested and attacked. It ends with the options that are deliberately not included and the procedure for adding one.

The rules it implements, as the owner set them:

1. One staging environment. Validation is serial.
2. One queue, and it is the single path: `main` moves only when the queue lands a group; production deploys only what the queue puts there; a revert takes the same path, first in line.
3. One deployment of the whole site.
4. A pull request reaches `main` only after production has served it. `main` therefore always describes production.

## 1. One change

```mermaid
stateDiagram-v2
  direction LR
  [*] --> Open
  Open --> Queued: C1 a collaborator adds the queue label
  Queued --> Queued: C2 not ready (draft, or a check still running)
  Queued --> Ejected: C3 a check is red, the risk rule says no, or it carries another open pull request
  Queued --> NeedsOwner: C4 it changes .github/ or queue/
  Queued --> Grouped: C5 admitted, oldest first
  Grouped --> Conflict: C6 does not merge onto the group
  Grouped --> Grouped: C7 group failed and was split, or its one retry
  Grouped --> Ejected: C8 failed alone on staging, twice
  Grouped --> InProduction: C9 its group passed staging
  InProduction --> Grouped: C10 group failed in production, rolled back, split
  InProduction --> Ejected: C11 failed alone in production (no retry)
  InProduction --> Landed: C12 production verified, group landed
  Grouped --> Open: C13 withdrawn (branch moved, label removed, closed)
  InProduction --> Open: C13 withdrawn, production rolled back
  Grouped --> Ejected: C15 a check or an approval is lost while queued
  InProduction --> Ejected: C15 the same, production rolled back
  Ejected --> Queued: C14 fixed, checks green, queue label added again
  Conflict --> Queued: C14
  Landed --> [*]
```

| state | what a person sees on the pull request |
|---|---|
| Queued, Grouped, InProduction | open, label `queue` |
| Landed | merged (by GitHub, because its head is now on `main`), label `queue:landed`, a comment naming the commit |
| Ejected | open, label `queue:ejected`, a comment naming the check, the stage, production, the risk rule's line, or the pull request it carries |
| Conflict | open, label `queue:conflict`, a comment naming the paths and what it conflicts with |
| NeedsOwner | open, label `queue:needs-owner`, a comment naming the paths |
| Open after C13 | open, no queue label, a comment saying why it was taken out |

## 2. The queue

```mermaid
stateDiagram-v2
  direction LR
  [*] --> Idle
  Idle --> Recovering: Q1 a run starts and the log ends with an intent
  Idle --> Admitting: Q2 a run starts (by hand or by the clock)
  Recovering --> Admitting: Q3 landing completed, or production put back
  Admitting --> Idle: Q4 nothing is ready
  Admitting --> Building: Q5 up to GROUP_MAX admitted (1 while the breaker is tripped)
  Building --> Validating: Q6 group commit built on main, group ref pushed
  Building --> Admitting: Q7 every member conflicted
  Validating --> Building: Q8 failed, so split, or retry a single change once
  Validating --> Deploying: Q9 passed, and it validated this very commit
  Deploying --> RollingBack: Q10 production did not verify
  Deploying --> Landing: Q11 production verified
  Landing --> Admitting: Q12 main, production tag and log moved together
  Landing --> RollingBack: Q13 push refused, a member withdrawn, or a halt appeared
  RollingBack --> Building: Q14 production is back on the tag, so split, eject, or rebuild
  RollingBack --> Halted: Q15 the rollback did not verify
  Admitting --> Halted: Q16 main or production is not what the queue left
  Validating --> Halted: Q17 staging validated another commit
  Landing --> Halted: Q18 what landed is not what was validated
  RollingBack --> Halted: Q19 after a refused landing
  Halted --> Idle: Q20 cleared, with a reason, by someone allowed to
```

`Halted` is the only state that stops everything. Every other failure costs the change that failed, or one group's time.

## 3. One group, end to end

```mermaid
sequenceDiagram
  participant PR as pull requests
  participant D as driver (41-queue-drain.yml, from main)
  participant R as refs (main, production tag, refs/queue/log)
  participant S as staging (50-env-staging.yml)
  participant P as production (60-env-production.yml)
  D->>R: M1 read main, the production tag, the log, the halt ref
  Note over D,R: halted, or main is not where the log says: stop (I3, I8)
  D->>P: M2 what does the public URL serve?
  Note over D,P: not the production tag: halt (I4)
  D->>PR: M3 list the queue label, oldest first, with checks and the risk rule run from main
  D->>PR: M4 eject what is red or unapproved, pass over what is not ready
  D->>R: M5 build the group commit on main, push it as a group ref
  D->>PR: M6 eject a member that conflicts, naming the paths
  D->>S: M7 validate the group ref (the gate, on that commit)
  S-->>D: M8 verdict: commit, tree, failing stage or build digest
  alt staging failed
    D->>R: M9 log: split, or retry, or ejected with the stage
  else staging passed
    D->>PR: M10 still open, still labelled, same head, still approved?
    D->>R: M11 log: intent (members, base, group head, production as it is)
    D->>P: M12 deploy that build (by run id and digest) and verify it
    alt production failed
      D->>P: M13 roll back to the production tag, verify
      D->>R: M14 log: rolled-back, then split, or eject with no retry
    else production verified
      D->>PR: M15 still open, still labelled, same head, still approved?
      D->>R: M16 set the queue status on the group head
      D->>R: M17 one push: main, production tag, log record `landed`
      Note over D,R: refused: roll back (M13), log, halt
      D->>R: M18 read main back: is it the validated commit and tree?
      D->>PR: M19 label queue-landed, comment with the commit
    end
  end
  D->>R: M20 delete the group ref
```

## 4. Invariants

Each is checked after every local test case (`invariants()` in `queue/test.mjs`), including the cases where something fails, and the ones that can be read from refs are checked again by the scenario run on GitHub.

| | invariant | where it is made true | tested by | a planted fault that must be caught |
|---|---|---|---|---|
| I1 | After every run, `main` and the `production` tag hold the same tree. | M17: one push moves both. M13 and Q14 put production back before anything else happens. | every case; T03, T07, T13 for the failure paths | `forget-tag`, `no-rollback` |
| I2 | A commit the queue lands is the commit staging validated and production served, unchanged. | Q9 compares the commit GitHub records for the staging run, and the run's own report (M8), with the group head; M12 deploys by run id and digest, and `60-env-production.yml` refuses a group unless that run is green on that commit and the queue's log ends with the intent to deploy it; M17 pushes that same commit; M18 reads it back. | T01, T11, T27, T28 | `land-without-validating`, `skip-production`, `skip-tree-check`, `trust-unattested`, `trust-any-status` |
| I3 | `main` moves only when the queue lands a group. | The ruleset: `main` takes only a fast-forward to a commit carrying the status `queue`, which the driver sets only after staging's `exec / gate` and `exec / selftest` passed on that commit and production served it. The driver: M1 compares `main` with the last `landed` or `clear` record and halts on a difference, or on finding no such record (Q16). | T06, T14, T20, T22 (a deleted log) | `ignore-main-move`, `no-log` |
| I4 | Production serves the commit the `production` tag names, unless the queue is halted for a rollback that did not verify. | M2 before admitting; M13 after any production failure; Q15 otherwise. | T03, T10, T13, T21 | `no-rollback`, `retry-production` |
| I5 | The update log only grows, and its records are numbered 1..n. | Every append is a compare-and-swap on `refs/queue/log` with the previous record as parent. | every case | `no-log` |
| I6 | The queue never rewrites a pull request's branch. | The driver only reads heads (M3, M10, M15); a group is built from objects, never by pushing to a branch it does not own. | every case; T07 | `ignore-head-move` |
| I7 | A pull request is labelled landed exactly when its head is on `main`; it has at most one outcome; every landing is in the log. | C12 and M19; C3, C6, C8, C11. | every case; T02, T04, T19, T24 | `eject-group`, `no-retry`, `retry-twice`, `follow-renames`, `admit-stacked` |
| I8 | A halt is a recorded state. While halted nothing is admitted and nothing lands. It is cleared only by a logged act that gives a reason, and only when production serves `main`. | M1 on every run, again before M11 and before M17; Q20. | T06, T10, T11, T20, T21 | `ignore-halt` |

Rules about admission are not invariants of the estate, but they are tested the same way: order (T15, `order-by-number`), checks (T16, `ignore-checks`; a check made required later, T25, `exercise-3.31`; a late result for an older commit, T26, `exercise-3.32`: see [`sicp-framing.md`](sicp-framing.md)), the pipeline's own files (T17 and T24, `admit-workflow-changes`), the risk rule (T18, `ignore-risk`), the circuit breaker (T12, `breaker-off`), recovery after a crash (T13, `no-recovery`).

## 5. The update log

`refs/queue/log` is a chain of commits with empty trees; each commit message is one JSON record. Read it with `git fetch origin 'refs/queue/*:refs/queue/*' && git log refs/queue/log`, or `node queue/driver.mjs status`.

| kind | written when | fields beyond `seq`, `at` |
|---|---|---|
| `intent` | before a group is deployed to production (M11) | `prs`, `base`, `group_head`, `production`, `staging_run`, `staging_attempt`, `digest` |
| `landed` | in the landing push (M17) | `prs`, `old_main`, `main`, `group_head`, `production_old`, `production`, `staging_run`, `staging_attempt`, `deploy_run`, `deploy_attempt`, `digest`, `after_retry`, `recovered` |
| `rolled-back` | production was put back on the tag (M14) | `reason`, `prs`, `group_head`, `to`, `deploy_run`, `deploy_attempt`, `split` |
| `split`, `retry` | a failed group was split; a single change got its one retry | `prs`, `stage`, `run` |
| `ejected` | a pull request left the queue | `reason` (`checks`, `risk`, `stacked`, `conflict`, `failed`, `production`, `needs-owner`, `head-moved`, `label-removed`, `closed`), `prs`, `stage`, `paths`, `against` |
| `halt` | with the halt ref, in one push | `reason`, `detail`, `main`, `production` |
| `clear` | the queue was given its first baseline, a halt was cleared, or a hand-landed `main` was adopted | `reason`, `actor`, `main`, `production`, `halted_for` |
| `breaker-trip`, `breaker-clear` | the circuit breaker | `count`, `threshold`, `window`; `reason`, `actor` |

**Order of the landing, and a crash in it.** The landing is one push of three refs: `main`, the `production` tag and the log. GitHub applies it as one transaction (experiment 011 in the plan this lab serves: all three move, or none). Where a remote cannot do that, the driver pushes them in this order: `main`, then the tag, then the record. `main` goes first because it is the step that can be refused (a stale lease, the ruleset), and until it has succeeded the tag must keep naming the commit to roll back to. A crash after `main` and before the tag leaves `main` ahead of the tag while production already serves `main`'s tree, and the log ending in the `intent` record. The next run reads that record (Q1): `main` equals the intent's group head, so it moves the tag and writes the `landed` record, marked `recovered`. A crash before `main` moved leaves the same `intent` with `main` unchanged; the next run redeploys the tag and writes `rolled-back`. It redeploys even if the public URL still shows the tag, because the dead run's deploy may be in flight, and the rollback queues behind it. T13 plants both.

**Halt reasons.** `no-baseline` (the log has no record of where the queue left `main`: a new estate, or a deleted log), `main-moved` (something other than the queue moved `main`), `production-differs` (`main` and the tag hold different trees), `production-drift` (the public URL serves something else), `validation-mismatch` (staging validated another commit), `unattested` (GitHub's record of the staging run does not vouch for the commit: re-run, started by someone else, or not the only green one), `foreign-status` (the commit already carried a `queue` status that no run of the queue set), `rollback-failed`, `landing-refused` (the remote refused the push; its words are in the record), `race` (another driver landed first), `tree-check` (what is on `main` after landing is not what was validated).

## 6. What the mock cannot guarantee

- **The `queue` status is self-attested.** `main` accepts a commit that carries it, and any workflow in this repository that holds `statuses: write` could set it. The ruleset pins the status to GitHub Actions, which keeps people and other apps out; it does not keep another workflow in the same repository out. So: only `41-queue-drain.yml` holds `statuses: write` or `contents: write`, `queue/lint-workflows.mjs` fails the build if that changes, and changes under `.github/` are never admitted by the queue. A collaborator who can push a branch can still run their own copy of a workflow from that branch. GitHub's merge queue closes this; a mock cannot.
- **Which run vouches is read back, exactly; who started it cannot be.** A re-run keeps a run's id, and two runs can be green on one commit, so "a green staging run exists" is not evidence. `queue/attest.mjs` asks GitHub's record instead: one run of `50-env-staging.yml`, started by dispatch from a workflow, on a group ref that is still at this commit, at the attempt the driver read; exactly one `exec / gate` and one `exec / selftest` check from that run, from GitHub Actions, both green, and no second green one; the log ending with the intent to deploy this commit from that run and attempt; and the group carrying `main`'s `.github/` and `queue/`. The driver asks when staging finishes and halts as `unattested` (T27). `60-env-production.yml` asks again with `main`'s copy of the script before it deploys a group, refuses a re-run of itself, and stamps the run id and attempt into `version.json`, which its verify step reads back from the public URL. Before landing, the driver refuses a commit that already carries a `queue` status no drain run set, puts production back and halts as `foreign-status` (T28). A sync is refused unless the person who started it has the role that may clear the queue. The limit: every workflow in a repository is the same GitHub app. The record says "a workflow here did this", never "the queue did", and a status carries only a link to a run, which another workflow can copy. Telling the queue apart from the repository's other workflows needs an identity of its own (an app whose key only a job on `main` can reach), or GitHub's merge queue.
- **Trusted and untrusted runs.** A run started by hand on `main` or by the schedule executes `main`'s copy of the driver: trusted. `40-queue-admit.yml` runs on a pull request event, which executes the pull request's copy of that file: untrusted, and given only the permission to start a workflow.
- **The group's own gates.** Staging runs the group commit's gate, which includes the members' changes to the gate. The queue cannot close that; review does: the risk rule makes any pipeline path high risk ([`REVIEW.md`](../REVIEW.md)), and the queue runs that rule itself from `main`. What the queue does close: changes under `.github/` and `queue/` are never admitted, and which commit a staging run was on is taken from GitHub's record of the run, not from the run's own report.
- **The platform failing is not a change failing, mostly.** A staging run that never starts or runs out of time fails that run of the queue and blames nothing. A run that ends before the gate gives a verdict is charged to the group, because a change that breaks the install looks the same; the one retry absorbs the rest.
- **The schedule is a floor, not a clock.** `41-queue-drain.yml` asks for a run every fifteen minutes. Over its first two days (2026-12-18 to 12-20, eleven scheduled runs) GitHub started one every 172 to 380 minutes, median 268. So a change whose kick never fires is still admitted with no event, as T16 shows, but hours later, not minutes. Nothing in the driver depends on the interval. What depends on it is how long a halt, or a pull request whose kick was lost, goes unnoticed: a person who needs the queue now starts it by hand on `main`.
- **A deploy that was asked for and not confirmed is still pending, not absent.** On 2026-12-20 the driver dispatched the production deploy and GitHub accepted it, then left the run queued with no jobs for 30 minutes; its status page read operational, and the run could not be cancelled. The driver looks for its run for three minutes, found none, and stopped, blaming no change; the log ended with the intent. The next run of the driver, started by hand, recovered as section 5 describes: it redeployed the commit the `production` tag names, removed the group, admitted the change again and landed it. The late run started during that second attempt and refused itself, because its commit was no longer the head of a group. Had it started first, production would have served a group that no driver was watching. Nothing here notices an intent that has had no outcome for longer than a deploy takes: a person does, or the next scheduled run, hours later.
- **A workflow that has just been renamed cannot be started at once.** When the workflows were renamed by stage and landed by hand (2026-12-21), the sync of `60-env-production.yml` asked for in the same second was refused: "not found on the default branch". The same call was accepted less than a minute later. After a hand landing that adds or renames a workflow, try the sync again before treating it as broken.
- **One long job.** A group that keeps splitting is worked through inside one run of the driver, which GitHub ends after six hours. The next run recovers from the log.
- **Owners, not just people.** The mock counts approvals; it does not check that one of them is a code owner. That check is a parameter of a ruleset's pull request rule, and `main` here has no pull request rule, because the queue lands by pushing.
- **The tag and the queue's refs** are not protected by a ruleset. Moving them by hand is detected (leases fail, the checks before admitting halt, a deleted log halts as `no-baseline`), not prevented. A log rewritten to a consistent lie would not be detected.
- **Staging's checks do not bind on `main`; the `queue` status does.** The first live landing (2026-12-18) was refused: the group commit carried green `gate` and `selftest` check runs (since renamed `exec / gate` and `exec / selftest`) from the staging run and a green `queue` status, and GitHub answered "2 of 3 required status checks are expected". Pushing commits to scratch branches with one required check each showed why: a check run from a `workflow_dispatch` run does not count toward a required check on a push, whether the queue or a person dispatched it; a check run from a `pull_request` event counts; a commit status counts. The workflow token cannot start a run any other way, so the ruleset requires `queue` alone, and that `gate` and `selftest` passed on the landed commit is the driver's word (Q9), not GitHub's. The queue did what it should on the refusal: production went back and it halted with GitHub's text.

## 7. What is different from GitHub's merge queue, and moving to it

| | GitHub's merge queue | this mock |
|---|---|---|
| intent | "Merge when ready" | the label `queue` |
| who moves `main` | GitHub, and nothing else can | a push by the workflow token, allowed by a status only the queue sets |
| groups | built speculatively, several at once | one at a time |
| a failed group | the failing entry is removed and those behind it rebuilt | split in two; a single failure retried once, then ejected |
| production before the merge | not part of it: a group merges when its checks pass | part of it: the group is deployed and verified, then lands |
| pull request branches | not rewritten | not rewritten |
| pull requests marked merged | by GitHub | by GitHub, because each member's head is a parent of a commit on `main` |
| code owner review | the ruleset's pull request rule | not checked (see above) |

To move: (1) in the ruleset, add the merge queue rule with build concurrency 1 and the group size you want, add the pull request rule back, require `exec / gate` and `exec / selftest` again (checks reported on a `merge_group` commit are the ones that queue waits for, and `50-env-staging.yml` reports them under the names a pull request does), and remove the `queue` context; (2) disable `41-queue-drain.yml` and `40-queue-admit.yml`; (3) keep `50-env-staging.yml` as it is: it already triggers on `merge_group` and reports `gate` and `selftest` on the group commit. Production-before-merge does not come with GitHub's queue; the nearest equivalent is a required deployment to a production environment in the merge group's checks.

To check on the real queue, because a mock cannot show it: what happens to the rest of a group when one entry fails; whether the commit validated in a merge group is the commit that lands (it is what lets production deploy the validated build); how a revert behaves at the head of a busy queue; and whether a required production deployment inside `merge_group` holds the merge the way M12 does here.

## 8. Not included, on purpose

| option | status | what it is |
|---|---|---|
| `MERGE_AFTER=staging` | designed, not built: the driver refuses to start with it | Land when staging passes; deploy `main` afterwards. I1 weakens to "the production tag is an ancestor of `main`", a bad change can sit on `main` until production rejects it, and a revert through the queue (first in line) becomes routine. The sequence loses M11 to M15 before the landing and gains a deploy and a possible rollback after it. |
| an intermediate branch (`stable`, `devel`) between the queue and `main` | decided against for now: kept flat | The head of the deploy stack would be a long-lived branch, and `main` would follow it. Here the transient group ref plays that part for one run, and nothing long-lived sits between a pull request and `main`. It is the worked example below. |
| landing through a pull request of the group's own | designed, not built: the fallback if a remote refuses the landing push | The driver opens a pull request from the group ref and merges it through the API. It needs the repository setting that lets workflows create pull requests, lands a merge commit rather than the validated commit itself, and cannot be atomic with the tag and the log. |
| a second staging environment, per-application queues, speculative groups | decided against | Each is a second path or a second environment; the rules at the top exclude them. |
| quarantine of flaky tests | not built | The log records every retry (`retry`, `after_retry`); nothing acts on the count yet. |

## 9. Adding an option

In this order. Each step is a place where the option can be found wrong cheaply, before the next, more expensive one.

1. **Say what it is and what it must not break.** One paragraph, and the invariants from section 4 it touches.
2. **The two diagrams.** Add its states and transitions to sections 1 and 2 and its messages to section 3. If it cannot be drawn, it is not understood yet.
3. **The invariants.** Restate the ones that change; add the new ones; say which transition or message makes each true. An option with no new or changed invariant is either trivial or not yet thought through.
4. **Planted faults.** For each new transition, the way the driver could get it wrong without anyone noticing: add it to `DRIVER_FAULTS` in `queue/driver.mjs` with the test case that must catch it. If the option needs a change that fails in a new place, add that to the fake forge (`queue/forge-fake.mjs`) and, where it can be real, to the site's own faults.
5. **Local tests.** A case in `queue/test.mjs` for each new path, saying what must happen; the invariant check extended. `gmake queue-test`, then `gmake queue-selftest`: every new fault must be caught by its case.
6. **A scenario run.** `node queue/scenario.mjs --local`, then on GitHub against the real workflows, with the plan extended if the option changes where a change can end.
7. **Then** the workflow, the ruleset proposal (`queue/ruleset.json`), `AGENTS.md` and the README.

**Worked example, described and not built: a stabilising branch.** Suppose groups should land on `stable` first, and `main` should follow only after `stable` has been in production for some time.

1. *What it is:* `stable` is the head of the deploy stack; `main` trails it. *Must not break:* I2, I3, I8. *Changes:* I1, I4.
2. *Diagrams:* a change gains a state between InProduction and Landed (on `stable`, not yet on `main`). The queue gains `Promoting` after `Landing`, and a new halt edge: `stable` is not a descendant of `main`. The sequence gains "push: `stable`, production tag, log" in place of M17, and later "push: `main` to `stable`, log record `promoted`".
3. *Invariants:* I1 becomes two: the production tag and `stable` hold the same tree; `main` is an ancestor of `stable`. I3 applies to both branches. New: `main` only ever moves to a commit that `stable` has held for the soak time; a rollback moves `stable` back (by a revert group, never a force push) and never touches `main`.
4. *Planted faults:* `promote-without-soak`, `promote-unverified` (moves `main` to a commit production never served), `stable-moved-outside`, `rollback-touches-main`.
5. *Local tests:* a clean group reaches `stable`, then `main`; a production failure after the landing on `stable` reverts there and `main` never sees it; `stable` moved from outside halts; a crash between the `stable` push and the promotion is recovered from the log.
6. *Scenario:* the plan gains an outcome, "on `stable`, reverted before promotion", for a fault that shows only after a soak.
7. *Ruleset:* the same three statuses on both branches, and no force push on either.

What it would cost, and why it is not here: a second long-lived ref that can disagree with the first, a second set of leases, and one more place where a person can be unsure which branch describes production.
