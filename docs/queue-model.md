# The queue, as a model

This repository is a lab: a small, isolated project that shows a set of invariants for getting changes to production, and the procedure that tests them. This page is the model the code is tested against: the states a change and the queue can be in, the messages of one group from start to end, the invariants, and where each invariant is enforced, tested and attacked. It ends with the options that are deliberately not included, the procedure for adding one, and the lab lane: a second copy of this queue, on its own branch, for exercising it without moving `main` or production (section 10). Section 13 is what happens when it is not a change that fails but the platform under the queue, and section 14 puts the driver's rules beside GitHub's own.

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
  Queued --> Ejected: C3 a check is red, the risk rule says no, or it carries commits of another open pull request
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
  Grouped --> Ejected: C15 a check fails or an approval is lost while queued
  InProduction --> Ejected: C15 the same, production rolled back
  Grouped --> Queued: C16 a check starts running again, or the platform fails (section 13)
  InProduction --> Queued: C16 the same, production rolled back
  Grouped --> Ejected: C17 its staging run ends with no report twice, alone, each time between two controls of its own that pass
  Ejected --> Queued: C14 fixed, checks green, queue label added again
  Conflict --> Queued: C14
  Landed --> [*]
```

| state | what a person sees on the pull request |
|---|---|
| Queued, Grouped, InProduction | open, label `queue` |
| Landed | merged (by GitHub, because its head is now on `main`), label `queue:landed`, a comment naming the commit |
| Ejected | open, label `queue:ejected`, a comment naming the check, the stage, production, the risk rule's line, or the pull request whose commits it carries |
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
  Validating --> Building: Q21 staging gave no report, so a control; if it passes, the same group again, and after a second such run the group is halved, or its one member, after two such runs between controls, ejected on that evidence
  Validating --> Halted: Q22 the control gave no report either, or failed
  Validating --> Idle: Q28 the workflow would not start, or its run never finished, so the run ends and nothing is ejected
  Deploying --> RollingBack: Q23 the deploy verified nothing, or production does not serve the commit, or cannot be read
  RollingBack --> Idle: Q24 production is back on the tag, the run ends and nothing is ejected
  RollingBack --> Idle: Q25 the rollback could not be carried out, so the intent stands, whatever else is written after it, and the next run recovers (Q1)
  Admitting --> Idle: Q26 the forge does not answer, so the run ends
  Idle --> Halted: Q27 INFRA_LIMIT runs one after another ended for the platform
```

`Halted` is the only state that stops everything. Every other failure costs the change that failed, or one group's time. Q21 to Q28 are what happens when no verdict was given: they cost time, and eject nothing except on the evidence of a control (section 13).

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
| I7 | A pull request is labelled landed exactly when its head is on `main`; it has at most one outcome; every landing is in the log. | C12 and M19; C3, C6, C8, C11. | every case; T02, T04, T19, T24, T34, T35 | `eject-group`, `no-retry`, `retry-twice`, `follow-renames`, `admit-stacked`, `stacked-by-head` |
| I8 | A halt is a recorded state. While halted nothing is admitted and nothing lands. It is cleared only by a logged act that gives a reason, and only when production serves `main`. | M1 on every run, again before M11 and before M17; Q20. | T06, T10, T11, T20, T21 | `ignore-halt` |

Rules about admission are not invariants of the estate, but they are tested the same way: order (T15, `order-by-number`), checks (T16, `ignore-checks`; a check made required later, T25, `exercise-3.31`; a late result for an older commit, T26, `exercise-3.32`: see [`sicp-framing.md`](sicp-framing.md)), the pipeline's own files (T17 and T24, `admit-workflow-changes`), the risk rule (T18, `ignore-risk`), what a pull request is stacked on (T24, T34 and T35, `admit-stacked` and `stacked-by-head`: section 11), the circuit breaker (T12, `breaker-off`; what counts toward it and what clears it, T42, `count-infra-in-breaker`), recovery after a crash (T13, `no-recovery`). The platform failing has its own cases, T36 to T55 and T76 to T80, and its own planted faults: section 13.

## 5. The update log

`refs/queue/log` is a chain of commits with empty trees; each commit message is one JSON record. Read it with `git fetch origin 'refs/queue/*:refs/queue/*' && git log refs/queue/log`, or `node queue/driver.mjs status`. The lab lane has a log of its own, `refs/queue/lab/log` (`node queue/driver.mjs --lane lab status`); its records carry `"lane": "lab"`, and the field `main` in them is the head of `lab`.

