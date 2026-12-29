# For agents: getting a change to production here

This repository is a lab for one way of landing changes: every change goes through a single queue, is validated on one staging environment, is deployed to production and verified there, and only then reaches `main`. There is no other way in. Read this page before your first change; [`docs/queue-model.md`](docs/queue-model.md) is the full model.

## The path

```mermaid
flowchart LR
  B[branch agent/task] --> PR[pull request to main]
  PR --> C[checks green, approvals as REVIEW.md asks]
  C --> L[label: queue]
  L --> Q[queue: group, staging, production]
  Q -->|verified in production| M[merged by the queue, label queue:landed]
  Q -->|anything else| O[out of the queue, with a label and a comment]
  O -->|fix, push, label again| C
```

1. **Branch** from `main`: `agent/<task>`. One task, one branch, one pull request. Not from another open pull request: the queue refuses a branch that carries one.
2. **Run locally** what the checks run:

   ```sh
   npm ci
   gmake gate         # every stage; stops at the first that fails and names it
   gmake selftest     # every planted fault is still caught by its stage
   gmake queue-test   # only if you touched queue/ or the workflows (the owner lands those)
   ```

   The browser stages are heavy: one worker, and `CHROME_PATH=/path/to/chrome-headless-shell` to use a browser you already have. Servers bind to 127.0.0.1.
3. **Commit** with conventional commits, staging files by name.
4. **Open the pull request** against `main` (`gh pr create --base main`). Only collaborators can open pull requests or add labels here.
5. **Checks.** `exec / gate` and `exec / selftest` must be green on your head commit, and so must every other check that runs on it. `queue / kick` and `policy / risk` are not verdicts on your change: the first only starts the queue, the second is advice (next point).
6. **Review.** How many people must approve depends on what you changed: [`REVIEW.md`](REVIEW.md) has the tiers. The queue runs that rule itself, from `main`, when it admits your pull request. An approval is for one commit: push again and you need it again.
7. **Add the label `queue`** (`gh pr edit <n> --add-label queue`) when the checks are green. This is the only way to land. If you add it earlier, the queue passes over the pull request until the checks finish and takes it at its next run. Nothing starts a run when the checks finish, and the scheduled runs can be hours apart, so if you labelled early, take the label off and put it back once the checks are green.
8. **Wait.** Your pull request stays open while the queue works: it is put in a group with up to three others, the group is validated on staging, deployed to production and verified there, and then lands. Expect ten to fifteen minutes for a clean group, longer when a group has to be split. Do not push to the branch while it is queued: a push takes it out.
9. **Done** is: the pull request shows as merged, carries `queue:landed`, and has a comment naming the commit on `main`. Production served that commit before it landed.

## What each outcome means, and what to do

| you see | it means | do this |
|---|---|---|
| merged, `queue:landed` | landed; production serves it | nothing |
| still open, `queue` | waiting, or in a group right now | wait; `gmake queue-status` shows the queue |
| `queue:ejected`, comment "is not green" | one of your checks is red on the head | fix, push, wait for green, add `queue` again |
| `queue:ejected`, comment with a `risk: FAIL` line | not enough people have approved this commit | get the approvals [`REVIEW.md`](REVIEW.md) asks for on this head, add `queue` again |
| `queue:ejected`, comment "failed at `<stage>`" | alone on top of `main`, your change failed that stage on staging, twice. It may pass on its own branch and fail on top of what landed since | merge `main` into your branch, run `gmake gate`, fix, push, add `queue` again |
| `queue:ejected`, comment "failed in production" | it passed staging and did not verify in production; production was rolled back | find what differs in production (the deploy run is linked), fix, push, add `queue` again |
| `queue:conflict`, comment naming paths and `main` | it does not merge onto `main` | merge `main` into your branch, resolve, push, add `queue` again |
| `queue:conflict`, comment naming paths and another pull request | it does not merge onto a change ahead of it in the group | wait for that pull request's outcome; if it landed, merge `main` and resolve; either way add `queue` again |
| `queue:needs-owner` | it changes `.github/` or `queue/`; the queue never lands those | tell the owner; they land it by hand |
| `queue:held`, comment "Set aside for a person" | lab lane, in a rollout judged on telemetry only: its error rate was fine and a business metric was lower than the stable build's. Nothing landed; the queue went on without it | a person decides ([`docs/rollout-model.md`](docs/rollout-model.md), section 5). Push a new commit and add `queue` again. `queue` alone on the same commit is refused ("Still set aside"), in this pull request or another and whatever the run was asked for, unless someone other than its author, and not a bot, adds `queue:rollout-again` beside it |
| `queue:needs-owner`, comment "a migration with no down" | lab lane, in a rollout only: the change carries a migration that cannot be taken back out, so there would be no build to roll back to | a person lands it by hand, or split it: the step with a down and the code through the queue, the step without one by hand afterwards |
| `queue:ejected`, comment "contains commits of #N" | your branch carries commits of another open pull request, whether or not that one has moved since; landing yours would land them unseen | land that one first, or take its commits out; then add `queue` again |
| open, no queue label, comment "the branch moved" | you (or someone) pushed while it was queued | wait for green, get approvals on the new head, add `queue` again |

