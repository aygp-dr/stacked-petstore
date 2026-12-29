# A rollout judged on telemetry, as a model

In the queue ([`queue-model.md`](queue-model.md)) a group that passed staging is deployed to production whole, and production is then asked what it serves. That is a verification: it says the build arrived. It says nothing about how the build behaves under visitors.

This page is the model of the other way, and of where it ends when things go wrong: the build goes in *beside* what production serves, traffic moves to it in steps, and at each step it is compared with the build it would replace. It is built for one place only.

- **The lab lane's mock production**, and only on the local stand-in (`queue/production-fake.mjs`). It is asked for with `ROLLOUT=telemetry`. The cases are T56 to T75 and T90 to T106.
- **Not the public site.** The real production is one static site: every visitor gets the same files from one deployment, so there are no two builds to split traffic between. It keeps its verify step, and the main lane refuses `ROLLOUT=telemetry` outright.
- **Not the lab lane on GitHub.** `61-env-lab.yml` has one slot and is not changed here. The drain workflow does not pass `ROLLOUT` to the driver, so on GitHub the lab lane verifies as before. A driver that is asked for a rollout on a forge that cannot carry one out stops with an error before it moves anything: it does not verify the old way in its place (T56).

The rollout is what the lab lane carries, not a gate of this repository: nothing here claims the public site is rolled out this way.

## 1. The pieces

| piece | what it is here |
|---|---|
| slots | `stable`, the commit that takes the traffic, and `candidate`, a second build beside it or none |
| weight | the share of visits, in percent, that go to the candidate |
| schedule | steps of a weight and a wait: `ROLLOUT_STEPS`, `10:10,50:10` unless set. Promotion (all of it) follows the last step |
| marker | written when a build goes into a slot: the slot, the commit, the minute, and for a candidate the run that placed it. It is what ties telemetry to a commit |
| telemetry | per slot, since a minute: visits, errors, adoption requests. Organic traffic and labelled verification traffic are reported apart |
| the error rate | errors per visit. The one technical measure here: there is no latency, no saturation |
| the business metric | adoption requests per visit |
| verification traffic | what the pipeline itself sends to the candidate to ask "do you serve this commit". It carries a label from where it is sent to where it is counted |
| migrations | declared in a change's own tree, one file each (`ROLLOUT_MIGRATIONS`, `plant/migration-ID` unless set): `{"kind": "expand"}` has a down; anything else has none. Applied to the one database both slots share, when a build that declares them goes into a slot |

```mermaid
stateDiagram-v2
  direction LR
  [*] --> Refused: it carries a migration with no down, or is a commit set aside before and unchanged
  [*] --> Placed: the validated build into the candidate slot, no traffic
  Placed --> Verified: a marker names its commit, and it answers verification with it
  Placed --> PutBack: no marker, one for another commit, or nobody answers (unknown)
  Verified --> Step: weight to the step's share
  Step --> Step: pass, so the next step
  Step --> Step: unknown, so the same minutes again, a bounded number of times
  Step --> Promoted: the last step passed
  Step --> PutBack: still unknown, a throw, a stop, or too long by the clock
  [*] --> Queued: told to stop before anything was placed
  Step --> RolledBack: fail on the error rate
  Step --> SetAside: fail on the business metric alone
  Promoted --> Landed: production serves it alone, then main, the tag and the log move
  RolledBack --> Ejected: split, or ejected without a retry
  SetAside --> Held: split, then that one change out under its own label, and the queue goes on
  SetAside --> Halted: split, then halt for that one change, only with ROLLOUT_HOLD=halt
  PutBack --> Queued: the run ends, nobody is blamed
  PutBack --> InDoubt: the way back could not be carried out
```

## 2. Three values

The analysis answers the way everything else in the queue answers ([`queue-model.md`](queue-model.md), section 13; `queue/failure.mjs`): **pass**, **fail** or **unknown**. Only a fail may cost a change anything.

| answer | when | what follows |
|---|---|---|
| pass | each slot's counts can be read and are enough, the stable slot is itself healthy, and the candidate is not worse | the next step, or promotion |
| fail, on the error rate | the candidate's error rate is higher than the stable slot's by more than chance explains (`ROLLOUT_FAIL_Z`) and by more than `ROLLOUT_MIN_EFFECT` | a production verdict: traffic back, the group split or the change ejected, no retry |
| fail, on the business metric | its error rate is not worse, and adoption requests per visit are lower (`ROLLOUT_BUSINESS_Z`) | traffic back; the group split, then that one change **set aside** (section 5) |
| unknown | the provider could not be read; its answer cannot be used; it has no visits for a slot, or too few; the stable slot is itself unhealthy; its counts have not grown since the last look; verification was sent and the provider counts none of it apart; or the error rates are between "not worse" and "worse" | all but the first are given the step's minutes again, `ROLLOUT_EXTENDS` times. Still unknown: **nothing is promoted and nobody is blamed.** Traffic goes back, the run ends as the platform's (`infra`), the change keeps its label and its place |

Four things about how an answer is reached:

- **It is read before it is believed.** Each slot's visits, errors and adoption requests must be whole numbers, none negative, none too large to be exact (above 2^53 a count is no longer the number it says it is), errors and adoptions no more than visits. A count that is missing is not zero. Anything else, on either slot, is unknown (`malformed`). Before this rule a stable slot with no error count got a healthy candidate ejected, and a failing candidate with no error count passed.
- **There is a floor under the comparison.** It is relative, and a relative comparison against a broken thing says nothing: every visit failing on both slots is "the same". With the stable slot answering more than `ROLLOUT_STABLE_CEILING` of its visits with an error, the answer is unknown (`stable-unhealthy`), whatever the candidate does.
- **The window is cumulative.** A step is judged on every minute since the marker plus the warm-up, not on its own minutes alone, and both slots are read over that same window. The first step is the thinnest, and this puts every visit so far behind each answer. The cost: a fault that shows only at the higher weight is diluted by the minutes before it.
- **It cannot throw.** `analyse()` gives one of the three values for any input (a property test hands it four thousand answers of no particular shape), and for anything thrown inside it, a thrown `null` included, because the driver has traffic split while it asks.

Unknown is not a quiet pass: missing data never promotes. It is not a quiet fail either: telemetry that is absent ejects nobody and sets nobody aside. A run that ends on it counts toward `INFRA_LIMIT`, as any run that ends for the platform does, so three in a row halt the queue for a person. It does not count toward the circuit breaker (section 6).

## 3. The rules

Each rule names the case that tests it and the mutation of the code that the case must catch (`queue/selftest.mjs` plants each one). The rules were drawn from the published contracts of the forge, of cloud deployment services, of rollout controllers and of guardrail platforms, as read on 2026-12-24; that reading is not in this repository, and where a rule is this model's own it says so.