| kind | written when | fields beyond `seq`, `at` |
|---|---|---|
| `intent` | before a group is deployed to production (M11) | `prs`, `base`, `group_head`, `production`, `staging_run`, `staging_attempt`, `digest` |
| `landed` | in the landing push (M17) | `prs`, `old_main`, `main`, `group_head`, `production_old`, `production`, `staging_run`, `staging_attempt`, `deploy_run`, `deploy_attempt`, `digest`, `after_retry`, `recovered` |
| `rolled-back` | production was put back on the tag (M14) | `reason` (`production`: a production verdict; `infra`: the platform failed with the group there; `member-changed`, `halted`, `landing-refused`, `foreign-status`, `recovered`), `prs`, `group_head`, `to`, `deploy_run`, `deploy_attempt`, `split` |
| `infra` | the platform failed (section 13): a step was tried again, a run ended for it, or an author was told a check never reported | `class` (always `infra`), `where` (`checkpoint`, `admission`, `staging`, `production`, `rollback`, `announce`), `what` (the named failure), `detail`, `prs`, `run`; `again` when the step was tried again; `twice` when a group gave no report a second time; `ended` and `row` when the run ended for it (`row`: how many runs one after another have); `untold` and `landed` when a landing's pull requests could not be told |
| `split`, `retry` | a failed group was split; a single change got its one retry | `prs`, `stage`, `run` |
| `ejected` | a pull request left the queue | `reason` (`checks`, `risk`, `stacked`, `conflict`, `failed`, `production`, `ends-runner`, `needs-owner`, `head-moved`, `label-removed`, `closed`), `prs`, `stage`, `paths`, `against`; for `ends-runner`: `by` (`evidence`), `runs`, `controls`, `base`; when it could not be told: `untold` (the comment's key) and `comment` (the words it is owed) |
| `control` | the lane's branch alone was validated, after a group gave no report (section 13) | `base`, `run`, `outcome` (`passed`, `no-verdict`, `failed`; `not-run`: it was started and did not finish in time), `stage`, `what`, `after` (the group) |
| `told` | a later run told a pull request what an earlier one could not | `of` (the record that was owed), `prs` |
| `infra-end` | a run ended without the platform failing, after one or more that did | `after` (how many) |
| `halt` | with the halt ref, in one push | `reason`, `detail`, `main`, `production` |
| `clear` | the queue was given its first baseline, a halt was cleared, or a hand-landed `main` was adopted | `reason`, `actor`, `main`, `production`, `halted_for` |
| `reset` | the lab lane was made to hold `main`'s tree again (section 10); never in the main lane | `reason`, `actor`, `source`, `old_main`, `main`, `group_head`, `production_old`, `production`, `staging_run`, `staging_attempt`, `deploy_run`, `deploy_attempt`, `digest`, `halted_for` |
| `breaker-trip`, `breaker-clear` | the circuit breaker | `count`, `threshold`, `window`; `reason`, `actor` |

**Order of the landing, and a crash in it.** The landing is one push of three refs: `main`, the `production` tag and the log. GitHub applies it as one transaction (experiment 011 in the plan this lab serves: all three move, or none). Where a remote cannot do that, the driver pushes them in this order: `main`, then the tag, then the record. `main` goes first because it is the step that can be refused (a stale lease, the ruleset), and until it has succeeded the tag must keep naming the commit to roll back to. A crash after `main` and before the tag leaves `main` ahead of the tag while production already serves `main`'s tree, and the log ending in the `intent` record. The next run reads that record (Q1): `main` equals the intent's group head, so it moves the tag and writes the `landed` record, marked `recovered`. A crash before `main` moved leaves the same `intent` with `main` unchanged; the next run redeploys the tag and writes `rolled-back`. It redeploys even if the public URL still shows the tag, because the dead run's deploy may be in flight, and the rollback queues behind it. T13 plants both.

**Halt reasons.** `no-baseline` (the log has no record of where the queue left `main`: a new estate, or a deleted log), `main-moved` (something other than the queue moved `main`), `production-differs` (`main` and the tag hold different trees), `production-drift` (the public URL serves something else), `validation-mismatch` (staging validated another commit), `unattested` (GitHub's record of the staging run does not vouch for the commit: re-run, started by someone else, or not the only green one), `foreign-status` (the commit already carried a `queue` status that no run of the queue set), `rollback-failed` (the rollback ran and did not verify, or reported success while production serves something else), `landing-refused` (the remote refused the push; its words are in the record), `landing-unanswered` (the push was sent four times, never answered, and the remote does not hold it: nothing was refused), `race` (another driver landed first), `tree-check` (what is on `main` after landing is not what was validated), `infra` (INFRA_LIMIT runs one after another ended because the platform failed, or a control ran and gave no report: section 13), `evidence-streak` (EVIDENCE_LIMIT changes in a row were ejected on evidence with nothing landing between them, and another met it: taken for the platform, section 13), `control-failed` (the lane's branch alone does not pass staging).

## 6. What the mock cannot guarantee

- **The `queue` status is self-attested.** `main` accepts a commit that carries it, and any workflow in this repository that holds `statuses: write` could set it. The ruleset pins the status to GitHub Actions, which keeps people and other apps out; it does not keep another workflow in the same repository out. So: only `41-queue-drain.yml` holds `statuses: write` or `contents: write`, `queue/lint-workflows.mjs` fails the build if that changes, and changes under `.github/` are never admitted by the queue. A collaborator who can push a branch can still run their own copy of a workflow from that branch. GitHub's merge queue closes this; a mock cannot.
- **Which run vouches is read back, exactly; who started it cannot be.** A re-run keeps a run's id, and two runs can be green on one commit, so "a green staging run exists" is not evidence. `queue/attest.mjs` asks GitHub's record instead: one run of `50-env-staging.yml`, started by dispatch from a workflow, on a group ref that is still at this commit, at the attempt the driver read; exactly one `exec / gate` and one `exec / selftest` check from that run, from GitHub Actions, both green, and no second green one; the log ending with the intent to deploy this commit from that run and attempt; and the group carrying `main`'s `.github/` and `queue/`. The driver asks when staging finishes and halts as `unattested` (T27). `60-env-production.yml` asks again with `main`'s copy of the script before it deploys a group, refuses a re-run of itself, and stamps the run id and attempt into `version.json`, which its verify step reads back from the public URL. Before landing, the driver refuses a commit that already carries a `queue` status no drain run set, puts production back and halts as `foreign-status` (T28). A sync is refused unless the person who started it has the role that may clear the queue. The limit: every workflow in a repository is the same GitHub app. The record says "a workflow here did this", never "the queue did", and a status carries only a link to a run, which another workflow can copy. Telling the queue apart from the repository's other workflows needs an identity of its own (an app whose key only a job on `main` can reach), or GitHub's merge queue.
- **Trusted and untrusted runs.** A run started by hand on `main` or by the schedule executes `main`'s copy of the driver: trusted. `40-queue-admit.yml` runs on a pull request event, which executes the pull request's copy of that file: untrusted, and given only the permission to start a workflow.
- **The group's own gates.** Staging runs the group commit's gate, which includes the members' changes to the gate. The queue cannot close that; review does: the risk rule makes any pipeline path high risk ([`REVIEW.md`](../REVIEW.md)), and the queue runs that rule itself from `main`. What the queue does close: changes under `.github/` and `queue/` are never admitted, and which commit a staging run was on is taken from GitHub's record of the run, not from the run's own report.
- **The platform failing is not a change failing.** Until 2026-12-24 a staging run that ended before the gate gave a verdict was charged to the group, because a change that breaks the install looks the same, and the one retry was left to absorb the rest. It did not: a runner that loses its network fails twice as easily as once, and clean changes were ejected for it. Now only a verdict is charged to a change, and everything else ends the attempt or the run and ejects nothing (section 13). A change that really does end its own runner is found by comparing it with a control, and ejected on that evidence and not on a guess.
- **The schedule is a floor, not a clock.** `41-queue-drain.yml` asks for a run every fifteen minutes. Over its first two days (2026-12-18 to 12-20, eleven scheduled runs) GitHub started one every 172 to 380 minutes, median 268. So a change whose kick never fires is still admitted with no event, as T16 shows, but hours later, not minutes. Nothing in the driver depends on the interval. What depends on it is how long a halt, or a pull request whose kick was lost, goes unnoticed: a person who needs the queue now starts it by hand on `main`.
- **A deploy that was asked for and not confirmed is still pending, not absent.** On 2026-12-20 the driver dispatched the production deploy and GitHub accepted it, then left the run queued with no jobs for 30 minutes; its status page read operational, and the run could not be cancelled. The driver looks for its run for three minutes, found none, and stopped, blaming no change; the log ended with the intent. The next run of the driver, started by hand, recovered as section 5 describes: it redeployed the commit the `production` tag names, removed the group, admitted the change again and landed it. The late run started during that second attempt and refused itself, because its commit was no longer the head of a group. Had it started first, production would have served a group that no driver was watching. Nothing here notices an intent that has had no outcome for longer than a deploy takes: a person does, or the next scheduled run, hours later.
- **A workflow that has just been renamed cannot be started at once.** When the workflows were renamed by stage and landed by hand (2026-12-21), the sync of `60-env-production.yml` asked for in the same second was refused: "not found on the default branch". The same call was accepted less than a minute later. After a hand landing that adds or renames a workflow, try the sync again before treating it as broken.
- **One long job.** A group that keeps splitting is worked through inside one run of the driver, which GitHub ends after six hours. The next run recovers from the log.
- **An approval is of a commit, in the stand-in as on GitHub.** The stand-in for GitHub used in the local cases kept a pull request's approvals when its author pushed; the risk rule counts approvals of the present head only ([`REVIEW.md`](../REVIEW.md)). A push now leaves the new head approved by nobody there too (T18). No case had depended on the old behaviour: the cases that push are all in the lowest tier, which needs nobody.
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

## 10. Lanes: a second queue that moves nothing of the first

A scenario on GitHub used to land its throwaway changes on `main`, deploy them to the public site, and revert them afterwards. A lane is how the same queue is exercised without that. A lane is one queue: the branch it lands on, the tag that names what its production serves, its log, its halt and the prefix of its group refs. There are two, and everything that differs between them is in [`queue/lanes.mjs`](../queue/lanes.mjs).

| | `main` lane | `lab` lane |
|---|---|---|
| a pull request is in it when its base is | `main` | `lab` |
| lands on | `refs/heads/main` | `refs/heads/lab` |
| production tag | `refs/tags/production` | `refs/tags/lab/production` |
| log, halt | `refs/queue/log`, `refs/queue/halt` | `refs/queue/lab/log`, `refs/queue/lab/halt` |
| group refs | `refs/heads/queue/group-*` | `refs/heads/queue/lab/group-*` |
| status its branch requires | `queue` | `queue-lab` |
| staging | `50-env-staging.yml`, on the group ref | the same workflow and the same one staging environment |
| production | `60-env-production.yml`: the public site | `61-env-lab.yml`: a mock, which deploys nowhere |
| changes it refuses (`queue:needs-owner`) | `.github/`, `queue/` | `.github/` |
| may be driven by the drain on | `main` | `main`, or `lab` |
| reset | never | to `main`'s tree, by a logged act |
| role that may clear or reset | `QUEUE_CLEAR_PERMISSION`, default `admin` | `QUEUE_LAB_CLEAR_PERMISSION`, default `write` |

The main lane is the queue of sections 1 to 9, unchanged: the same refs, the same records, the same messages. The labels are shared, because a pull request has one base and so is in one lane. Records in the lab lane's log carry `"lane": "lab"`.

### What keeps the lanes apart

| | rule | where it is made true | tested by | a planted fault that must be caught |
|---|---|---|---|---|
| L1 | A run of one lane writes only that lane's refs. | No lane can name a ref another owns (`overlaps()`), and `Git.push` refuses any update outside its lane before anything is sent. | T29, T31, `test/queue-lanes.test.mjs`; after every case, in either lane, the other lane's branch, tag, log, halt, group refs and production are compared with what they were | `land-on-other-lane`, `group-in-other-namespace` |
| L2 | A pull request belongs to the queue of its base branch and to no other. | Admission takes only pull requests whose base is the lane's branch. | T30: two pull requests, two bases, each lane's run lands its own and leaves the other untouched | `admit-other-base` |
| L3 | A lane deploys only to its own production. | The driver names its lane in every deploy. `60-env-production.yml` reads the main lane's group refs, log and tag, so a commit of the lab lane is refused in every mode. Only that workflow may hold `pages: write` or name the `github-pages` environment (`queue/lint-workflows.mjs`). | T29; the lint's fixtures `pages-writer.yml`, `pages-environment.yml` | `deploy-to-other-production` |
| L4 | A staging run vouches only in the lane whose group ref it ran on. | `queue/attest.mjs` takes the lane: a run on `queue/lab/group-*` is not on a group ref of the main lane, and the reverse. | `test/queue-lanes.test.mjs` | none in the driver: a fault that put a group ref in the other lane's namespace is stopped by L1 before staging is asked |
| L5 | Landing in one lane does not make a commit acceptable to the other's branch. | Each branch requires its own status. A commit landed on `lab` carries `queue-lab`, not `queue`, so `main` does not take it. | T20 and T28, run in the lab lane | `trust-any-status` |

Every case of `queue/test.mjs` runs in either lane (`QUEUE_LANE=lab`, or `gmake queue-test lane=lab`), and the build runs both. The faults about lanes are planted in each lane's driver.

### Which copy of the queue runs: the rules, or the pipeline

- **The rules.** A scheduled run drains the main lane, then asks for a run of the lab lane (`41-queue-drain.yml --ref main -f lane=lab`); the label's kick asks for the lane of the pull request's base. All of these execute `main`'s copy of the driver and of the workflows it starts. So a scenario in the lab lane tests the queue that `main` has: its rules, on GitHub, against real runs.
- **The pipeline.** To test a changed driver, land the change on `lab` through the lab lane, then start the drain there: `gh workflow run 41-queue-drain.yml --ref lab -f lane=lab`. That run executes `lab`'s copy of the driver, and starts `lab`'s copy of `61-env-lab.yml`. It is accepted for the lab lane only: the workflow's condition and the driver both refuse `--ref lab` for the main lane.
- **Workflow files** cannot go through any queue here: the workflow token may not push a change to `.github/workflows/`, whatever the branch. They reach `lab` when a person with the bypass pushes them there, or when the lane is reset after they have landed on `main`.

So the lab lane comes before the hand landing of a change under `queue/`, and does not replace it. The main lane still never admits `.github/` or `queue/`; the owner still lands those on `main` by hand and adopts them with a `clear`. What changes is that a change to the driver can have been run on GitHub, against real staging runs, before that.

### The mock production

`61-env-lab.yml` keeps what the queue depends on in `60-env-production.yml` and drops the deploy: the three modes, each refusing any commit but its own; the validated build taken by run id and checked by digest; the attestation, for the lab lane; the stamp; and a verify step that reads commit, run and attempt back from what is served, then runs the commit's smoke test and the e2e tests. "Served" is the stamped build on loopback inside the runner. Afterwards, what the lab lane's production serves is by definition the commit of the last run of that workflow whose deploy job succeeded, and the driver reads it from GitHub's record of those runs: a run that verified, its commit; a run that deployed and did not verify, a build nobody vouches for (the queue rolls back, or halts); a run refused before deploying, no change; a run still going, in doubt, so nothing is admitted.

On the local stand-in the mock production can also hold two builds and split traffic between them, which is what a rollout judged on telemetry needs: [`rollout-model.md`](rollout-model.md). The workflow has one slot.

### The life of `lab`

- **Created** by the lane's first reset, at `main`'s head. Until then a drain of the lab lane finds no branch and does nothing (`absent`): not an error, not a halt.
- **Reset** (`gh workflow run 41-queue-drain.yml --ref main -f lane=lab -f action=reset -f reason=...`) makes `lab` hold `main`'s tree again. Nothing is rewritten and nothing is deleted, so `lab` keeps the rule against force pushes. If `lab` is behind `main` it moves forward to it. If it has changes of its own, one commit is made on top of it, with `main`'s tree and both branches as parents. Either way that commit goes the way a group goes: a group ref, staging, the mock production, then one push of `lab`, the `lab/production` tag and a `reset` record. A reset that fails on staging or in the mock moves nothing. A reset can be started in any state: it ends with the branch, the tag and the production agreeing, so it also lifts a halt, and the record says which. T32.
- **When `main` gains a change to a workflow file**, a reset has to bring that change to `lab`, and the workflow token may not push a change to a workflow file. The reset is then expected to be refused at its first push, with GitHub's words and nothing moved (expected from GitHub's rule; not yet seen here). Someone who may bypass the ruleset deletes `lab`, and the next reset creates it again at `main`'s head, which needs no such push. GitHub closes the pull requests that were open on `lab` when it is deleted. This is the one case that needs a deletion, and it is the bypass that allows it: the ruleset keeps the rule.
- **Between scenarios** `queue/scenario.mjs` resets the lane before it opens its pull requests and again when it has finished, instead of reverting through the queue.
- **Open pull requests** on `lab` are left alone by a reset: still open, still labelled, same head. Their base has moved to `main`'s tree. One that was cut from a `lab` that had other changes may no longer merge; the queue then says so in the ordinary way (`queue:conflict`), and its author merges `lab` in or cuts it again.
- **Its history** is not `main`'s: it keeps every scenario and every reset. Nothing reads it but the lab lane.