A rename counts as deleting the old path: if you rename a file that another queued change edits, one of you gets `queue:conflict`.

A revert goes through the same queue. Title it `revert: ...` and add `queue:first` as well as `queue`: it is taken before everything else. `queue:first` on anything that is not a revert is ignored.

## When the queue is halted

A halt means the queue found something it cannot explain (`main` moved without it, production serving something else, a rollback that did not verify) and stopped admitting and landing. `gmake queue-status` says so and why. You cannot clear it and should not try to repair it: tell the owner, with the halt's reason. Your pull request keeps its label and its place.

A run of the queue that ends red without a halt (exit 4, `queue: INFRA ...` in its output) means the platform failed under it: the forge, a runner, a workflow that would not start. Nothing was ejected for it and your pull request is where it was; the next run tries again. Do not take the label off and put it back: that gives up your place. Three such runs, one after another, halt the queue with the reason `infra`.

If your pull request is ejected with "its staging run ends before any gate reports", no gate gave a verdict on it: the queue ran it alone and it ended its run twice, each time between two runs of `main` alone that passed. The comment names the two runs and the three controls. Look at what the change does to its runner (memory, a process that never exits, something that kills the job) before adding `queue` again.

## The lab lane

There is a second queue on the branch `lab`, for scenarios and for changes to the queue's own code ([`docs/queue-model.md`](docs/queue-model.md), section 10). A pull request whose base is `lab` goes through it exactly as above, with `lab` where this page says `main`; it never reaches `main` or the public site. `gmake queue-status lane=lab` shows it. If it is halted, or after a scenario, it is reset to `main`'s tree: `gh workflow run 41-queue-drain.yml --ref main -f lane=lab -f action=reset -f reason="..."`. Work meant for `main` does not go to `lab`.

## Never

- Push to `main`, or merge a pull request by hand, by button or by API.
- Set a commit status, or add a workflow that can: `main` trusts the `queue` status.
- Create, move or delete `refs/queue/*`, `queue/group-*` or `queue/lab/group-*` branches, the `production` or `lab/production` tag, or the branch `lab` itself.
- Start `60-env-production.yml`, or `41-queue-drain.yml` with `clear` or `clear-breaker` for the main lane. Those are the owner's.
- Add `queue:landed`, or remove an outcome label to hide an outcome.
- Push to someone else's pull request branch, or force-push your own while it is queued.
- Open an issue. Questions and findings go to the owner directly.
- Change repository settings, rulesets, secrets or variables.

## Where things are

| | |
|---|---|
| [`README.md`](README.md) | the site, the gate, the queue, how the owner sets it up |
| [`docs/queue-model.md`](docs/queue-model.md) | states, messages, invariants, the update log, what is not included and how to add an option |
| [`docs/rollout-model.md`](docs/rollout-model.md) | a rollout judged on telemetry, in the lab lane's mock production only: the rules, and what ends where |
| [`REVIEW.md`](REVIEW.md) | risk tiers and who must approve |
| `queue/driver.mjs` | the queue; `queue/test.mjs` its tests; `queue/selftest.mjs` proves the tests can fail |
| `.github/workflows/` | numbered in flow order: `10-code` and `20-exec` (your checks), `30-policy-risk` (advice on approvals), `40-queue-admit` (asks for the queue), `41-queue-drain` (the driver), `50-env-staging` (group validation), `60-env-production` (production). The table is in the README |
