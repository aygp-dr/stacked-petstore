# A rollout judged on telemetry, as a model

In the queue ([`queue-model.md`](queue-model.md)) a group that passed staging is deployed to production whole, and production is then asked what it serves. That is a verification: it says the build arrived. It says nothing about how the build behaves under visitors.

This page is the model of the other way, and of where it ends when things go wrong: the build goes in *beside* what production serves, traffic moves to it in steps, and at each step it is compared with the build it would replace, over the same minutes. It is built for one place only.

- **The lab lane's mock production**, and only on the local stand-in (`queue/production-fake.mjs`). It is asked for with `ROLLOUT=telemetry`. The cases are T52 to T61.
- **Not the public site.** The real production is one static site: every visitor gets the same files from one deployment, so there are no two builds to split traffic between. It keeps its verify step, and the main lane refuses `ROLLOUT=telemetry` outright.
- **Not the lab lane on GitHub.** `61-env-lab.yml` has one slot and is not changed here. The drain workflow does not pass `ROLLOUT` to the driver, so on GitHub the lab lane verifies as before. A driver that is asked for a rollout on a forge that cannot carry one out stops with an error before it moves anything: it does not verify the old way in its place (T52).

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
  Placed --> PutBack: no marker, or one for another commit (unknown)
  Verified --> Step: weight to the step's share
  Step --> Step: pass, so the next step
  Step --> Step: unknown, so the same minutes again, a bounded number of times
  Step --> Promoted: the last step passed
  Step --> PutBack: still unknown, or the provider cannot be read
  Step --> RolledBack: fail on the error rate
  Step --> SetAside: fail on the business metric alone
  Promoted --> Landed: production serves it alone, then main, the tag and the log move
  RolledBack --> Ejected: split, or ejected without a retry
  SetAside --> Held: split, or that one change out under its own label, and the queue goes on
  SetAside --> Halted: only with ROLLOUT_HOLD=halt
  PutBack --> Queued: the run ends, nobody is blamed
  RolledBack --> ForwardOnly: a migration with no down was applied
  PutBack --> InDoubt: the way back could not be carried out