### Setting it up (the owner), and what the mock cannot guarantee here

`sh queue/owner-setup.sh lab-ruleset` creates the ruleset in [`queue/ruleset-lab.json`](../queue/ruleset-lab.json) on `refs/heads/lab`: no deletion, no force push, and the status `queue-lab` from GitHub Actions, with whoever may bypass `main`'s ruleset copied from it. It lets the branch be created without the status, because the first reset creates it. The group refs are not in a ruleset in either lane: the driver creates and deletes them. Then the first reset creates `lab`.

- **One public site.** A repository has one Pages site, and it is the main lane's production. That is why the lab lane's production is a mock: what it shows is that the validated build, stamped, serves the right commit and passes the smoke and e2e tests; it does not show a deploy, an edge, or a rollback of one.
- **One identity.** Every workflow in a repository is the same GitHub app. The lab lane is separate by refs, by status name and by code that refuses, not by identity. A drain started on `lab` executes `lab`'s copy of the driver with the same token as `main`'s; a changed copy that dropped the refusals could set `queue` on a commit and push `main`. The main lane would find `main` moved and halt, which is detection, not prevention. Only an identity of the queue's own, or GitHub's merge queue, closes this (section 6). Until then a change to `queue/` is reviewed before it lands on `lab` too: it is high risk in either lane.
- **One staging environment**, shared. The two lanes' validations take turns; a long scenario in the lab lane can make a group of the main lane wait for staging, never for the queue.
- **The mock's state is a record of runs**, not something served. Anyone who can start `61-env-lab.yml` can change what the lab lane believes its production serves; the lane then halts for drift, and a reset repairs it.
- **Not run yet on GitHub.** The lab lane is tested against the stand-in. The workflows changed for it run only from `main`, so their first run is after they land.

## 11. Stacked: what a pull request carries

A pull request is **stacked** on another when landing it would land commits of the other, which has not landed. Those commits would reach `main` without the other pull request's checks, approvals or record. The queue refuses it (C3, reason `stacked`) and names the other.

Until 2026-12-22 the driver asked one thing: is another open pull request's *present head* inside this branch. A parent that had been pushed to after its child was cut no longer counted as a parent. The child, labelled alone, was admitted and landed the parent's earlier commits; the parent stayed open with no label, no comment and no record. T34 is that sequence. The rule now compares commits, not where a head happens to be.

A pull request's **own commits** are the ones its head has and the lane's branch does not. In a lane that follows another branch (`lab` follows `main`), commits on the followed branch are not anybody's own either: a commit that is on `main` and not yet on `lab` is in every branch cut from `main` since. For the pull request being admitted, P, and every other open pull request, O (whatever O's base, labelled or not), the first row that applies decides:

| | if | then | why |
|---|---|---|---|
| S1 | O's head is one of P's commits | P is stacked on O | O, whole, is inside P. This is the rule as it was. |
| S2 | P's head is one of O's commits | not stacked on O | P is underneath, and its turn is first. |
| S3 | O's base is P's branch | not stacked on O | O says itself that it sits on P. |
| S4 | P holds a head that O had and force-pushed away | P is stacked on O | After a rebase or an amend the parent shares no commit with its child. The forge still records the head that was replaced. |
| | O holds a head that P force-pushed away | not stacked on O | The same, seen from underneath. |
| S5 | P and O share a commit | P is stacked on O if O was opened first | Neither holds the other and nothing says whose the shared commits are. They are taken to be those of the lower number. |
| | they share nothing | unrelated | |

