# A rollout judged on telemetry, as a model

In the queue ([`queue-model.md`](queue-model.md)) a group that passed staging is deployed to production whole, and production is then asked what it serves. That is a verification: it says the build arrived. It says nothing about how the build behaves under visitors.

This page is the model of the other way, and of where it ends when things go wrong: the build goes in *beside* what production serves, traffic moves to it in steps, and at each step it is compared with the build it would replace, over the same minutes. It is built for one place only.

- **The lab lane's mock production**, and only on the local stand-in (`queue/production-fake.mjs`). It is asked for with `ROLLOUT=telemetry`. The cases are T43 to T51.
- **Not the public site.** The real production is one static site: every visitor gets the same files from one deployment, so there are no two builds to split traffic between. It keeps its verify step, and the main lane refuses `ROLLOUT=telemetry` outright.
- **Not the lab lane on GitHub.** `61-env-lab.yml` has one slot and is not changed here. The drain workflow does not pass `ROLLOUT` to the driver, so on GitHub the lab lane verifies as before. A driver that is asked for a rollout on a forge that cannot carry one out stops with an error before it moves anything: it does not verify the old way in its place.

The rollout is what the lab lane carries, not a gate of this repository: nothing here claims the public site is rolled out this way.

## 1. The pieces

| piece | what it is here |
|---|---|
| slots | `stable`, the commit that takes the traffic, and `candidate`, a second build beside it or none |
| weight | the share of visits, in percent, that go to the candidate |
| schedule | steps of a weight and a wait: `ROLLOUT_STEPS`, `10:10,50:10` unless set. Promotion (all of it) follows the last step |
| marker | written when a build goes into a slot: the slot, the commit, the minute. It is what ties telemetry to a commit |
| telemetry | per slot, since a minute: visits, errors, adoption requests. Organic traffic and labelled verification traffic are reported apart |
| technical metric | the error rate: errors per visit |
| business metric | adoption requests per visit |
| verification traffic | what the pipeline itself sends to the candidate to ask "do you serve this commit". It carries a label from where it is sent to where it is counted |
| migrations | applied to the one database both slots share, when the candidate is placed. `expand` has a down; `contract` has none |

```mermaid
stateDiagram-v2
  direction LR
  [*] --> Placed: the validated build into the candidate slot, no traffic
  Placed --> Verified: a marker names its commit, and it answers verification with it
  Placed --> PutBack: no marker, or one for another commit (platform)
  Verified --> Step: weight to the step's share
  Step --> Step: baked, verified, judged and passed, so the next step
  Step --> Step: inconclusive, so the same minutes again, a bounded number of times
  Step --> Promoted: the last step passed
  Step --> PutBack: telemetry unreadable (platform)
  Step --> RolledBack: error rate worse than the stable slot's (a verdict)
  Step --> Held: only the business metric is worse, or still inconclusive
  Promoted --> Landed: production serves it alone, then main, the tag and the log move
  RolledBack --> Ejected: split, or ejected without a retry
  PutBack --> Queued: the run ends, nothing ejected
  Held --> Halted: traffic back, and a person decides
  RolledBack --> ForwardOnly: a migration with no down was applied
  Held --> ForwardOnly: the same
  PutBack --> InDoubt: the way back could not be carried out
```

## 2. The rules

Each rule names the case that tests it and the mutation of the code that the case must catch (`queue/selftest.mjs` plants each one). The last column gives rows of a table of deployment contracts read on 2026-12-24 from the documentation of the forge, of cloud deployment services, of rollout controllers, of a canary judge and of guardrail platforms. That table is research kept outside this repository; only rows marked there as pages read that day are relied on, and they were not read again for this page.

| | rule | case; planted mutation | rows |
|---|---|---|---|
| R1 | A rollout is a schedule: a weight, then a wait, then the next weight. | T43 | 5, 10, 11, 12 |
| R2 | The candidate is compared with the stable slot **over the same minutes**. Not with a fixed threshold, and not with history: if the platform is having a bad hour, both slots are having it. | T43 step 2; `rollout-absolute-threshold` | 12, 13, 15 |
| R3 | The analysis has three outcomes: pass, fail, inconclusive. Inconclusive is not a quiet pass and not a quiet fail. | T45; unit tests | 11, 13 |
| R4 | **Missing data never promotes.** No visits recorded for a slot is its own answer, and each slot needs a minimum number of visits before anything is said. | T45; `rollout-promote-on-no-data` | 7, 13, 15 |
| R5 | A wait needs data points, not only minutes. An inconclusive step is given its minutes again, `ROLLOUT_EXTENDS` times, and then a person is asked. Every wait has an end. | T45 steps 3 and 4; `rollout-no-extension-limit` | 15 |
| R6 | A worse error rate is a verdict on the change: traffic goes back and the change is ejected, without a retry. A worse business metric alone asks a person and ejects nothing: it moves for reasons that are not the change, and each guardrail that can roll back on its own adds false alarms. | T46, T47; `rollout-eject-on-business` | 15 |
| R7 | The deployment marker carries the commit. The window that is judged starts at the marker plus a warm-up. With no marker for the candidate, or one that names another commit, there is nothing to judge: no traffic is moved and no telemetry is read. | T48; `rollout-skip-marker` | 13, 14 |
| R8 | Verification traffic is synthetic. It is labelled where it is sent, reported apart, and kept out of both rates, so the candidate is not judged on the pipeline's own probes. | T49; `rollout-count-probes` | this model's own |
| R9 | A telemetry provider that cannot be read is the platform failing. It is not an answer about the change: nothing is promoted, nothing is ejected, traffic goes back, the run ends. | T44; `rollout-eject-on-telemetry-down` | 7 |
| R10 | A rollback is a step of its own, with its own record and its own duration. It can fail, and it can fail to start; then production is in doubt and the log says so. | T46, T50 | 4, 7, 9, 10 |
| R11 | The way back is quick only while the stable slot still holds the build, and then the quick way is the one taken. Once the candidate was promoted, going back is a deployment like any other. | T46, T50 step 3; `rollout-always-redeploy` | 7, 8 |
| R12 | A rollback restores what is served. It does not restore data: what visitors wrote while the candidate had traffic stays written. | T51 step 1 | 7, 16 |
| R13 | A migration with no down removes the way back. The queue says so by name and stops; it does not move traffic back in front of a schema the old build cannot use, and it records nothing as rolled back. | T51 step 3; `rollout-pretend-rollback` | 16 |