| | rule | case; planted mutation |
|---|---|---|
| R1 | A rollout is a schedule: a weight, then a wait, then the next weight. | T56 |
| R2 | The candidate is compared with the stable slot over the same window. Not with a fixed threshold alone, and not with history: if the platform is having a bad hour, both slots are having it. | T56 step 2; `rollout-absolute-threshold` |
| R3 | The answer is pass, fail or unknown, and only a fail costs a change anything. | T57, T58; `rollout-fail-on-unknown` |
| R4 | **Missing data never promotes, and never blames.** No visits for a slot is its own answer, and each slot needs a minimum number of visits before anything is said. An answer whose counts have not grown since the last look is missing data too: it says nothing about this step. The counts are compared with the last look only, not with the most ever seen: an answer that falls and then comes back to where it was is taken for new (defects that stand, section 8). | T58, T101; `rollout-promote-on-no-data`, `rollout-judge-stale` |
| R5 | A wait needs data points, not only minutes. A step whose answer is unknown is given its minutes again, `ROLLOUT_EXTENDS` times, and then the run ends. Every wait has an end. | T58; `rollout-no-extension-limit` |
| R6 | A worse error rate is a verdict on the change: ejected, no retry. A worse business metric alone sets the one change aside for a person, and the queue goes on. A group is split first, either way. | T59, T60; `rollout-hold-halts`, `rollout-halt-whole-group` |
| R7 | The deployment marker carries the commit, and the run that placed it. The window starts at the marker plus a warm-up. With no marker from this placement, or one that names another commit, there is nothing to judge; a marker an earlier run left for another candidate is not this one's. (Keying the window to the marker is this model's own choice.) | T61, T74; `rollout-skip-marker` |
| R8 | Verification traffic is synthetic. It is labelled where it is sent, reported apart, and kept out of both rates. The driver knows it sent it: if the provider counts none of it apart, the label was lost, the probes are among the visitors or nowhere, and the answer is unknown. That is asked of the whole window, so a label lost after one verification was counted apart is not noticed (defects that stand, section 8). (This model's own.) | **T62**, T103; `rollout-count-probes`, `rollout-trust-unlabelled` |
| R9 | A telemetry provider that cannot be read is asked again a bounded number of times. After that its answer is unknown. | T57 |
| R10 | A rollback is a step of its own, with its own record and duration. It can fail; then production is in doubt and the log says so. | T59, T63 |
| R11 | The way back is quick only while the stable slot still holds the build. Once the candidate was promoted, going back is a deployment. | T59, T63; `rollout-always-redeploy` |
| R12 | A rollback restores what is served, not data. A migration with a down is taken back out; what visitors wrote stays written. | T64 |
| R13 | **A change that carries a migration with no down is not rolled out.** A run that was asked for a rollout refuses it at admission, from its own tree, before staging. So nothing else that happens in a rollout (unreadable telemetry, a candidate that never took traffic, a member that moves after promotion) meets one. | T64, T74; `rollout-admit-contract` |
| R14 | If a slot holds such a migration all the same (a run that deploys whole knows nothing of migrations and can put one there; so can anything outside the queue), the way back from a rollout is refused by name, a reset is refused until the branch the lane follows carries it, and what the halt tells a person to do works. (It is noticed when the way back is asked for, not when the build is placed: section 8.) | T66, T96; `rollout-pretend-rollback`, `rollout-reset-over-migration` |
| R15 | Toward the circuit breaker a rollback counts nothing and an unknown counts nothing. A verdict counts each time it is given, as it does without a rollout: a head that fails a gate twice is two, in every lane. One thing is counted once however often: the same commit set aside on telemetry. | T65, T73, T94; `rollout-held-not-counted`, `rollout-count-records`, `breaker-count-changes` |
| R16 | An answer is read before it is believed, and there is a floor under the comparison (section 2). | T67; `rollout-trust-counts`, `rollout-no-floor` |
| R17 | Nothing that goes wrong mid-rollout leaves traffic split with nobody looking: a throw, a run told to stop, and a rollout longer than `ROLLOUT_MAX_MINUTES` each put traffic back and end the run recorded. A stop that arrives before anything is placed, during staging, places nothing. The way back is held to the same: what it throws that is not the platform's failure ends the run recorded, with production in doubt. Two thrown shapes still end the driver, and so does a way back that cannot move the traffic while the remote cannot be read (defects that stand, section 8). | T68, T95, T99; `rollout-throw-splits`, `rollout-no-deadline`, `rollout-ignore-cancel`, `rollout-stop-after-placing`, `rollout-rollback-may-throw` |
| R18 | Of what verification can come back with, only the build this run placed saying it is another commit is a verdict. Nobody answering, or the stable slot answering, is the platform's. | T69; `rollout-blame-probe` |
| R19 | Every call a rollout makes to production can fail before or after doing its work, and each time production is put back or the log says it is in doubt. (The one call it makes to the forge, who put a label there, is failed in T90.) | T70 |
| R20 | A production left split is put back the rollout's way whatever the next run was asked for. | T71; `rollout-flag-recovery` |
| R21 | The quick way back takes migrations out, so after a lost answer it is not asked again blind: the slots are read, and the record says what they show was taken down. | T72; `rollout-blind-retry` |
| R22 | **A commit that was set aside does not come back by its label alone.** It is known by the commit, not by the pull request's number, and in any run of the lane, asked for a rollout or not. It comes back as a new commit, or on a person's word: someone the forge can name who is not its author and not a bot. That word is for one stay in the queue and one answer. It is spent by the answer it buys, pass or fail; it stands through a run that ends for the platform; and it is gone when the change leaves the queue with `queue` taken off or an `ejected` record written, so that `queue` put back afterwards is refused as before. A pull request closed and opened again between two runs, with `queue` left on, does neither, and the word stands (defects that stand, section 8). | T73, T90, T92, T105; `rollout-readmit-held`, `rollout-held-by-number`, `rollout-held-rollout-only`, `rollout-override-spent-early`, `rollout-anyone-overrides`, `rollout-word-outlives-exit` |
| R23 | **The door asks about a rollout it did not start, and asks the slots itself.** A candidate in a slot that this run did not place is a production run that is going, at any weight, zero included. The forge is asked which production runs are going and may know nothing of slots, so the driver puts the question to the slots, in a run that rolls out and in one that does not. Nothing is admitted and nothing is placed or deployed over it (`production-busy`, the platform's). Recovery of an unfinished group does not touch it either: a candidate that is not that group's is left where it is, and nothing is recorded as rolled back. When that rollout has ended, what it left is judged as any drift is. | T75, T93, T104; `rollout-door-open`, `rollout-recover-any-candidate`, `rollout-door-asks-forge` |
| R24 | **There is no way round on `production-busy`.** A clear asks the slots, and is refused while a candidate is in one, with the candidate named and the step that removes it. The halt that `INFRA_LIMIT` runs in a row end in prints the same step, and following it as printed gets the lane out. | T91; `rollout-clear-blind` |
| R25 | Settings that are each allowed and together cannot be carried out are refused when a run starts, before anything is validated or placed: a step longer than the whole rollout may take, a warm-up as long as the first step. A setting given as an empty string is not given. | T96; `rollout-any-settings` |
| R26 | **The traffic goes back before the remote is asked anything, and a remote that cannot be read does not leave it split.** Before promotion the candidate sits beside the build that was there, and moving the traffic back needs nothing from git. So that is done first, on what the refs last read say the production tag names; then the remote is read. If it cannot be (a refused connection, or an answer in words git has no list for: a 429, a 403, a connection closed without a word), that is the platform's: the run ends unrecorded, the intent stands, and the next run's recovery writes down what it finds. The run says the traffic is back only when the router's answer and production's own both say so. When either says otherwise it calls production in doubt; when the slots cannot be read at all it says neither (defects that stand, section 8). | T97, T98, T100, T106; `rollout-doubt-leaves-split`, `git-words-on-a-list`, `rollout-remote-first`, `rollout-says-back-unverified` |
| R27 | **A run that was not asked for a rollout deploys whole and goes back whole, as the queue does without any of this.** The question of migrations is a rollout's: it is asked when the run rolls out or a candidate sits in a slot, and not on the way back from a whole deploy. | T102; `rollout-guard-whole-deploy` |

### The pipeline's own probes (T62, T103)

This is the rule most easily got wrong without anyone noticing, so it has cases of its own.

The pipeline verifies a candidate by sending it requests: before any visitor is sent to it, and again at every step. Those requests arrive at the candidate only. They visit and never adopt. If the telemetry provider counts them as visitors, the candidate's adoption rate falls for a reason that has nothing to do with the change, and the candidate is judged on the pipeline's own traffic.

So the verification carries a label from where it is sent to where it is counted, the provider reports labelled traffic apart, and the analysis reads only organic traffic. And the driver knows that it sent verification inside the window: an answer in which none is counted apart is not believed. T62 shows it:

1. With the label, and five thousand requests a verification (several times the visitors): the candidate is judged on exactly its visitors, 900 and then 5900, and lands.
2. Without the label, and ten requests a verification: the counts are wrong by exactly the probes (910), nothing is counted apart, and the answer is unknown. Nothing is promoted and nobody is blamed.
3. Without the label, and four hundred: the same unknown. The change is not set aside. (The label is missing from the first verification on. Lost later, it is not noticed: section 8.)
4. The label arrives again, and the change lands on its visitors.

Until 2026-12-27 the second landed, judged on visitors who were not there, and the third set a clean change aside on the business metric and counted it toward the breaker. The answer already carried what makes it an unknown (probes sent, none counted apart); nothing read it.

The mutation `rollout-count-probes` counts labelled probes from inside the analysis, and T62 must catch it. `rollout-trust-unlabelled` believes the rates with no labelled count, and T103 must catch it.

## 4. What ends where

The classes are the queue's own: a verdict on the **change** (a fail), or the platform (**infra**, an answer that is unknown).

| planted | answer; class | final state | case |
|---|---|---|---|
| the telemetry provider cannot be read | unknown; infra, `telemetry-unavailable` | asked again, bounded; **not promoted, nobody blamed, traffic back, run ended, the change still queued** | T57 |
| it fails once and then answers | pass | landed | T57 |
| the provider has nothing for the candidate | unknown; infra, `telemetry-inconclusive` | step extended twice; run ended, still queued; lands at the next run once the data is there | T58 |
| too few visits | unknown, then pass; or unknown | extended until each slot has `ROLLOUT_MIN_SAMPLE`; if the extensions run out, run ended, still queued | T58 |
| a count is missing, is not a number, or cannot be (either slot) | unknown; infra | the same: not promoted, nobody blamed | T67 |
| the stable slot is itself failing (100% against 100%; 60% against 100%) | unknown; infra | the same | T67 |
| the candidate is worse on errors | fail; change | rolled back the quick way; **ejected** (`production`; in a group, split, and only the one that does it), no retry | T59 |
| the candidate is worse on the business metric only | fail; change | the group split; that one change **set aside** (`held`, `queue:held`); the queue goes on | T60 |
| the same, with `ROLLOUT_HOLD=halt` | fail | the group split; **halted (`rollout-held`)** for that one change, which stays queued | T60 |
| a commit that was set aside comes back unchanged: by `queue` alone, in another pull request, or in a run not asked for a rollout | (the verdict in the log) | **refused at admission** (`held-unchanged`): not staged, no visitor sent to it, not landed whole | T73, T92 |
| the same, with `queue:rollout-again` put there by a person; by its author; by a bot | | rolled out again as it is, logged with who; refused; refused | T73, T90 |
| the rollout a person's word bought ends for the platform | unknown; infra | the word stands: the next run rolls it out again and asks nobody. Spent once that rollout has an answer | T90 |
| a new commit | | rolled out with nobody's word | T73, T92 |
| no marker for the candidate, or one for another commit | unknown; infra, `marker-missing`, `deploy-unconfirmed` | nothing judged: no traffic moved, no telemetry read; run ended, still queued | T61 |
| verification is answered by nobody, or by the stable slot | unknown; infra, `deploy-unconfirmed` | traffic back, nobody blamed | T69 |
| the build this run placed says it is another commit | fail; change | ejected (`production`) | T69 |
| the label on verification traffic is lost from the start, with few probes or many | unknown; infra, `telemetry-inconclusive` | **not promoted, not set aside**, the breaker untouched; still queued; lands once the label arrives | T62, T103 |
| the provider repeats its last answer while the candidate goes bad at the next step | unknown; infra, `telemetry-inconclusive` | the step is not passed on the counts of the one before it; still queued; its verdict once the provider says something new | T101 |
| something throws mid-rollout; the run is told to stop; the rollout takes too long | infra, `unclassified`, `run-cancelled`, `rollout-timeout` | traffic back, nobody blamed, run ended recorded | T68 |
| the run is told to stop while staging is running | infra, `run-cancelled` | nothing placed, no migration applied, no intent written; still queued | T95 |
| the git remote cannot be reached when the rollout has to go back | infra, `remote-unreachable`, unrecorded | traffic back on the stable build, the candidate's migration out; the intent stands; the next run recovers, and the change is rolled out again | T97 |
| the git remote answers in words git has no list for (HTTP 429; a connection closed without a word) when the rollout has to go back | infra, `remote-unreachable`, unrecorded | the driver does not die; traffic back; the intent stands; the next run recovers | T98 |
| the same remote, refusing every connection, with the waits between tries as long as they are | | the traffic was back before the remote was first asked | T100 |
| the remote out of reach, and the way back did not verify | infra, unrecorded | the run says production is in doubt, not that the traffic is back; the next run puts it back | T106 |
| something that is not a platform error is thrown on the way back; the slots are answered with no word of the schema | infra, `unclassified`, at `rollback`; (none) | the run ends recorded with production in doubt, and the next run puts it back; the traffic is moved back | T99 |
| a run with no rollout, whose group carries a migration with no down, has to go back (production unreadable after the deploy; a member moved) | as without a rollout | rolled back by a deployment; nothing halts | T102 |
| a candidate sits in a slot, and the forge lists production runs only | unknown; infra, `production-busy` | the driver's own question shuts the door, with a rollout asked for or not | T104 |
| a person's word is given, and the change leaves the queue before any answer (label taken off during staging; a red check) | | `queue` alone afterwards is refused (`held-unchanged`) | T105 |
| a streak of ejections on evidence halts the queue (`evidence-streak`) | | that is all staging: no candidate was placed, and the traffic is where it was | T97 |
| each call fails, before or after doing its work: placing, markers, probe, weight, promotion, the read after promotion | infra | production back on the stable slot, alone; the next run lands the change | T70 |
| the slots cannot be read on the way back, or the way back cannot be carried out | infra, at `rollback` | **production in doubt, and the log says so**; the next run puts it back and lands the change | T63, T70 |
| the same, and the next run is not asked for a rollout | | put back the quick way, its migration taken out; not deployed whole over | T71 |
| the way back does its work and its answer is lost | | the slots are read; rolled back, with what was taken down on record; asked once | T72 |
| a rollback after the stable slot is gone | (a member changed after promotion) | rolled back by a deployment: its own record, eight minutes of the stand-in's clock against one | T63 |
| a change carries a migration with no down, or one whose declaration cannot be read | (what the change is) | **refused at admission** (`contract-migration`, `queue:needs-owner`), told what a person does; never staged; the queue goes on | T64 |
| the same, with telemetry unreadable, with no marker, or with a member that moves after promotion | | each ends as what it is (`telemetry-unavailable`, `marker-missing`, rolled back by a deployment); nothing halts | T74 |
| a candidate this run did not place is in a slot, with traffic or with none | unknown; infra | nothing admitted, nothing placed over it (`production-busy`); once it is abandoned the queue goes on, and if it was promoted the lane halts for drift | T75 |
| the same, found by the recovery of an unfinished group | unknown; infra, `production-busy` | left where it is; nothing recorded as rolled back; the intent stands until that rollout ends | T93 |
| a candidate stays in a slot run after run (it cannot be taken out; or it is somebody else's) | infra, three times | **halted (`infra`)** at the default limit, with the step that removes it printed; a clear on its own is refused and says the same; the steps as printed get the lane out | T91 |
| a step longer than the rollout may take; a warm-up as long as the first step | | refused when the run starts; nothing validated, nothing placed | T96 |
| a slot holds such a migration all the same | | **halted (`roll-forward-only`)**; a reset refused; the printed instruction followed to the end | T66 |
| such a migration was landed by hand, and the lane is to be reset | | refused until the branch the lane follows carries the migration; then it goes through | T96 |
| telemetry unknown three runs in a row; two changes set aside; one commit set aside twice; one head failing a gate twice | | the breaker: untouched; two; one; two | T65, T73, T94 |

## 5. Set aside, or halt: what each costs

When the only thing wrong is the business metric, the verdict is a real one (something was read, about both slots, that said worse), and it is the kind a gate should not act on alone: a business metric moves for reasons that are not the change, and each guardrail that can take a change out by itself adds false alarms. So a person decides. There are two ways to wait for that person, and `ROLLOUT_HOLD` picks one.

| | `aside` (the default) | `halt` |
|---|---|---|
| a group | split first, each half rolled out again, until the answer is about one change | the same |
| the change | out of the queue: the `queue` label comes off, `queue:held` goes on, and a comment says what was seen | still in the queue, with its label and its place; it is told nothing |
| the queue | goes on in the same run | stopped: halt `rollout-held`, naming that change |
| who is blocked | nobody | every change in the lane, queued now or later, until the halt is cleared |
| what lands behind it | everything that was behind it, in order, as if it had not been there. If one of those was written on top of it, that one is refused as stacked, as always | nothing |
| what it takes to continue | a **new commit**: the author pushes, and `queue` goes back on. Or, for the commit as it is, a **person's word**: the label `queue:rollout-again` beside `queue`, put there by someone the forge can name who is not the change's author and not a bot. It is written to the log with who. It is for one stay in the queue: spent when the rollout it bought has an answer and not before, and gone if the change leaves the queue any other way first. `queue` alone on an unchanged commit is refused at admission (`held-unchanged`), in the same pull request or another, and in a run that was not asked for a rollout too. The comment the change gets says all of this, and T92 does what it says. Either way it is rolled out from the start, against what production serves by then | someone with the lane's clear permission (`QUEUE_LAB_CLEAR_PERMISSION`, `write` unless set) clears the halt with a reason. If the change is to stay out, they take `queue` off it first; if not, the queue rolls it out again from the start |
| in the log | `rolled-back` (`held`), then `ejected` (`held`, `by: telemetry`); later `ejected` (`held-unchanged`) or `override` | `rolled-back` (`held`), then `halt` (`rollout-held`) |
| toward the breaker | one for the commit, however many times it is set aside | nothing |
| what visitors pay | the dull build gets its share of visitors once for every rollout it is in: once for the group, and once more for each half it is in while the group is split, so about one more time for each doubling of the group. And once more each time a person asks for it to be rolled out again | the same for the split; nothing afterwards until the halt is cleared |
| what can go wrong | a change that is fine is put out of the queue by a metric that moved for another reason, and waits for a person while later changes pass it | one change's business metric stops everybody, for as long as a person takes to look |

Being set aside is not being ejected for a failed gate, and the label and the comment are different so that nobody reads one as the other. It is counted as a verdict all the same.

## 6. In the queue's terms

A rollout replaces one step of a group's path, the one the queue model calls `InProduction` (C9): "deploy that build and verify it". Everything before and after is unchanged: the group commit, staging, the three looks, the landing push, the update log. **What a run that was not asked for a rollout does differently from the queue without any of this, in the lab lane:** it refuses a commit a rollout set aside (`held-unchanged`, read from the log); its door, its clear and its recovery ask production's slots, so that a candidate somebody left there is not deployed over, cleared over, or dropped as its own; and a production a rollout left split is put back the rollout's way. Everything else is as it was, the way back from its own whole deploy included (T102). In the main lane, whose production has no slots and whose log has no `held` record, nothing differs.

Admission gains two refusals. `contract-migration` is made by a run that was asked for a rollout, and by no other: a run that deploys whole has no candidate beside the build to go back to. `held-unchanged` is made by any run, because it is read from the log: a commit a rollout set aside is not landed whole by the next run that happens not to roll out. A lane whose log has no `held` record (the main lane's never has) admits exactly as before.

- **The log.** One new kind of record, `override` (who asked for a held commit to be rolled out again, and of which record). It is the word itself: admission reads it back, and it stands until an `ejected` record for that commit (`held` or `production`) follows it, or the commit lands. Otherwise recovery reads the log as it did. A landing's `landed` record carries `rollout`: the marker, where the window started, and for each step the weight, the answer and the counts it was decided on. A `rolled-back` record carries `how` (`shift` or `deploy`), `took_minutes`, `migrations_down`, `data: not restored`, and, when a rollout was stopped, what was seen. Three new reasons for an `ejected` record: `held`, `held-unchanged`, `contract-migration`.
- **The breaker** counts what it counted before, the same way: one for each ejection on a failed gate (`failed`) or a production verdict (`production`), each time one is given. A rollout adds one thing to count, a change set aside on the business metric (`held`), and that one is counted once for a commit however often it is set aside: the second time is a person asking for the same answer about the same build. No run that is not a rollout writes `held`, so in the main lane, and in a lab-lane run with no rollout, the count is the base's (T94 runs in both lanes). A rollback counts nothing, whatever it was made for. An unknown takes nobody out, so there is nothing of it to count. A refusal for what a change is (`contract-migration`, `held-unchanged`) is not a gate's verdict and counts nothing. Nor does a change ejected for ending its runner (`ends-runner`), which is evidence and not a verdict ([`queue-model.md`](queue-model.md)). The breaker never halts the queue.
- **Blame.** `held`, `held-unchanged` and `contract-migration` are on the list of reasons that need an answer that is a fail (`BLAME`, in `queue/driver.mjs`), and `test/queue-blame.test.mjs` holds each place they are used against the answer it stands on.
- **The intent record** is written before the candidate is placed, as before any deploy. A run that dies in the middle of a rollout leaves it, and the next run's recovery puts production back by whichever way is open, whether or not that run was asked for a rollout: the slots are asked, not the setting. Whether an intent still stands is the queue's one rule for it ([`queue-model.md`](queue-model.md)): a landing, a rollback, a clear or a reset settles it, and a halt does not. The rollout adds no rule of its own; what it adds is that recovery looks at whose candidate is in the slot before it touches it (R23).
- **Where failures are planted.** The rollout's calls exist on the stand-in only, because the real adapter's productions cannot roll out. They are still in two layers, as the rest of the stand-in is: a raw call that fails in the terms of what is being talked to (an HTTP status from a router or a provider), and above it the reading of that failure. A planted failure is planted in the raw call, before the work or after it. The conformance case (T50) has nothing to compare for them; T70 holds every failure a rollout has by name to a script that reaches it.
- **`reset`** does not roll out. It deploys its commit whole, as before, and is refused while production's schema holds a migration with no down that the tree it would deploy does not carry. That is not for good: the tree is the branch the lane follows, so once that branch carries the migration the reset goes through (T96). Until then the lane goes on without a reset.
- **`clear`** asks the slots as well as what production answers, and is refused while a candidate is in one (R24). In a lane whose production has no slots it asks what it asked before.
- **Being told to stop.** A run that rolls out listens for `SIGTERM` and `SIGINT`, because it is the only run that can hold production in a state that needs undoing. No other run has a handler: the signal ends it as it always did (`test/queue-stop.test.mjs` sends real ones). The flag is read at the door, which is before admitting and again after staging, and at each look of a rollout, which is before each step and after each bake. So a stop that arrives during staging is seen when staging's wait ends, and nothing is placed; one that arrives during a bake is seen when that bake ends, up to a step's minutes later (ten unless set), and then the traffic is put back. A stop that arrives after the candidate was promoted is seen after that group has landed.

### Migrations, and why one with no down is refused

Both slots share one database, so a migration is applied when a build that declares it goes into a slot, before any visitor reaches that build. A migration with a down can be taken back out on the way back. One with no down cannot, and from the moment it is applied the build that was there before can no longer be served: there is nothing to roll back to.

As first built, such a change was admitted, and if its candidate then failed the queue halted as `roll-forward-only`. That halt had no way out. Its own instruction could not be followed (a clear is refused while production and the lane disagree), a reset was accepted and deployed the old tree over the migration, and it also fired for reasons that had nothing to do with a failing candidate. So the default is now the other one: **a change that carries a migration with no down is not admitted to a rollout.** The driver reads the declarations from the change's own tree at admission; a declaration it cannot read is taken to have no down. The change is told what it is, why, and what a person does: land it by hand, or split it so that the step with a down and the code go through the queue and the step without one goes by hand afterwards. Whether that stays the policy is the owner's to say; what it replaces was not a state anyone could leave.

`roll-forward-only` is kept as a check, because the other answer to "a slot holds a migration with no down" is to deploy over it. A run that rolls out does not put one there. A run that deploys whole can: it lands such a change as the queue always has, and if it has to go back it goes back whole, as it always has, without this check (R27). The check is a rollout's, made when the run rolls out or a candidate sits in a slot. If it is ever reached, the halt names the migration and four steps, and T66 follows them: the label off; a commit by hand that carries the migration and serves; that commit deployed (which, in the stand-in, also drops the candidate: section 8); a clear.

| variable | default | |
|---|---|---|
| `ROLLOUT` | `verify` | `telemetry`: a rollout, in a lane whose production can hold two builds. Refused for the main lane |
| `ROLLOUT_STEPS` | `10:10,50:10` | weight and minutes of each step; weights rise and stay below 100 |
| `ROLLOUT_HOLD` | `aside` | what a fail on the business metric alone does: `aside`, or `halt` (section 5) |
| `ROLLOUT_WARMUP_MINUTES` | 2 | minutes after the marker that are not judged. Shorter than the first step |
| `ROLLOUT_MIN_SAMPLE` | 200 | organic visits each slot must have in the window |
| `ROLLOUT_EXTENDS` | 2 | how many times a step whose answer is unknown is given its minutes again |
| `ROLLOUT_MAX_MINUTES` | 120 | the longest a rollout may take by the driver's clock. No step may be longer |
| `ROLLOUT_FAIL_Z`, `ROLLOUT_MARGIN_Z` | 3, 2 | how many standard errors apart the two error rates must be for a fail, and for "more than chance explains easily", which is unknown |
| `ROLLOUT_MIN_EFFECT` | 0.005 | how much higher the candidate's error rate must be, as a share of visits, to be a fail at all |
| `ROLLOUT_BUSINESS_Z` | 3 | the business metric's own threshold |
| `ROLLOUT_STABLE_CEILING` | 0.25 | the stable slot's error rate above which nothing is said |
| `ROLLOUT_MIGRATIONS` | `plant/migration-` | where a change declares its migrations |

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
- **A deployment in the stand-in replaces what is in both slots.** Deploying a commit whole drops the candidate, and takes back out the migrations with a down that the commit does not declare. Two instructions rest on that: the way out of `roll-forward-only` (T66) and the way out of a lane halted with a candidate left in a slot (T91) both say "deploy the lane's head", and with a stand-in whose deployment left the candidate where it was, both would end at a clear that is refused. A platform where a deployment leaves a canary in place needs a step of its own that removes one, and those instructions would have to name it. No such step is built here.
- **The stand-in knows more than a real router tells.** Asked what production serves, it answers a split as one string that names both slots and the weight, and the checks for "in doubt" rest on that. A real router answers each request with one build, and a candidate at weight zero is invisible from outside. The door, the recovery of an unfinished group and a clear do not rest on that answer: they ask the slots whether a candidate is there, and whose (R23, R24). But the stand-in's slots are read without fail and without delay, which a real platform's are not. The model shows what the driver does once it knows; it does not show how a driver would find out.
- **The generator is not a model of noise.** It rounds the expected count by a seeded draw, so a healthy candidate reads as healthy every time. The arithmetic is tested separately with numbers written by hand, and with answers of no shape at all (`test/queue-rollout.test.mjs`). How often a real, noisy metric would set a clean change aside is not measured here, and it is the number that decides whether a guardrail is worth having.
- **One look a step is not a sequential test.** More steps mean more looks, and more looks mean more false verdicts at the same threshold. The thresholds are settings for that reason, and so is the minimum effect; the business metric has a threshold of its own and no minimum effect.
- **The error rate is the only technical measure.** A build that answers every visit correctly and slowly passes.
- **A bake cannot be interrupted.** A build that fails every visit keeps its share for the whole step, and is judged when the step ends. A stop is seen when the bake ends too (section 6).
- **A run that was told to stop counts toward `INFRA_LIMIT`** like any run that ends for the platform, so three stops in a row halt the lane for a person.
- **A migration with no down that reaches a slot is noticed late.** The queue does not put one there. If something else does, the driver finds out when it asks for the way back, not when the build is placed, so the candidate has taken traffic by then.
- **A commit that was set aside is known by its commit.** The same tree in a new commit (an amend, a rebase) is a new commit, and is rolled out again with nobody's word.
- **The window is cumulative** (section 2): a fault that shows only at the higher weight is diluted by the minutes before it.
- **Nothing is watched after promotion.** A fault that shows slowly, after the last step, lands. Deployment services that watch alarms watch them during the deployment and its wait, not afterwards; this is the same limit.
- **A change that keeps coming back unknown is not found.** A change whose candidate never gets enough visits, or always sits between "not worse" and "worse", ends run after run for the platform, and at `INFRA_LIMIT` the queue halts for a person. Nothing here asks the platform a question with no change in it, the way a control run does for a staging run that gives no verdict.
- **A rollout controller in wide use pauses at the weight it had reached** when its analysis cannot say. Here traffic always goes back first: with one production and one queue, a paused rollout would leave some visitors on a build nobody has passed. Guardrail platforms differ on what "cannot say" does: one ships, another rolls back.
- **A rollback does not undo a migration that has no down, a script's side effects, or anything written.**
- **Where a contract migration belongs is not modelled.** Here it is refused. Applying the step with no down only after promotion would keep the way back open during the rollout and remove it afterwards; that is not built. The research this model was drawn from states the rule for a simulator of the queue as well (a contract migration removes the rollback edge, and only roll-forward remains); it is cited as a comparison, and nothing of a simulator is implemented or run here.
- **The forge has no rollback.** Running a workflow again runs the same commit. The two ways back, and their records, are this queue's own contract.
- **No switch at run time.** A flag that turns a behaviour off without a deployment is a third way back, and is not here.
- **One database, one business metric, one technical measure.** Each further guardrail multiplies the chance that one of them fires by accident.
- **Verification traffic is kept out of both rates.** Whether probe failures should count against the candidate's error rate is a choice; here the probe has its own question (does it serve this commit) and its own verdict.
- **Who put a label on a pull request**, and who a pull request's author is, are things the stand-in is told by the test. Nothing here reads them from a real forge. "Not a bot" is a name that does not end in `[bot]`, which is how the forge writes an app's; a person's token used by a script is still a person to this rule.
- **A signal to a whole drain is not tried.** The handler is tried with real signals in a small process of its own, and the driver's reading of the flag in cases that call what the handler calls (T68, T95).

### Defects that stand

An independent read of `01a2a94` (2026-12-26) found these, each run unless marked read. They are not fixed here. None lets `main` move to a commit production does not serve, and none blames a change on an unknown.

- **`isPerson()` takes an unknown author for "not the author"**, and a name that differs only in case or in surrounding spaces for another person. Ran at unit level; the stand-in always supplies an author.
- **`analyse()` can still throw**: on a thrown object with no prototype, or one whose `toString` throws. Ran at unit level; in the driver the rollout's own guard catches it.
- **`unworkable()` checks each step against the maximum, not their sum.** `ROLLOUT_STEPS=10:70,50:70` is accepted, every rollout then runs out of time, and the third run halts the lane as the platform's over a clean change.
- **A setting given as `" "` is read as 0** (the warm-up, the extensions, the stable ceiling, the minimum effect). Ran. `Infinity` is accepted for the two z settings and switches that verdict off. Read.
- **A commit ejected for `production` and then refused as `held-unchanged` carries two outcome labels**, and so does one that carries `queue:held` and is then ejected for a red check (T105 ends there, and does not assert the labels).
- Read: `ROLLOUT_MIGRATIONS` set to another prefix turns the refusal at admission off, while the stand-in still reads the default one.

Cases that pass with the line they guard broken:

- The guard in the way back against dropping somebody else's candidate has no case of its own: with it removed, every rollout and recovery case passes. The planted fault removes it together with the one in recovery, and with only that one removed T93 passes too.
- The conditions under which the traffic is moved back before the remote is read (this group's candidate, beside the build the tag names, no migration in the way), reduced to "a candidate is there": T97 passes.
- A `production` verdict spending a person's word: T73, T90 and T92 pass without it. (T105 holds two other exits: a label taken off, and a red check.)
- The look before promotion: T68 and T70 pass without it.

Seen while fixing the list for this round, and left, each read and not run:

- The rule "what is not known for an answer is the platform's" now holds for a read of the git remote. For a push it does not: the queue's own list of defects has that one, and it stands.
- A remote that stays unreadable ends each later run where it starts, unrecorded, so nothing counts toward `INFRA_LIMIT` and nothing halts. By then no traffic is split if it could be moved back, which is tried before the remote is first asked; if it could not be, it is still split (below).
- `reset` asks the question of migrations whatever the run was asked for.
- "No new telemetry" compares each slot's visits with the last look. A provider whose visits go on growing while its other counts stand still is not caught by it.
- A person's word is tied to one stay in the queue by the moment `queue` was put on, as the forge reports it, and by any `ejected` record after it. A forge that does not report that moment leaves the record alone to say so, and a label taken off and put back between two runs leaves no record.
- `rollout-door-open` and `rollout-door-asks-forge` plant the same line; they differ only in the case named for each (T75, T104).

A read of the round that followed, confined to its nine items (`b9280de`, 2026-12-28), found four closed on every scenario tried and five with a hole beside the scenario their case uses. Each of these was run. They are not fixed here. None lets `main` move to a commit production does not serve.

- **A stale answer can still promote.** The counts of the last look are overwritten at every look, including by a look with lower counts. A provider that answers 900 visits, then 450, then 900 again, while the candidate fails half its visits, is recorded as pass, unknown, pass, and the change lands.
- **A label lost after the first verification is still believed.** One verification counted apart covers every later one in the window. With the label dropped from the second step on, a clean change is set aside (`held`), or lands judged on a window that is mostly the pipeline's own requests.
- **A person's word survives a close and reopen** of the pull request between two runs, with `queue` left on: the commit is rolled out again.
- **Two thrown shapes on the way back still end the driver** with the candidate keeping its weight: an object with no prototype, and an error whose message is not a string. The guard builds its words before it throws its own error.
- **The way back cannot move the traffic and the remote cannot be read, at once:** the run ends unrecorded with the failed candidate at its weight and prints neither "back" nor "in doubt". Later runs, with the router answering again and the remote still away, end where they start and leave it split; nothing halts. The intent stands, so the first run that can read the remote puts production back.
- After a run with no rollout goes back, the stand-in's schema keeps the group's migration while the log says `rolled-back`, and a clean change rolled out next halts `roll-forward-only`.

Cases, from the same read:

- T105 passes with either of its two ties removed (the `ejected` record, the moment `queue` was put on); each covers for the other.
- T106 passes with either half of its rule removed: in its scenario the router and production both say no.
- The "a candidate sits in a slot" half of the condition for asking about migrations has no case: T64, T66, T71, T74 and T102 pass without it.
- With `rollout-trust-unlabelled` planted, T62 ends on an error in the case's own code, not on an assertion; T103 fails as it should.
- T100 and T102 call no invariants; with them added, they pass.
- A comment in the driver and one unit test's title say a step is "judged on what is new". It is judged on the whole window; new visits are only the condition for judging at all.

## 9. Open questions

1. Is `aside` the right default for a fail on the business metric alone? Section 5 has what each choice costs.
2. A change that carries a migration with no down is refused. Is that the policy, or should the step with no down be applied after promotion (section 8)?
3. What would `61-env-lab.yml` need for this to run on GitHub: modes for placing a candidate, setting the weight, promoting and abandoning; a record of markers; a source of telemetry that is more than its own run's log; and a way to say what each slot holds. None of it is built.