What follows, each a step of T34 or T35:

- **The parent was pushed to after the child was cut.** They share the parent's earlier commits and neither holds the other: S5. The child is refused; the parent is not, and lands first under its own number.
- **The parent was rebased or amended.** S4.
- **The parent has landed.** Its commits are on the lane's branch, so they are no longer among the child's own. Not stacked.
- **The parent was closed without merging.** A closed pull request is not asked about. What the child still carries is then no open pull request's, and all of it is in the child's own diff against the lane's branch: its checks ran on it, its approvals are of it, the risk rule rates it, and the record names it. The child lands, with those commits, under its own number.
- **The child's base is not the lane's branch.** It is not this lane's and is passed over without a word, as before (T30), for as long as its base is another branch; its `queue` label does nothing until then. Through S3 it does not hold up the pull request it is based on, even when it was opened first. When its base has landed and it is pointed at the lane's branch, it is a pull request like any other.
- **Another open pull request's commits cannot be read** (its branch is gone, the fetch failed). Whether P carries them cannot be said, and not knowing is not a no: P is passed over for that run, unblamed, and the run's output says why.

What this does not do:

- **S5 is a convention, not a fact.** A forge does not record that a commit was once a branch's head unless it was force-pushed away, so when two pull requests share commits and neither contains the other, nothing says which one is the parent. The one opened first usually is. When it is not (a pull request split out of an older one and then pushed to, both based on the lane's branch), the older one is admitted and the newer one refused, which is the wrong way round. Naming the base (S3) is what avoids it.
- **A copy is not the commit.** A cherry-picked or squashed copy of another pull request's work has other commit ids. It is not seen as shared; it merges or conflicts like any other change.
- **It is asked at admission.** A member's own head, label, checks and approvals are read again before the deploy and before the landing (M10, M15). What it is stacked on is not.
- **A stack still lands one pull request a pass.** Labelling a whole stack admits the bottom and ejects every one above it as `stacked`, each pass. Holding them instead is not built.
- **On GitHub** the open pull requests are read with one GraphQL query a page, because the REST list does not carry force pushes; the last 100 force pushes of a pull request are read. The query was run by hand against this repository with a person's token (read only). It has not run with the workflow token, and no pull request here has been force-pushed, so S4 has been seen only against the stand-in.

## 12. Open questions

Written down, not decided.

- **A small diff that is consequential.** The risk rule rates paths and size ([`REVIEW.md`](../REVIEW.md), "Limits": "The tier knows paths and size, not meaning"). The last change of a feature often only turns it on: a flag and a line or two. It is rated by that diff, so it can be the lowest-rated change of the feature and the one with the widest effect. Should some kinds of change be rated high whatever their size? A proposal, as code, is in pull request #47 (a proposal: veto classes that ignore the size of the diff).
- **Which diff is rated for a stacked change.** The rule rates the diff against the pull request's base. For a pull request stacked on another, that base is the parent's branch, so the rating is of the last step alone. Once the parent has landed and the base is the lane's branch the diff is the same step; but while the stack is open, each rating is of a slice, and nothing rates the whole. Should the rating be of the diff against the lane's branch instead? The queue itself only takes pull requests whose base is the lane's branch, and runs the rule again when it admits one.

## 13. When the platform fails

Sections 1 to 12 are about what a change can do to the queue. This one is about everything else the driver depends on: the forge's API, the runners, the workflows it starts and waits for, and its one way of asking what production serves. Each of them is treated as unreliable.

### Three values, and only one of them blames

Every answer the driver judges is one of three ([`queue/failure.mjs`](../queue/failure.mjs)):

| value | what it is | what it may cost |
|---|---|---|
| `pass` | it is as it should be | nothing |
| `fail` | the thing asked about said no, or is wrong, and that was read: a verdict | the change: split out, retried once on staging, ejected (sections 1 and 2) |
| `unknown` | nobody could say: the question was not answered, or the answer has no shape the driver knows | time. **Nothing is ejected.** The attempt is abandoned, production is put back if it was touched, every change keeps its label and its place, and the log gets an `infra` record |

`unknown` is the platform's (`infra`), whatever produced it: not knowing is not a verdict. A shape nobody has seen before is `unknown`.

That is a rule of the driver's types, held in three places, and it is worth saying how far each reaches. `verdictOf` reads nothing but an explicit fail as `fail` (a word every object answers to, such as `constructor`, is `unknown`). `Driver.eject` refuses a blaming reason that does not come with a `fail` answer: it stops the run rather than cost a change anything. That guard does real work at the three places where the answer is handed through from what a forge said (a staging or production verdict, and the planted fault that ejects a whole group). At the other seven the `fail` is built at the call, from a fact read from git or from an answer checked on the line before, so the guard is satisfied by construction and cannot catch a mistake made there: the planted fault `blame-unknown` passes straight through it, and it is T46 that catches it. And `test/queue-blame.test.mjs` lists every place in `queue/driver.mjs` that ejects, with the answer it hands over; a new place that is not on the list fails the build until someone has said what answer it stands on.