Keying the window to the marker (R7) is this model's choice: no page in that table does it that way.

## 3. What ends where

The classes are the queue's own ([`queue-model.md`](queue-model.md), section 13): a verdict on the **change**, or the platform (**infra**). A rollout adds a third answer that is neither: **held** for a person.

| planted | class | what the driver does | final state | case |
|---|---|---|---|---|
| the telemetry provider cannot be read | infra, `telemetry-unavailable` | moves traffic back; ends the run | **not promoted, nothing ejected, run ended (`infra`), the change still queued**; three such runs in a row halt the queue | T44 |
| the provider answers with nothing for the candidate | held (inconclusive, `no-data`) | gives the step its minutes again twice; moves traffic back; halts | **halted (`rollout-held`)**, not promoted, not ejected, still queued | T45 |
| too few visits, then enough | inconclusive, then pass | extends the step until each slot has `ROLLOUT_MIN_SAMPLE` visits | landed, after its extensions | T45 |
| too few visits, and the extensions run out | held (inconclusive, `below-minimum`) | moves traffic back; halts | **halted (`rollout-held`)**, still queued | T45 |
| the candidate is worse on errors | change | rolls back the quick way; then the queue's path for a production verdict | **ejected** (in a group: split, and only the one that does it), no retry; production on the tag | T46 |
| the candidate is worse on the business metric only | held | moves traffic back; halts; ejects nothing | **halted (`rollout-held`)**, neither promoted nor ejected | T47 |
| no marker for the candidate | infra, `marker-missing` | drops the candidate; ends the run | nothing judged; run ended, still queued | T48 |
| the marker names another commit | infra, `deploy-unconfirmed` | the same | the same | T48 |
| the rollback step cannot be carried out | infra, at `rollback` | records nothing as rolled back, and no verdict; ends the run | **production in doubt, and the log says so**; the next run puts it back, the quick way, and the change gets its verdict again | T50 |
| a rollback after the stable slot is gone | (a member changed after promotion) | deploys the tag's commit again | rolled back by a deployment (`how: deploy`, eight minutes of the stand-in's clock against one); the rest lands | T50 |
| a migration with no down, then a failing candidate | (the verdict stands; the way back does not) | does not move traffic; halts | **halted (`roll-forward-only`)**: traffic where it was, the migration applied, nothing recorded as rolled back, the change not ejected | T51 |
| the label on verification traffic is lost | held | the probes count as visitors who never adopt; the business metric drops | **halted (`rollout-held`)** for a change that is as clean as the one that landed just before it | T49 |

Two of these stop the whole queue for a person (`rollout-held`, `roll-forward-only`). That is deliberate, and it is a choice, not the only one: section 6.

## 4. In the queue's terms

A rollout replaces one step of a group's path, the one the queue model calls `InProduction` (C9): "deploy that build and verify it". Everything before and after is unchanged: admission, the group commit, staging, the three looks, the landing push, the update log.

- **The log.** No new kinds of record, so recovery reads the log as it did. A landing's `landed` record carries `rollout`: the marker, where the window started, and for each step the weight, the outcome and the counts it was decided on. A `rolled-back` record carries `how` (`shift` or `deploy`), `took_minutes`, `migrations_down`, `data: not restored`, and, when a rollout was stopped, what was seen. A hold is `rolled-back` with the reason `held`, then a `halt`.
- **The breaker** counts verdicts only. A hold is not one.
- **The intent record** is written before the candidate is placed, as before any deploy. A run that dies in the middle of a rollout leaves it, and the next run's recovery puts production back by whichever way is open.
- **Telling the pull request.** An ejection after a rollout says what was seen, in the words of the analysis ("the candidate's error rate is 20.0% against 2.0% for the stable slot over the same minutes"). A hold tells the pull request nothing: the halt record carries it, and `gmake queue-status lane=lab` shows it.
- **`reset`** does not roll out. It deploys its commit whole, as before.