```

## 2. Three values

The analysis answers the way everything else in the queue answers ([`queue-model.md`](queue-model.md), section 13; `queue/failure.mjs`): **pass**, **fail** or **unknown**. Only a fail may cost a change anything.

| answer | when | what follows |
|---|---|---|
| pass | each slot has enough visits in the window, and the candidate is not worse | the next step, or promotion |
| fail, technical | the candidate's error rate is worse than the stable slot's over the same minutes | a production verdict: traffic back, the group split or the change ejected, no retry |
| fail, business | its error rate is not worse, and adoption requests per visit are | traffic back; the group split, or that one change **set aside** (section 5) |
| unknown | the provider could not be read; it has no visits for a slot; too few; or the difference is between "not worse" and "worse" | all but the first are given the step's minutes again, `ROLLOUT_EXTENDS` times. Still unknown: **nothing is promoted and nobody is blamed.** Traffic goes back, the run ends as the platform's (`infra`), the change keeps its label and its place |

Unknown is not a quiet pass: missing data never promotes. It is not a quiet fail either: telemetry that is absent ejects nobody and sets nobody aside. A run that ends on it counts toward `INFRA_LIMIT`, as any run that ends for the platform does, so three in a row halt the queue for a person. It does not count toward the circuit breaker (section 6).

## 3. The rules

Each rule names the case that tests it and the mutation of the code that the case must catch (`queue/selftest.mjs` plants each one). The last column gives rows of a table of deployment contracts read on 2026-12-24 from the documentation of the forge, of cloud deployment services, of rollout controllers, of a canary judge and of guardrail platforms. That table is research kept outside this repository; only rows marked there as pages read that day are relied on, and they were not read again for this page.

| | rule | case; planted mutation | rows |
|---|---|---|---|
| R1 | A rollout is a schedule: a weight, then a wait, then the next weight. | T52 | 5, 10, 11, 12 |
| R2 | The candidate is compared with the stable slot **over the same minutes**. Not with a fixed threshold, and not with history: if the platform is having a bad hour, both slots are having it. | T52 step 2; `rollout-absolute-threshold` | 12, 13, 15 |
| R3 | The answer is pass, fail or unknown, and only a fail costs a change anything. | T53, T54; `rollout-fail-on-unknown` | 11, 13 |
| R4 | **Missing data never promotes, and never blames.** No visits recorded for a slot is its own answer, and each slot needs a minimum number of visits before anything is said. | T54; `rollout-promote-on-no-data` | 7, 13, 15 |
| R5 | A wait needs data points, not only minutes. A step whose answer is unknown is given its minutes again, `ROLLOUT_EXTENDS` times, and then the run ends. Every wait has an end. | T54 steps 3 and 4; `rollout-no-extension-limit` | 15 |
| R6 | A worse error rate is a verdict on the change: traffic goes back and the change is ejected, without a retry. A worse business metric alone sets the one change aside for a person, and the queue goes on. | T55, T56; `rollout-hold-halts` | 15 |
| R7 | The deployment marker carries the commit. The window that is judged starts at the marker plus a warm-up. With no marker for the candidate, or one that names another commit, there is nothing to judge: no traffic is moved and no telemetry is read. | T57; `rollout-skip-marker` | 13, 14 |
| R8 | Verification traffic is synthetic. It is labelled where it is sent, reported apart, and kept out of both rates, so the candidate is not judged on the pipeline's own probes. | **T58**; `rollout-count-probes` | this model's own |
| R9 | A telemetry provider that cannot be read is asked again a bounded number of times (`ASK_RETRIES`). After that its answer is unknown. | T53 | 7 |
| R10 | A rollback is a step of its own, with its own record and its own duration. It can fail, and it can fail to start; then production is in doubt and the log says so. | T55, T59 | 4, 7, 9, 10 |
| R11 | The way back is quick only while the stable slot still holds the build, and then the quick way is the one taken. Once the candidate was promoted, going back is a deployment like any other. | T55, T59 step 3; `rollout-always-redeploy` | 7, 8 |
| R12 | A rollback restores what is served. It does not restore data: what visitors wrote while the candidate had traffic stays written. | T60 step 1 | 7, 16 |
| R13 | A migration with no down removes the way back. The queue says so by name and stops; it does not move traffic back in front of a schema the old build cannot use, and it records nothing as rolled back. | T60 step 3; `rollout-pretend-rollback` | 16 |
| R14 | Toward the circuit breaker a rollback counts nothing, an unknown counts nothing, and a change taken out on a telemetry fail counts once. | T61; `rollout-held-not-counted` | this queue's own |

Keying the window to the marker (R7) is this model's choice: no page in that table does it that way.

### The pipeline's own probes (T58)

This is the rule most easily got wrong without anyone noticing, so it has a case of its own.

The pipeline verifies a candidate by sending it requests: before any visitor is sent to it, and again at every step. Those requests arrive at the candidate only. They visit and never adopt. If the telemetry provider counts them as visitors, the candidate's adoption rate falls for a reason that has nothing to do with the change, and the candidate is judged on the pipeline's own traffic.

So the verification carries a label from where it is sent to where it is counted, the provider reports labelled traffic apart, and the analysis reads only organic traffic. T58 lands a clean change with the label in place. Then it drops the label somewhere on the way and queues a second change that is as clean as the first: the probes are counted as visitors, adoption requests per visit read lower on the candidate than on the stable slot, and the change is set aside on the business metric. Nothing about the change differs between the two halves of the case. The mutation `rollout-count-probes` does the same from inside the analysis, and T58 must catch it.

## 4. What ends where

The classes are the queue's own: a verdict on the **change** (a fail), or the platform (**infra**, an answer that is unknown).

| planted | answer; class | what the driver does | final state | case |
|---|---|---|---|---|
| the telemetry provider cannot be read | unknown; infra, `telemetry-unavailable` | asks again, `ASK_RETRIES` times; moves traffic back; ends the run | **not promoted, nobody blamed, run ended (`infra`), the change still queued** | T53 |
| it fails once and then answers | pass | asks again | landed | T53 |
| the provider answers with nothing for the candidate | unknown; infra, `telemetry-inconclusive` | gives the step its minutes again twice; moves traffic back; ends the run | not promoted, nobody blamed, run ended, still queued; lands at the next run once the data is there | T54 |
| too few visits, then enough | unknown, then pass | extends the step until each slot has `ROLLOUT_MIN_SAMPLE` visits | landed, after its extensions | T54 |
| too few visits, and the extensions run out | unknown; infra, `telemetry-inconclusive` | moves traffic back; ends the run | run ended, still queued | T54 |
| the candidate is worse on errors | fail; change | rolls back the quick way; then the queue's path for a production verdict | **ejected** (`production`; in a group: split, and only the one that does it), no retry; production on the tag | T55 |
| the candidate is worse on the business metric only | fail; change | rolls back; sets that one change aside | **set aside** (`held`, label `queue:held`); the queue goes on, and what was behind it lands | T56 |
| the same, with `ROLLOUT_HOLD=halt` | fail | rolls back; halts | **halted (`rollout-held`)**, the change still queued, everything behind it waiting | T56 |
| no marker for the candidate | unknown; infra, `marker-missing` | drops the candidate; ends the run | nothing judged; run ended, still queued | T57 |
| the marker names another commit | unknown; infra, `deploy-unconfirmed` | the same | the same | T57 |
| the label on verification traffic is lost | fail, on traffic that was the pipeline's own | rolls back; sets the change aside | **set aside**, for a change as clean as the one that landed just before it | T58 |
| the rollback step cannot be carried out | infra, at `rollback` | asks the router again, `ASK_RETRIES` times; records nothing as rolled back, and no verdict; ends the run | **production in doubt, and the log says so**; the next run puts it back, the quick way, and the change gets its verdict again | T59 |
| a rollback after the stable slot is gone | (a member changed after promotion) | deploys the tag's commit again | rolled back by a deployment (`how: deploy`, eight minutes of the stand-in's clock against one); the rest lands | T59 |
| a migration with no down, then a failing candidate | fail; and no way back | does not move traffic; halts | **halted (`roll-forward-only`)**: traffic where it was, the migration applied, nothing recorded as rolled back, the change not ejected | T60 |
| telemetry unknown, three runs in a row | unknown, three times | three rollbacks, no ejection | the breaker untouched; the next three changes go as one group | T61 |
| two changes worse on the business metric | fail, twice | two set aside | the breaker counts two, and none of the rollbacks | T61 |

## 5. Set aside, or halt: what each costs

When the only thing wrong is the business metric, the verdict is a real one (something was read, about both slots, that said worse), and it is the kind a gate should not act on alone: a business metric moves for reasons that are not the change, and each guardrail that can take a change out by itself adds false alarms. So a person decides. There are two ways to wait for that person, and `ROLLOUT_HOLD` picks one.

| | `aside` (the default) | `halt` |
|---|---|---|
| the change | out of the queue: the `queue` label comes off, `queue:held` goes on, and a comment says what was seen | still in the queue, with its label and its place; it is told nothing |
| the queue | goes on in the same run | stopped: halt `rollout-held` |
| who is blocked | nobody | every change in the lane, queued now or later, until the halt is cleared |
| what lands behind it | everything that was behind it, in order, as if it had not been there. If one of those was written on top of it, that one is refused as stacked, as always | nothing |
| what it takes to continue | a person adds `queue` to the change again. It is then rolled out again **from the start**, against what production serves by then, which includes whatever landed behind it. The label that set it aside comes off at admission. Nothing else has to be cleared | someone with the lane's clear permission (`QUEUE_LAB_CLEAR_PERMISSION`, `write` unless set) clears the halt with a reason. If the change is to stay out, they take `queue` off it first; if not, the queue rolls it out again from the start |
| in the log | `rolled-back` (`held`), then `ejected` (`held`, `by: telemetry`) | `rolled-back` (`held`), then `halt` (`rollout-held`) |
| toward the breaker | one | nothing |
| what can go wrong | a change that is fine is put out of the queue by a metric that moved for another reason, and waits for a person while later changes pass it | one change's business metric stops everybody, for as long as a person takes to look |

A group that gets the answer is split first, as a group that fails anywhere is, and each half is rolled out again: the answer is about a build, and only a build of one change says which change it is about.

Being set aside is not being ejected for a failed gate, and the label and the comment are different so that nobody reads one as the other. It is counted as a verdict all the same.

## 6. In the queue's terms

A rollout replaces one step of a group's path, the one the queue model calls `InProduction` (C9): "deploy that build and verify it". Everything before and after is unchanged: admission, the group commit, staging, the three looks, the landing push, the update log.

- **The log.** No new kinds of record, so recovery reads the log as it did. A landing's `landed` record carries `rollout`: the marker, where the window started, and for each step the weight, the answer and the counts it was decided on. A `rolled-back` record carries `how` (`shift` or `deploy`), `took_minutes`, `migrations_down`, `data: not restored`, and, when a rollout was stopped, what was seen. One new reason for an `ejected` record: `held`.
- **The breaker** counts changes taken out for a verdict, once each, as it does everywhere: an ejection after a fail on the error rate (`production`) is one, and so is a change set aside after a fail on the business metric (`held`). A rollback counts nothing, whatever it was made for. An unknown takes nobody out, so there is nothing of it to count (T61). The breaker never halts the queue: tripped, it means groups of one and the risk tier raised.
- **Blame.** `held` is on the list of reasons that need an answer that is a fail (`BLAME`, in `queue/driver.mjs`), and `test/queue-blame.test.mjs` holds the one place it is used against the answer it stands on.
- **The intent record** is written before the candidate is placed, as before any deploy. A run that dies in the middle of a rollout leaves it, and the next run's recovery puts production back by whichever way is open.
- **Where failures are planted.** The rollout's calls (placing a candidate, the markers, the probe, the weight, the telemetry, promotion, abandoning) exist on the stand-in only, because the real adapter's productions cannot roll out. They are still in two layers, as the rest of the stand-in is: a raw call that fails in the terms of what is being talked to (an HTTP status from a router or a provider), and above it the reading of that failure. A planted failure is planted in the raw call. The conformance case (T50) has nothing to compare for them and says so.
- **`reset`** does not roll out. It deploys its commit whole, as before.

| variable | default | |
|---|---|---|
| `ROLLOUT` | `verify` | `telemetry`: a rollout, in a lane whose production can hold two builds. Refused for the main lane |
| `ROLLOUT_STEPS` | `10:10,50:10` | weight and minutes of each step; weights rise and stay below 100 |
| `ROLLOUT_HOLD` | `aside` | what a fail on the business metric alone does: `aside`, or `halt` (section 5) |
| `ROLLOUT_WARMUP_MINUTES` | 2 | minutes after the marker that are not judged |
| `ROLLOUT_MIN_SAMPLE` | 200 | organic visits each slot must have in the window |
| `ROLLOUT_EXTENDS` | 2 | how many times a step whose answer is unknown is given its minutes again |
| `ROLLOUT_FAIL_Z`, `ROLLOUT_MARGIN_Z` | 3, 2 | how many standard errors apart the two error rates must be for a fail, and for "more than chance explains easily", which is unknown |

The stand-in's telemetry is generated from a seed and from what a tree contains (`plant/errors-ID`, `plant/adoptions-ID`, `plant/migration-ID`); what the provider and the router do wrong is rigged on the production (`queue/production-fake.mjs`) or planted on the forge.

## 7. Beside an external signal that decides a deployment

GitHub's own shape for "something outside the workflow decides whether a deployment goes ahead" is a custom deployment protection rule ([`queue-model.md`](queue-model.md), section 14, quotes its documentation). An app is sent a webhook when a job reaches an environment, and answers approved or rejected for that run. Silence fails the job after a deadline.

| | the protection rule | the analysis step here |
|---|---|---|
| when it is asked | before the job that deploys | after the candidate is placed, at every step of the schedule |
| who answers | an app: a second identity | the driver, from telemetry it reads itself |
| answers | approved, rejected | pass, fail, unknown |
| no answer | the job fails after the deadline | unknown: never promotes, never blames, the run ends |
| what it can stop | a deployment from starting | a rollout from going further; it also has to undo what was started |
| what it cannot do | roll anything back: the forge has no rollback | restore data |

They are the same decision at different moments. A rule that gates the *start* has nothing to undo; an analysis in the *middle* always has. The rule has two answers and a deadline, so "nobody could say" becomes a failed job. Here it is its own value, and costs no change anything.

Is a mock of the rule worth having in the lab lane? For one thing only: showing that a gate outside the workflow, under its own identity, can stop a promotion the workflow would make by itself. The decision logic would be this page's. It needs an app, which is a new identity in the repository and so the owner's decision. Not built, and not proposed beyond this paragraph.

## 8. What this does not show

- **Nothing here has run on GitHub.** The cases run against the stand-in. The lab lane's workflow has one slot.
- **The generator is not a model of noise.** It rounds the expected count by a seeded draw, so a healthy candidate reads as healthy every time. The arithmetic is tested separately with numbers written by hand (`test/queue-rollout.test.mjs`). How often a real, noisy metric would set a clean change aside is not measured here, and it is the number that decides whether a guardrail is worth having.
- **One look a step is not a sequential test.** The thresholds are settings for that reason. More steps mean more looks, and more looks mean more false verdicts at the same threshold.
- **Nothing is watched after promotion.** A fault that shows slowly, after the last step, lands. This is the same limit the deployment services in the table have: alarms are watched during the deployment and its wait, not afterwards.
- **A change that keeps coming back unknown is not found.** A change whose candidate never gets enough visits, or always sits between "not worse" and "worse", ends run after run for the platform, and at `INFRA_LIMIT` the queue halts for a person. Nothing here asks the platform a question with no change in it, the way a control run does for a staging run that gives no verdict.
- **A rollout controller in wide use pauses at the weight it had reached** when its analysis cannot say. Here traffic always goes back first: with one production and one queue, a paused rollout would leave some visitors on a build nobody has passed. Guardrail platforms differ on what "cannot say" does: one ships, another rolls back.
- **A rollback does not undo a migration that has no down, a script's side effects, or anything written.** The model stops at naming the state (`roll-forward-only`). What a person does next, a fix deployed forward or a decision that the candidate stays, is outside the queue.
- **Where a contract migration belongs is not modelled.** Here every migration is applied when the candidate is placed, which is the order that removes the way back at once. Applying the contract step only after promotion would keep the way back open during the rollout and remove it afterwards. The research this model was drawn from states the same rule for a simulator of the queue (a contract migration removes the rollback edge, and only roll-forward remains); it is cited as a comparison, and nothing of a simulator is implemented or run here.
- **The forge has no rollback.** Running a workflow again runs the same commit. The two ways back, and their records, are this queue's own contract.
- **No switch at run time.** A flag that turns a behaviour off without a deployment is a third way back, and is not here.
- **One database, one business metric, one technical metric.** Each further guardrail multiplies the chance that one of them fires by accident.
- **Verification traffic is kept out of both rates.** Whether probe failures should count against the candidate's error rate is a choice; here the probe has its own question (does it serve this commit) and its own verdict.

## 9. Open questions

1. Is `aside` the right default for a fail on the business metric alone? Section 5 has what each choice costs.
2. Should a change that carries a `contract` migration be admitted to a rollout at all, or be the owner's to land?
3. What would `61-env-lab.yml` need for this to run on GitHub: modes for placing a candidate, setting the weight, promoting and abandoning; a record of markers; and a source of telemetry that is more than its own run's log. None of it is built.