| what is asked | `pass` | `fail` | `unknown` |
|---|---|---|---|
| the checks on a head | all green, the required ones present | one concluded in `failure` | one is running, never reported, or was cancelled, timed out, went stale, or concluded in a word this file does not know |
| the risk rule | it exited 0 and printed `risk: PASS` | it exited 1 **and** printed `risk: FAIL`: too few approvals of this commit | anything else: it could not ask the forge (exit 2), it died (exit 3, or Node's own exit 1 with no such line), it printed nothing that can be read |
| a staging run | the gate's report says PASS and the run succeeded | the report says FAIL at a named stage; or the gate passed and the selftest step itself failed | no report; a report that names no stage; a run that timed out; anything else |
| a production run | it succeeded, and production then serves the commit | the commit's own smoke or e2e step failed; or the step that asks what production serves was answered by **this run's own build, saying it is another commit** | that step was answered by an earlier deploy, or by nobody; the run failed anywhere else; the run is green and production does not serve the commit |
| what a branch carries, and whether it merges | | read from git: a conflict, another open pull request's commits, the pipeline's own files | another pull request's commits cannot be read |

A pull request can also leave the queue with nobody blamed: its author closed it, pushed to it or took the label off (`WITHDRAWN` in `queue/driver.mjs`). And one thing is neither value nor answer: the driver's own process dying. It records nothing; what it leaves is the intent record, and the next run's recovery (section 5, T13).

**The step that asks what production serves** is the one place where a step's conclusion cannot say which value it is: it fails when the build is wrong, when the deploy never took, and when nobody answered. So the step writes down what it asked for and what it was answered (`served.json`, uploaded as the artifact `served`, in both production workflows), and `classifyDeploy` reads that report, the way a staging run is read from the gate's own report. Until 2026-12-24 its failing was a production verdict whatever the cause: a lone change was ejected, with no retry, for an edge that was slow.

The job and step names the driver reads are in [`queue/names.mjs`](../queue/names.mjs), and `queue/lint-workflows.mjs` fails the build when a workflow no longer has them.

### The door and the promotion

The driver asks production one question, "which commit do you serve", in two places, and no answer means two different things. Part of the lab lane's design depends on which is which, so they have names:

- **At the door** (the read every run begins with, and repeats before it touches production): no answer, **nothing is admitted**. The door also asks whether a production run is queued or going that this run did not start; one that is, shuts it the same way (`production-busy`). The run ends. This is the stricter of the two, and deliberately: everything the driver does next takes the commit production serves as its starting point (what it compares `main` and the tag with, what a rollback goes back to). A queue that cannot see production does not start changing it.
- **After a deploy** (the read that confirms the group is there): no answer, **nothing is promoted**. The group is rolled back and nobody is ejected. The queue is not stopped for the next run by this alone.

A rollout that judges a candidate on telemetry is the second kind of question: missing data never promotes, and it does not close the door. That model, for the lab lane's mock production on the local stand-in, is [`rollout-model.md`](rollout-model.md). Only the question "is the estate what the queue left" closes the door.

### The named failures, and where each ends

Each row is planted in GitHub's terms, below both ways in to the stand-in estate (`plant()` in `queue/forge-fake.mjs`), and is a case in `queue/test.mjs` that runs both ways. "Queued" means open, labelled `queue`, no comment, no outcome label: exactly as before the run.

| planted fault | value | what the driver does | final state | case |
|---|---|---|---|---|
| the API answers 502 to a read or a label | unknown, `forge-unavailable` | asks again, `ASK_RETRIES` times | the run goes on; nothing in the log | T36 |
| the API answers 502 to a comment that was posted | unknown | asks whether a comment with that key is there before posting again | one comment, not two | T36 |
| the API fails after the landing push | unknown, at `announce` | undoes nothing; writes down who is owed a word | landed; the next run tells them, once (`told`) | T36, T47 |
| the API fails while a change is being ejected | unknown | writes the ejection down with the words it is owed (`untold`), ends the run | out of the queue or still in it, and **owed**: the next run finishes it, once | T47 |
| the API stays down | unknown | ends the run | **run ended (`infra`), exit 4; everything queued** | T36 |
| a call fails in words that carry no HTTP status, or with a rate limit (a 403) | unknown, `forge-unavailable` | as any call that was not answered: only an explicit 4xx that is no rate limit is an answer | asked again; owed and repaid; or run ended | T54 |
| a workflow's start is not answered | unknown, `run-not-started` | looks for the run; does not start a second | run ended; queued | T54 |
| a staging run ends with no report (runner lost), once | unknown, `runner-lost` | a control, then the same group again | landed on the second run | T37 |
| every staging run ends with no report, the base alone too | unknown | the group, then a control | **halted (`infra`)**; everything queued | T37 |
| two short incidents in one drain | unknown | each loss is judged against its own line's controls | everything landed; nobody ejected | T52 |
| every run with a change on it is lost, and the base alone never is | unknown, though each change meets the evidence | ejects on evidence `EVIDENCE_LIMIT` times, then stops believing it | **halted (`evidence-streak`)**; those ejected are told they may be clean; the rest queued | T76 |
| a staging report that is not JSON (an empty file) | unknown, `runner-lost` | as a run with no report: a control, then the group again | landed; the driver does not die on it | T77 |
| the control cannot be started | unknown, `dispatch-refused` | asked again, `INFRA_RETRIES` times; a control that cannot be run at all teaches nothing | the group again and landed; or run ended, nothing halted | T80 |
| the git remote cannot be reached at the landing push, for a fetch or a push | unknown, `remote-unreachable` | does not roll back what it cannot read; ends the run; can record nothing | **production in doubt**; the intent, written before the deploy, stands; the next run finishes it | T79 |
| a change ends its own runner | **fail, by evidence** | three times, a control after each (below) | that change ejected (`ends-runner`); the others landed; the queue goes on | T43 |
| two changes end the runner only together | fail, by evidence | the group is halved against a control | the first landed; the second ejected on top of it | T44 |
| a staging run never finishes (status never posted) | unknown, `run-timeout` | ends the run; no second run beside one that may be going | run ended, everything queued | T38 |
| a required check never reports on a queued head | unknown, `status-missing` | passes it over each run; past `PENDING_MINUTES` tells its author once for that head | **waiting, told once**; place kept | T38 |
| a check is cancelled, times out or goes stale | unknown | as a check that has not reported | passed over; place kept | T46 |
| a check starts running again on a head already in a group | unknown | leaves that head out of the group | the rest go on; it keeps its label and its place | T46 |
| the risk rule cannot be run for a head already in a group | unknown, `rule-unavailable` | abandons the attempt; rolls back if the group was deployed | run ended; queued | T46 |
| the deploy is green up to the step that asks, which finds an earlier deploy (half applied) | unknown, `deploy-unconfirmed` | rolls back; ends the run | **production on the tag, verified**; queued | T39, T45 |
| that step is never answered | unknown, `observation-unavailable` | the same | the same | T45 |
| that step is answered by this run's build, saying it is another commit | fail | rolls back; ejects, with no retry | production on the tag; ejected (`production`) | T03, T45 |
| the whole deploy run is green and production was never given the commit | unknown, `deploy-unconfirmed` | does not take the run's word: asks production itself; rolls back | production on the tag, verified; queued | T39 |
| the deploy run ended before verifying, commit already on production (half applied, the other way) | unknown, `deploy-incomplete` | rolls back; ends the run | production on the tag, verified; queued | T39 |
| the same, and the rollback cannot be started | unknown, at `rollback` | records nothing as rolled back; ends the run | **production in doubt, and the log says so**: an intent with no landing, rollback, clear or reset after it, whatever else was written since. The next run recovers (Q1), then lands the change. If it cannot, run after run, the queue halts at `INFRA_LIMIT`; the halt settles nothing, says production is in doubt and that no run will now put it back, and prints the two commands that get the lane out (T78) | T39, T78 |
| a member's branch moves during the deploy, and the rollback cannot be started | unknown, at `rollback` | the member is taken out, unblamed; the intent still stands | production in doubt, recorded; the next run puts it back | T53 |
| a production run that was started and never seen appears late, queued, with production untouched | unknown, `production-busy` | the door stays shut | nothing admitted until it has ended; then drift is a halt | T55 |
| a late rollback appears after the tag has moved | | the rollback asks the tag (again right before its deploy step) | refused; production still serves `main` | T55 |
| the landing push is not answered and did not land | unknown | sent again, three more times, each ref with its lease | landed; or rollback and **halted (`landing-unanswered`)** | T54 |
| a workflow cannot be started (staging) | unknown, `dispatch-refused` | asks again after half a minute, `INFRA_RETRIES` times a run | landed on the second try; or run ended, everything queued | T40 |
| a workflow cannot be started (the deploy) | unknown, `dispatch-refused` | rolls back all the same, which confirms production is on the tag | production on the tag, verified; queued | T40 |
| production cannot be read, at the door | unknown, `observation-unavailable` | ends the run | **nothing admitted**, nothing deployed; queued | T41 |
| production cannot be read, after a deploy | unknown | **nothing promoted**; rolls back | production on the tag by the rollback run's own verification; queued | T41 |
| the landing push reaches the remote and its answer is lost | | looks at what the remote holds | landed, once; not rolled back, not halted | T48 |

Five named states, then, beyond "the run went on" (and one that has no name because nothing can write it: the remote cannot be reached, the run ends exit 4, and the log is as it was): **run ended** (exit 4, an `infra` record with `ended`), **halted** (`infra`, `control-failed`), **production on the tag, verified**, **production in doubt, recorded**, and **owed** (a pull request that left or landed and has not been told, in the log until a `told` record closes it). Production in doubt is the only one in which production is not known to be right, and it is the state the intent record has always described.

**The property.** Whatever is planted, in whatever order: `main` moves only to a commit a `landed` record names and a production deploy of that commit succeeded for; after every run `main` and the tag hold one tree; and production serves `main`, or the queue is halted, or the log says production is in doubt. T49 plants random sequences from every failure above (a seed, fourteen runs, both ways in) and checks exactly that after each run.

### A change that ends its runner

A staging run that ends with no report says nothing about any change, so nothing may be charged to one on that alone. Until 2026-12-24 the driver did charge it, after one retry, and clean changes were ejected for a runner that lost its network. The first version of this section went the other way and never ejected for it, which left a change that really does end its runner (or two that do so only together) to halt the queue for everybody, again after each clear. Neither is right. What can be done without a verdict is to ask the platform a question that has no change in it, and compare.

A **control** is the lane's branch as it is, with no change on it, through the same staging workflow.

After **every** staging run that gives no report, a control is run.

- The control gives no report either: it is the platform. **Halt (`infra`)**; nobody is ejected.
- The control fails its gate: the branch itself is broken. **Halt (`control-failed`)**; nobody is ejected.
- The control passes: the platform works, and this group did not get through it. Then:

1. **A group that has lost one run**: the same group again.
2. **A group that has lost two**: split in two, as a red group is split, and each half judged the same way. Splitting blames nobody, so two losses with a control that passed between them is enough. The second half is built on whatever the first landed, so of two changes that end the runner only together, the first lands and the second is judged on top of it.
3. **One change**: ejected only when it has lost a run **twice, alone, each time between two controls that passed**: control, loss, control, loss, control. A loss with no control of its own before it (a change's first loss, or its first after the base moved) starts the line and does not count.

**Whose controls count.** A change's own line: the controls run on this base since its group first lost a run. They are handed down from a group to its halves for as long as the base stands, and not kept anywhere else. A control that passed for another group earlier in the same drain, or on a base that has since moved, says nothing about this change. And the losses that count are of exactly these members: a group that has shrunk since (a member withdrawn, or left out for a check that is running again) has not lost a run as it now is. The first version of this rule asked only whether any control had passed in the run, and retried five seconds after a loss: a clean change, alone after another group's control, was ejected by one short incident (T52).

**Why a control between, and not a pause.** Two losses count as two incidents because the platform was shown to work in between. A pause of any length shows nothing: it only waits.

The ejection's reason is `ends-runner`. Its record carries `by: evidence`, the two runs and the three controls around them, and the comment says in its first sentences that no gate gave a verdict. It is evidence, so it does **not** count toward the circuit breaker: if the evidence is ever wrong, it was the platform.

**The bound on evidence.** The evidence shows that the base alone gets through staging and this change does not. A fault in the platform that loses every run with a change on it, and spares the bare base, shows exactly that for every change in the queue. So the evidence is believed `EVIDENCE_LIMIT` (2) times running. When that many changes have been ejected on it one after another, with nothing landing in between, and another change meets it, that change is **not** ejected: the queue halts (`evidence-streak`), says it takes this for the platform, and tells each change ejected in the streak, in a comment, that it may be clean and that it is to be given `queue` again when the halt is cleared, with nothing changed on its branch. A landing ends the streak (the platform took a change through), and so does a clear or a reset; nothing else does. What it costs, for a fault that hits every change: up to `EVIDENCE_LIMIT` clean changes taken out and told so afterwards, and the runs spent on them (below), before a person is asked. A fault that spares some changes costs more, and tells fewer (the defects that stand, below). Two changes that really do end their runners, one after the other with nothing landing between them, are ejected as they should be, and a third halts the queue for a person who will find nothing wrong with the platform: that is the price of the bound, and it is the cheaper mistake (T76).

What it costs, in staging runs (each a run that ends early, or a control of the base, which is a full gate):

| what was queued | runs | of which controls |
|---|---|---|
| a clean group that loses one runner | 3 | 1 |
| an outage | 2, then halted | 1 |
| one change that ends its runner, alone (`GROUP_MAX` 1, or the breaker tripped) | 6 | 3 |
| the same, one of four | 14 (6 that end early, 6 controls, 2 for the clean halves) | 6 |
| a fault that loses every run with a change on it, five clean changes queued | 24 (12 that end early, 12 controls), then halted; two ejected and told they may be clean | 12 |
| two of three that end the runner only together | 16 | 7 |

The bound: every run that gives no report costs one control. A group is halved at most ⌈log2 `GROUP_MAX`⌉ times and loses two runs at each level; the one change at the bottom loses three at most (two, when its group's controls are still good for its base). So one such change costs at most 4·⌈log2 `GROUP_MAX`⌉ + 6 runs that end early or are controls: 6 for `GROUP_MAX` 1, 10 for 2, 14 for 4; plus one run for each clean half. A change that ends its runner by hanging costs the gate job's own timeout each time (20 minutes), so the worst case for a group of four is about two and a half hours, inside one drain.

What the evidence is not: proof. Three short outages that each fall exactly on the change's own run and spare the control on either side would eject a clean change. The author is told which runs to look at.

### Every wait has an end

| the driver waits for | bound | at the end |
|---|---|---|
| an answer from the forge, for a call that is safe to repeat | `ASK_RETRIES` (2) more tries, 2 and 4 seconds apart; a read through `gh` has five tries of its own first | `forge-unavailable`: the run ends |
| one `gh` call, one fetch of `version.json`, one git command that talks to the remote | 120 seconds (300 for an artifact), 15 seconds, 10 minutes; then it is killed | as a server that did not answer |
| a workflow to start | asked once. A refusal is an answer: the driver asks again after 30 seconds, `INFRA_RETRIES` (1) times a run. A start that was not answered may have been accepted, so it is never repeated: the run is looked for | `dispatch-refused` |
| a started run to appear | three minutes by the clock (each look is a read with five tries of its own, and the wait ends on the clock, not on a count of looks) | `run-not-started`; it may still appear. `appear()` in the stand-in lets one do so (T55) |
| a staging or production run to finish | 40 minutes, then the run is cancelled. A poll that fails is not the end of the wait | `run-timeout` |
| production to serve a commit | six reads, 10 seconds apart | no answer: `observation-unavailable` |
| the `queue` status to be visible to the landing push | four pushes, 5 seconds apart | landing refused: rollback, halt (section 2, Q19) |
| git to reach the remote, for a fetch | four tries, 5 to 15 seconds apart | the driver dies, and the next run recovers |
| a push to be answered | the refs are read before anything is decided. They hold what was pushed: it arrived, and the answer was lost. They do not, and the words say the remote could not be reached: sent again, four times in all, each ref with its lease. Cut off part way and not there: not sent again by git | for the landing push the driver itself sends it again, three more times; then rollback and a halt, `landing-unanswered`, which says nothing was refused (T54) |
| staging to give a verdict at all | a control after every run with no report; a group twice, a change three times (above) | halt, or an ejection on evidence |
| the platform to recover | `INFRA_LIMIT` (3) runs one after another. Nothing asks for the next run after one that ended for the platform: it is the schedule's, or a person's, and the run's last line and the status summary say so. Asking for one at once would spend the limit in minutes during an incident | halt `infra` |
| a required check to report on a queued head, or the risk rule to be runnable for it | no bound on the wait; `PENDING_MINUTES` (120) until its author is told, once for that head | it keeps its place. A head left out of a group for a check that is running again waits for the next run, not the next group |
| the whole drain | `DRAIN_BUDGET_MINUTES` (300), inside the job's 350 | another run is asked for |

A timeout is the run's failure, never the change's. That is the opposite of what GitHub's merge queue does with its own timeout (section 14).

### What makes a second try safe

A step is tried again only where the second try cannot act twice. The log is the basis: what is owed or intended is written down, and a retry looks for that first.

| step | tried again by | why it cannot act twice |
|---|---|---|
| a read | the same run | nothing is written |
| a label, a status | the same run | saying it twice leaves the same state |
| a comment | the same run | it carries a key (the reason, the head, and the number of the record it is the word for); the forge is asked for that key before it is posted again |
| a staging run that gave no report | the same run, once | the group is built again, and every build is a commit of its own (`Queue-Build` in its message: the length of the log and which build of the run it is), with a run of its own. The lost run can then vouch for nothing: its commit is no group ref any more. Before 2026-12-24 a group built twice inside one second was one commit, and two green runs on it are a halt (`unattested`); the real adapter running in the cases on a fast machine is what showed it |
| a staging run that may still be going | the next run | it builds the group again from what is then queued |
| a group's deploy | never in the same run | the next run starts again from admission |
| a rollback that could not be carried out | the next run's recovery | it reads the intent record; rollback mode deploys the commit the production tag names and no other |
| the landing push | git, if the remote could not be reached and does not hold it (four tries); then the driver, three more times; and recovery, if the run ends first | each ref is pushed with a lease on its old value, so it moves once; the refs are read before it is sent again; a push whose answer was lost is recognised by the log record it left |
| telling a pull request it landed, or why it is out | the next run (`settle`) | the `infra` or `ejected` record says it is owed (`untold`); a `told` record closes it; the comment's key keeps it single |

An ejection that fails part way is written down with the words it is owed, and the next run finishes it if the head is still the one that was judged. If its author put `queue` back on that same head in between, the next run takes it off again with the old words. And a driver that dies (rather than is refused) between the label and the record still leaves a pull request without `queue` and without a record: that gap is older than this section.

### The circuit breaker, stated

| | |
|---|---|
| it is not | a halt. No verdict on a change stops the queue: a verdict costs the change, and the queue goes on. (One thing a change's author can do does halt it, through the bound on evidence: see the defects that stand, below.) What halts the queue is the estate not being what the queue left (section 2) and the platform (above) |
| it counts | within the last `BREAKER_WINDOW` landings, and since it was last cleared: **one for each change ejected** for a failed gate (`failed`) or a production verdict (`production`), and, in a rollout judged on telemetry, one for each change set aside on a verdict read from telemetry (`held`; [`rollout-model.md`](rollout-model.md)). Nothing else: not `ends-runner`, which is evidence and not a verdict. A production verdict is one, not two: until 2026-12-24 its rollback was counted as well as its ejection |
| it trips | when that count is more than `BREAKER_THRESHOLD` (3: so the fourth such change); checked at each admission; written to the log once (`breaker-trip`) |
| while tripped | the queue runs on, in groups of one, and the risk rule is asked with every change's tier raised by one |
| it clears | only by `clear-breaker`, with a reason, by someone with the lane's clear permission; written to the log (`breaker-clear`). Not by time, not by landings, not by clearing a halt, not by a reset |
| it does not count | a rollback, whatever it was made for; the platform's failures (`infra` records); a split or a retry; ejections that are no gate's verdict (`checks`, `risk`, `stacked`, `conflict`, `needs-owner`); withdrawals |
| it leaves untouched | the order of the queue; what is queued; what has landed; the halt; the other lane, whose log and so whose breaker are its own |

The platform has a limit of its own beside it. `INFRA_LIMIT` counts runs **one after another** that ended for the platform. A run that ends any other way ends the row, and says so in the log if there was one to end (`infra-end`); so does a landing, a split, a retry, an ejection for a failed gate, a clear or a reset. At the limit the queue halts: a queue that cannot get a verdict is not operating, and a halt is a state a person sees where a row of failed runs is one a person may not. T12, T42 and T51 are the breaker's rules (T51: three changes in a row with a production verdict are three ejections, the breaker untouched, the queue running on in groups); T38 and T48 are the limit.

### Where each fixture comes from

The cases plant failures. A planted failure is only as good as its likeness to the real one, so each is marked: **recorded** (the fixture is what GitHub or git answered in a run of this repository), **synthetic** (built to a documented shape: an HTTP status, a field's listed values, a format this repository defines), **inferred** (a guess at a shape that has not been seen), or **unseen** (the real thing has never been observed here, and the fixture stands in for it).

| fixture | used by | provenance |
|---|---|---|
| a staging run whose gate reported FAIL: both jobs failed, the report present | T02 and every red-gate case; `test/queue-failure.test.mjs` | recorded: staging runs 50380411747, 50380651138 and 50383274094 (2026-12-18) |
| a production run refused in its build job, deploy and verify skipped | T39, T50; `test/queue-failure.test.mjs` | recorded: deploy run 50670043332 (2026-12-20) |
| a production run whose deploy step is green and whose verify job fails at the step that asks what production serves | T39, T45, T50; `test/queue-failure.test.mjs` | recorded, for the jobs and the step: deploy run 50382350741 (2026-12-18). The report that step now writes is synthetic: no run has produced one yet |
| git cannot reach the remote ("Failed to connect to github.com port 443 after 14 ms") | `test/queue-git.test.mjs` | recorded: two runs of the driver, 2026-12-18 |
| a workflow that cannot be started ("not found on the default branch") | T39, T40, T49, T50 | recorded, for the words: 2026-12-21. The status code is synthetic |
| a workflow that was started and whose run does not appear | T49, T50 | recorded, as an occurrence: 2026-12-20, a deploy accepted and left with no jobs for 30 minutes. The API shape is synthetic |
| the API answers 502 ("gh: Bad Gateway (HTTP 502)") | T36, T47, T49, T50 | synthetic |
| a comment that is posted and answered 502 | T36, T50 | synthetic |
| a poll of a run that fails while the run goes on | `test/queue-adapter.test.mjs` | synthetic. The failure was seen: a watch of a run exited 1 on 2026-12-23 while the run was in progress, and the run then succeeded |
| a push cut off part way ("the remote end hung up unexpectedly"), and one whose answer is lost | `test/queue-git.test.mjs`, T48 | synthetic |
| check runs that were cancelled, timed out, went stale, want a person, or failed to start | T46, T50; `test/queue-blame.test.mjs` | synthetic: the conclusions GitHub lists |
| a check that starts running again on an admitted head | T46 | synthetic |
| the risk rule exits 2 | T46, T50 | synthetic |
| `served.json`: an earlier deploy, nobody, this run's build saying another commit | T03, T39, T45, T50 | synthetic: this repository's own format |
| a production run that ended in verify while installing, the commit already served | T39, T50 | synthetic |
| `version.json` cannot be fetched | T41, T50 | synthetic |
| a run that never finishes | T38, T48, T50 | inferred |
| a green production run that never gave production the commit | T39, T50 | inferred: on GitHub the step that asks would have failed |
| a run whose runner was lost: failed, no step concluded, no report | T37, T49, T50 | **unseen** |
| a change that ends its own runner | T43, T44, T50 | **unseen**: the same shape as the row above |

Six recorded, ten synthetic, two inferred, and one shape, used by two rows, that has never been seen: a lost runner. The rule does not depend on that shape, because a run is read as a verdict only from a report, and a run with no report is `unknown` whatever else it looks like.

**Two ways in, and they must agree.** The cases above used to run only against the stand-in forge, which failed the way the driver hoped a forge would: it threw where the real adapter swallowed, and answered "unknown" with an exception where the real one answered with a value. Four of the defects a review found sat in that difference. Now every planted failure is planted below both: the stand-in estate answers in GitHub's terms, and the real adapter, `queue/forge-github.mjs`, runs over a stand-in for GitHub ([`queue/github-stub.mjs`](../queue/github-stub.mjs)) that answers its `gh` calls from the same estate. T36 to T49, T52 to T55 and T76 to T80 run both ways in the main lane. T50 is the conformance suite: one short script for every named failure and every kind of verdict, run both ways, and any difference in what is left behind (how the run ended, each pull request's state, labels and number of comments, the log, the staging and production runs, the refs) is a failure, whichever side is right.

### Known limits

Things the code does, or does not do, that a reader of the rest of this section might not expect. Each is deliberate or accepted; what is neither is under "Defects that stand", after this list. None lets `main` move to a commit production does not serve.

- **After a rollback, no answer is read as done.** If production cannot be read once a rollback run has reported success, the rollback run's own verification is taken, and the record says `rolled-back`, which settles the intent. It is the one place where unknown is not kept as unknown (T41 asserts it). An answer that disagrees is a halt.
- **The busy door is the door only.** The question "is a production run queued or going" is asked before a run admits anything and before it deploys a group. Recovery's rollback is started before any such question, `reset` never asks it, and in the lab lane the question is answered by the mock's own record of its runs.
- **The rollback's second look at the tag is read without a token**, by `git ls-remote` over https, because the deploy job has no token for the repository. A read that fails stops the rollback and says it could not read the tag. The lab lane's mock has no such step. Neither has run.
- **The guard in `eject` reaches three of the ten places that eject** (above). The list in `test/queue-blame.test.mjs` is what covers the rest, by naming them.
- **With the remote unreachable, nothing is recorded.** The log is on the remote. The run ends exit 4 and says so; the intent, if one was written, is what the next run reads.
- **A change that was ejected, could not be told, and was given `queue` again on the same head before the next run** has the label taken off again, with the old words.
- **A head left out of a group for a check that is running again waits for the next run**, not the next group of the same run.
- **An answered 401 or 403 on a read ends the driver** with GitHub's words, as any refusal does: it is an answer, and not one the driver knows what to do with.
- **A halt for `evidence-streak` can be wrong the other way**: three changes in a row that really do end their runners halt the queue for a platform that is fine.

### Defects that stand

An independent read of `31bd44c` (2026-12-24) found these, each run unless marked read. They are not fixed here. None lets `main` move to a commit production does not serve, and none blames a change on an unknown.

- **The streak counts ejections, not changes.** One pull request that really ends its runner, given `queue` again on the same head twice with nothing landing between, halts the lane as `evidence-streak` on its third run, and is told twice that it may be clean. So one author can halt the lane.
- **A landing between ejections ends the streak, so a fault that spares some changes is not bounded by `EVIDENCE_LIMIT`.** Nine clean changes, with a fault that loses the runs carrying seven of them: six are ejected before the halt, and only the last two are told they may be clean.
- **With the remote unreachable when a run starts, the driver dies** (exit 1, not 4), after printing that the failure could not be recorded. Nothing is touched. T79 removes the remote only after a sync has succeeded.
- **At the landing push, a remote that fails in words on neither of git's lists ends the driver** with the group on production and the intent standing: a server that closes the connection ("Empty reply from server"), or answers 429. The next run recovers. For `gh`, anything unrecognised is the platform. For git that has held for a read of the remote since 2026-12-27 (`fresh()`; [`rollout-model.md`](rollout-model.md), R26, T98); for a push, which is this case, it is still the other way round.
- **The last resend of the landing push arrives, its answer is lost, and the remote cannot be read and then can:** the log ends `landed`, `rolled-back:landing-unanswered`, `halt:race`, with the change merged and never told. The fourth send of four only.
- **A refused start of a workflow is retried only in the stand-in.** `gh` prints "not found on the default branch" with no status; the stand-in adds `HTTP 404`. The real words are read as a start that was not seen: waited for, not retried. That is safe, and it is not what T39, T40, T42, T78 and T80 exercise.
- **A `queue: success` status stays on a group head that did not land**, except on the refused path.
- Read: the streak's comments are posted before the halt is recorded, and without asking whether they were made already. "To get out: deploy main by hand" is printed for every `infra` halt, including one where production was never touched. An untold ejection whose head has moved gets a `told` record without being told.

Cases that pass with the line they guard broken:

- T78 asserts the absence of text nothing prints once the fix is in.
- T76 holds half the bound: a landing that no longer ends the streak, or a clear that no longer ends it, passes. No case has an ejection, a landing, then more ejections.
- T55 holds the door before admission only; the question before a deploy is held by no case.
- A control that timed out, taken out: T80 and T37 pass.
- Read: T47's negative half names text nothing prints; T49 records a dead driver and asserts nothing on it; T77 through the stand-in tests the stand-in's own conversion.

### What this does not do

- **What the stand-ins do not show.** Cancelling a run there is at once and always works; on GitHub it is a request (the adapter's handling of a failed cancel is tested by planting the failure on the call). The stand-in forge marks the queue's own statuses as its own; the real adapter follows each status's link to the run that set it, and the stand-in for GitHub now serves that run. A late production run appears only when a case says so (`appear()`), not on a clock. A rollback that passes its tag check and then waits behind another deploy while the tag moves is not shown: the workflow now asks the tag again right before its deploy step, and that step has not run.
- **None of it has run on GitHub.** The real adapter now runs in the cases, over a stand-in. Its transport (the `gh` binary, the network) and the two production workflows' new report step have not.
- **The commit's own smoke and e2e steps in production are still verdicts.** A network failure inside one of them costs a change, with no retry, as it did before.
- **A change that ends its runner in production** (not on staging) is not attributed: the deploy is rolled back and the run ends, and `INFRA_LIMIT` such runs halt the queue.
- **A short incident can halt the queue.** Two lost runs and a lost control is one drain of a few minutes. That is the cost of not ejecting on a guess, and the halt says it is the platform.
- **A 4xx from the forge is an answer**, not the platform, except for a refused start of a workflow. A permission that was taken away shows as a failed run of the driver, with GitHub's words.
- **A production verdict whose rollback cannot be carried out is not recorded as a verdict.** The run ends with production in doubt. The next run recovers, admits the change again, deploys it again and gets the verdict again. "A production verdict is never retried" holds for a verdict that was recorded.
- **`reset` is not changed.** A reset that meets the platform failing stops with an error and moves nothing, as before. A control is a staging run on the lane's own head, so it leaves green checks on that commit; a reset whose commit is that same commit would then find two green runs on it and refuse.
- **The real adapter is exercised in the main lane only.** The lab lane's production is asked by reading GitHub's record of its runs, and the stand-in does not answer that yet.

## 14. Beside GitHub's own contracts

Read on 2026-12-24 from GitHub's documentation, and from this repository's and a sibling repository's settings through the API. Where a line was not read, it says so.

### The merge queue's parameters

| GitHub's merge queue | what it does there | here |
|---|---|---|
| `check_response_timeout_minutes` (status check timeout) | "Maximum time for a required status check to report a conclusion". A pull request whose group times out is removed from the queue | **have, chosen differently.** 40 minutes for a staging or production run. At the end the run of the queue fails (`run-timeout`) and the change keeps its place |
| `max_entries_to_build` (build concurrency) | how many groups are built at once | **chosen differently:** always one. One staging environment; groups are validated one at a time |
| `max_entries_to_merge` | the most pull requests merged at once | **have:** `GROUP_MAX` (4), and 1 while the breaker is tripped |
| `min_entries_to_merge`, `min_entries_to_merge_wait_minutes` | wait for a minimum group, up to a time | **lack.** A group is what is ready when a run looks |
| `grouping_strategy`: `ALLGREEN`, `HEADGREEN` | every pull request's commit in the group must pass, or only the head of the group | **chosen differently.** Each head's own checks must be green to be admitted; on staging only the group head is validated; a failure is located by splitting the group in two |
| `merge_method` | merge, squash or rebase | **chosen differently:** one merge commit per pull request, built by the driver, and the group head itself is the commit that lands |
| removal | a group that fails, conflicts or times out is removed | failure: split, one retry alone, ejected. Conflict: ejected with the paths. Timeout: not removed |
| not in it | | production before the merge; the two classes of failure; a halt; an update log |

### Environments, and what "a control is operating" means there

GitHub lets an environment require up to six reviewers (one approval is enough), a wait timer, a restriction on which branches may deploy, and custom rules. "By default, administrators can bypass the protection rules and force deployments to specific environments."

| repository | environment | rules | administrators may bypass |
|---|---|---|---|
| this one | `github-pages` | deploys from `main` only; no reviewers, no timer, no custom rule | yes (the default) |
| the sibling repository this lab's pattern is also built in | `approver`, `production`, `staging` | none | yes (the default) |

So: here the one rule on the environment is the branch restriction, and an administrator can deploy past it. That is the same kind of fact as the bypass on `main`'s ruleset: it is how the owner lands the pipeline's own files, and it means the rule constrains workflows, not the owner. In the sibling repository the environments carry no rule at all, so there is nothing to bypass and nothing operating: an environment named `approver` approves nothing by existing. A control listed in settings is operating only if something would be refused without it; where the answer is "nothing", the control is the scripts and nothing else.

### An external signal that decides a deployment

GitHub's shape for this is a custom deployment protection rule: when a job reaches an environment, GitHub sends a `deployment_protection_rule` webhook to an app, and the app answers `approved` or `rejected` for that run (up to ten status reports besides). "It will wait for up to 30 days for a webhook event response before it times out and the workflow job fails." It is in public preview.

The same decision here is the driver's own read after the deploy: it asks what production serves, and no answer never promotes (T41). The differences that matter: GitHub's rule is asked *before* the job that deploys, by GitHub, with the app as a second identity; the driver's is asked *after* the deploy, by the driver, with the workflow's own identity. Silence fails the job in both.

A mock of the rule in the lab lane is worth having only for one thing: showing that a gate outside the workflow, with its own identity, can stop a deploy the workflow itself would make. The decision logic would be the same as the driver's. It needs an app, which is a new identity in the repository and so the owner's decision. Not built, not proposed beyond this paragraph.

### Rollback is this queue's contract, not GitHub's

GitHub has no rollback. Re-running a workflow uses "the same GITHUB_SHA (commit SHA) and GITHUB_REF (git ref) of the original event". So the rules are the queue's own:

1. A rollback is a new deployment, with its own run, its own record (`rolled-back`, with `deploy_run`) and its own duration. It can fail, and it can fail to start (T21, T39).
2. It is quick only while the build of the commit the tag names can still be fetched. After that the production workflow builds the commit again through the gate, and the digest must still match.
3. It restores what is served. It does not restore data, and nothing in this repository has data to restore.
4. Until it has verified, production is in doubt and the log says so.

### Prior art, briefly

A gating system in wide use sizes its window by additive increase and multiplicative decrease: one more change for each that merges, half as many after a failure. The breaker here is the coarse form of the same idea, with two sizes. The scenario runner here predicts where every change ends and is checked against what the runs recorded (T23, and the scenario runs on GitHub); a simulator that is not checked against recorded runs is an argument, not a measurement.

### Three static analysers, and what each would have caught

The workflow rules here are enforced by `queue/lint-workflows.mjs`, written after each finding was made by hand. The table is from each tool's own rule documentation, read 2026-12-24. None of them was run.

| finding, fixed by hand | zizmor | poutine | actionlint |
|---|---|---|---|
| an expression pasted into a `run:` script | `template-injection` | `injection` ("an expression that can contain user input") | "Script injection by potentially untrusted inputs", for the contexts it lists as untrusted |
| an action not pinned to a commit id | `unpinned-uses` | none that says this (`unpinnable_action` is about pins that cannot hold) | none |
| broad or default token permissions | `excessive-permissions` | `default_permissions_on_risky_events`, on events used to build forks | none (its permissions check is of scope names and levels) |
| `pull_request_target` | `dangerous-triggers` | `untrusted_checkout_exec`, when the workflow also checks out and runs the fork's code | none |
| credentials left in the checkout | `artipacked` | none | none |

None of them knows the rules that are particular to this queue: that only the drain may hold `contents: write` or `statuses: write`, that only production may reach the public site, that the steps the driver reads as verdicts still exist. Adding any of the three is a new dependency and the owner's decision.