| variable | default | |
|---|---|---|
| `ROLLOUT` | `verify` | `telemetry`: a rollout, in a lane whose production can hold two builds. Refused for the main lane |
| `ROLLOUT_STEPS` | `10:10,50:10` | weight and minutes of each step; weights rise and stay below 100 |
| `ROLLOUT_WARMUP_MINUTES` | 2 | minutes after the marker that are not judged |
| `ROLLOUT_MIN_SAMPLE` | 200 | organic visits each slot must have in the window |
| `ROLLOUT_EXTENDS` | 2 | how many times an inconclusive step is given its minutes again |
| `ROLLOUT_FAIL_Z`, `ROLLOUT_MARGIN_Z` | 3, 2 | how many standard errors apart the two error rates must be for a verdict, and for "more than chance explains easily" |

The stand-in's telemetry is generated from a seed and from what a tree contains (`plant/errors-ID`, `plant/adoptions-ID`, `plant/migration-ID`); what the provider and the router do wrong is rigged on the production (`queue/production-fake.mjs`).

## 5. Beside an external signal that decides a deployment

GitHub's own shape for "something outside the workflow decides whether a deployment goes ahead" is a custom deployment protection rule ([`queue-model.md`](queue-model.md), section 14, quotes its documentation). An app is sent a webhook when a job reaches an environment, and answers approved or rejected for that run. Silence fails the job after a deadline.

| | the protection rule | the analysis step here |
|---|---|---|
| when it is asked | before the job that deploys | after the candidate is placed, at every step of the schedule |
| who answers | an app: a second identity | the driver, from telemetry it reads itself |
| answers | approved, rejected | pass, fail, inconclusive |
| no answer | the job fails after the deadline | the platform failing: never promotes, never ejects, the run ends |
| what it can stop | a deployment from starting | a rollout from going further; it also has to undo what was started |
| what it cannot do | roll anything back: the forge has no rollback | restore data |

They are the same decision at different moments. A rule that gates the *start* has nothing to undo; an analysis in the *middle* always has. The rule's "rejected" has no word for inconclusive, so a gate built on it must choose which way inconclusive falls. This model's answer is that it falls to a person.

Is a mock of the rule worth having in the lab lane? For one thing only: showing that a gate outside the workflow, under its own identity, can stop a promotion the workflow would make by itself. The decision logic would be this page's. It needs an app, which is a new identity in the repository and so the owner's decision. Not built, and not proposed beyond this paragraph.

## 6. What this does not show

- **Nothing here has run on GitHub.** The cases run against the stand-in. The lab lane's workflow has one slot.
- **The generator is not a model of noise.** It rounds the expected count by a seeded draw, so a healthy candidate reads as healthy every time. The arithmetic is tested separately with numbers written by hand (`test/queue-rollout.test.mjs`). How often a real, noisy metric would hold a clean change is not measured here, and it is the number that decides whether a guardrail is worth having.
- **One look a step is not a sequential test.** The thresholds are settings for that reason. More steps mean more looks, and more looks mean more false verdicts at the same threshold.
- **Nothing is watched after promotion.** A fault that shows slowly, after the last step, lands. This is the same limit the deployment services in the table have: alarms are watched during the deployment and its wait, not afterwards.
- **A hold moves traffic back and halts the queue.** A rollout controller in wide use pauses at the weight it had reached instead. With one production and one queue, a paused rollout would block every other change anyway, and leave some visitors on a build nobody has passed. Guardrail platforms differ on the same question: one ships on inconclusive, another rolls back. The alternative here would be to set the change aside under a label and let the queue go on; that is an ejection under another name, and it was not chosen.
- **A rollback does not undo a migration that has no down, a script's side effects, or anything written.** The model stops at naming the state (`roll-forward-only`). What a person does next, a fix deployed forward or a decision that the candidate stays, is outside the queue.
- **Where a contract migration belongs is not modelled.** Here every migration is applied when the candidate is placed, which is the order that removes the way back at once. Applying the contract step only after promotion would keep the way back open during the rollout and remove it afterwards.
- **The forge has no rollback.** Running a workflow again runs the same commit. The two ways back, and their records, are this queue's own contract.
- **No switch at run time.** A flag that turns a behaviour off without a deployment is a third way back, and is not here.
- **One database, one business metric, one technical metric.** Each further guardrail multiplies the chance that one of them fires by accident.
- **Verification traffic is kept out of both rates.** Whether probe failures should count against the candidate's error rate is a choice; here the probe has its own question (does it serve this commit) and its own verdict.

## 7. Open questions

1. Should a hold stop the queue, or set the one change aside? (Section 6.)
2. Should a change that carries a `contract` migration be admitted to a rollout at all, or be the owner's to land?
3. What would `61-env-lab.yml` need for this to run on GitHub: modes for placing a candidate, setting the weight, promoting and abandoning; a record of markers; and a source of telemetry that is more than its own run's log. None of it is built.
