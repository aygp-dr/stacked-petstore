# The pipeline as a circuit, and as a constraint network

Two models from *Structure and Interpretation of Computer Programs*, second edition (Harold Abelson and Gerald Jay Sussman with Julie Sussman; [the full text](https://mitp-content-server.mit.edu/books/content/sectbyfn/books_pres_0/6515/sicp.zip/index.html) is published by the MIT Press under CC BY-SA 4.0; cited here by section, not quoted), describe this pipeline closely enough to predict its bugs: the digital-circuit simulator of section 3.3.4 and the constraint propagator of section 3.3.5. Nothing here is needed to use the queue. It is a second way to read [`queue-model.md`](queue-model.md), and the source of two of the driver's planted faults.

## Section 3.3.4: wires, gates, an agenda, a probe

| in the simulator | here |
|---|---|
| **wire**: holds a signal, and tells the gates attached to it when the signal changes | a fact about a change: its head commit, each check's result on that commit, its labels, the people who approved that commit, the health of staging and of production for a build |
| **gate**: reads its input wires and sets its output after a delay | a job. `code / static` in `10-code.yml`; `exec / gate`, `exec / selftest` and `exec / queue-test` in `20-exec.yml`; `policy / risk` in `30-policy-risk.yml`; the same `exec / gate` and `exec / selftest`, on the group, in `50-env-staging.yml`; build, deploy and verify in `60-env-production.yml`. The delay is the run time: about three minutes for staging and two for production here |
| **and-gate** | admission: every required check green on the head, and every other check on it green too |
| **or-gate** | the risk tier: the higher of the floor computed from the diff and the label a reviewer set. Either can raise it; neither can lower the other |
| **agenda**: what is to happen, in time order, first in first out within a time | the queue: pull requests in the order `queue` was added, a revert first; the driver's runs, when a label asks for one and on a schedule besides, one at a time |
| **probe**: prints a wire's value when it changes | what can be read from outside: the checks and the `queue` status on a commit, the labels and the comment on a pull request, the update log, and what the site itself says it is (`/version.json`, `/health.json`, the `x-build` tag in every page) |
| `40-queue-admit.yml` | not a gate: it adds an entry to the agenda and decides nothing |

The circuit, drawn with the files that hold each gate. The number is the stage, which is also the start of the file's name ([the table](../README.md#the-workflows-in-flow-order) says what each check means):

```mermaid
flowchart LR
  H[pull request head] --> C["10 code: code / static"]
  H --> E["20 exec: exec / gate, exec / selftest, exec / queue-test"]
  H --> R["30 policy: policy / risk, advice"]
  L[label queue] --> A["40 queue admit: queue / kick"]
  A -->|asks for a run| D["41 queue drain, from main"]
  T[schedule, best effort] --> D
  C -->|green on the head| D
  E -->|green on the head| D
  D -->|group commit| S["50 staging: exec / gate, exec / selftest on the group"]
  S -->|verdict and digest| D
  D -->|that build| P["60 production: build, deploy, verify"]
  P -->|commit the site serves| D
  D -->|status queue, then one push| M[main and the production tag]
```

The simulator is only correct if two things hold, and both are exercises in that section. A gate attached to a wire must be run at once on the wire's present value (exercise 3.31), or its output stays at whatever it started as until some input happens to change. And actions scheduled for the same time must run in the order they were scheduled (exercise 3.32), or an action that carries an older value runs last and leaves the output wrong. The pipeline has both failures available to it, and a guard against each:

| exercise | the failure, here | the guard | planted fault, and the case that must catch it |
|---|---|---|---|
| 3.31 | a check is made required after a pull request was opened; the pull request still shows green, because the new check has never run on it | a required check that is absent has not passed. The change waits until the check has run on its head, and is then judged by it | `exercise-3.31`, T25 |
| 3.32 | a slow run for an older commit finishes after the newer commit's runs began, and its green is taken as the verdict on the head | a result belongs to the commit it was computed for. The driver asks for results by commit, never by pull request, and asks again just before landing | `exercise-3.32`, T26 |

Both faults are in `DRIVER_FAULTS` in [`queue/driver.mjs`](../queue/driver.mjs). `gmake queue-selftest` plants each and requires its case to fail: with the guard removed, T25 lands a change the new check never saw, and T26 lands a head on another commit's green.

## Section 3.3.5: connectors, constraints, contradiction

| in the propagator | here |
|---|---|
| **connector**: holds a value, and remembers who set it | the risk tier; the number of people required; the approvals on the head; the digest staging validated; the digest production serves; the tree of `main`; the tree the `production` tag names |
| **constraint**: a relation among connectors, enforced whichever side changes | people required = f(tier): 0, 1 or 2. Tier = the higher of the diff's floor and the reviewer's label. Digest in production = digest validated on staging. Tree of `main` = tree of the `production` tag |
| **contradiction**: a value is set that disagrees with one already held | fewer approvals than required (`risk: FAIL`); a group whose build is not the one staging made (`60-env-production.yml` refuses it); `main` somewhere other than where the queue left it (the queue halts). Each stops the pipeline and says which two values disagree |
| **`forget-value!`**: a value is withdrawn only by the informant that set it, and everything derived from it is withdrawn too | a push withdraws what was said about the old head, and only that: approvals and check results are held per commit, so they do not carry to the new one. The `queue` status is withdrawn by the queue that set it. A push cannot withdraw the `production` tag; only a landing or a rollback, which set it, can move it |

A constraint differs from a gate in that it holds in every direction. Exercise 3.34 builds a squarer from a multiplier with both inputs joined: it computes the square from the number, and cannot recover the number from the square, so it only looks like a constraint. The pipeline's form of that is a check that passes forward and proves nothing backward: a build job that is green is not evidence that the artifact it reports exists. So the two digest constraints are checked from the far end. `60-env-production.yml` takes the build by the staging run's id and digest and refuses a mismatch, and after every deploy the verify step reads the served commit back from the public URL (`/version.json`) and compares it with the commit that was promoted. "The job succeeded" is never the evidence that production serves the build.

Where the framing stops: a propagator settles by itself, and this pipeline has one driver that moves one group at a time and writes down each step. The update log has no counterpart in either model, and it is what recovery after a crash reads.
