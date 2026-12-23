# Review: how many people a change needs

A change's risk tier is computed from its diff. The tier sets how many people must approve it before the queue will take it. Nothing about who wrote it lowers the tier.

| tier | what puts a change here | people who must approve |
|---|---|---|
| `risk:low` | **every** changed file is documentation (`**/*.md`, `docs/**`) | 0, once the checks are green |
| `risk:medium` | everything else: the site, its data, its tests | 1 |
| `risk:high` | **any** changed file is part of the pipeline or its rules: `.github/**`, `gate.mjs`, `selftest.mjs`, `faults.mjs`, `gates/**`, `scripts/**`, `queue/**`, `stamp.mjs`, `docs/queue-model.md`, `risk.json`, `contract.json`, `budget.json`, `package.json`, the lock, `REVIEW.md`, `AGENTS.md`, `CODEOWNERS`; **or** it is a kind of change whose effect is not in its size (proposed, below): a feature flag, `data/flags.json` | 2 |

The lists are in [`risk.json`](risk.json); the rule is [`lib/risk.mjs`](lib/risk.mjs), about seventy lines.

## The rules

1. The tier starts at medium.
2. It is low only if every changed file is on the low list.
3. Any file on the high list makes it high. A rule can raise a tier; no rule lowers one. So a documentation change that also edits `REVIEW.md` is high.
3a. **Veto before score (proposed, not decided).** Some kinds of change are high whatever their size, because their effect is not in their line count. Each is a class in `"veto"` in `risk.json`, with the paths it covers and what it says. One finding sets the floor to high; nothing counted afterwards can lower it. See "A proposal: veto classes" below.
4. One step up for a large change (more than 400 changed lines or 20 files), and one for deleting a test file.
5. **Circuit breaker:** a raise of one step lifts every change, so nothing lands with zero people. It comes from `"raise"` in `risk.json` (changing that file is itself a high-risk change) or from the caller, as `--raise 1`: the queue passes it when its own breaker has tripped. Neither can lower anything.
6. **Labels:** the check writes `risk:low`, `risk:medium` or `risk:high` on the pull request. A collaborator may add a higher `risk:*` label to ask for more people. A lower one is ignored: the floor is computed, and the check puts the right label back.

## What counts as an approval

- It is an approving review by a person: not a bot, not the author.
- It is on the pull request's **current head commit**. A later push needs a new approval.
- It is that person's latest verdict. A later "changes requested" withdraws it; a later comment does not.
- **A person directing an agent counts as one.** If the commits carry an agent's `Co-Authored-By` trailer, the account that opened the pull request counts as one of the people required, as if they had typed the change. An agent's own approval never counts. So for an agent-written change: low and medium need nobody further, and high needs one more person.

## What binds

```mermaid
sequenceDiagram
  participant A as author or agent
  participant PR as pull request
  participant R as risk check (advice)
  participant P as reviewer
  participant Q as queue (from main)
  A->>PR: push
  PR->>R: run with main's rules
  R->>PR: label risk:medium, "1 person required, have 0"
  P->>PR: approve this commit
  PR->>R: run again
  R->>PR: "have 1", pass
  A->>PR: add the queue label
  Q->>Q: compute the tier again from main's copy
  alt enough people on the head commit
    Q->>PR: admitted
  else not enough, or a push since the approval
    Q->>PR: refused, says how many more
  end
```

The check on the pull request is advice. A pull request runs its own copy of the workflow, so it could change the check that judges it. Two things bind instead:

- **The queue computes the tier again, from `main`'s copy of the rule,** when a pull request asks to be admitted. That is the answer that counts.
- **`CODEOWNERS`** names the owner for every pipeline path. Where the branch's ruleset has a pull request rule, as it does with GitHub's own merge queue, "require review from code owners" makes GitHub itself demand the owner's approval for those paths. This lab's mock queue lands by a push that such a rule would refuse, so here the file is a statement of who owns what, the queue counts people and does not check which of them is the owner, and changes under `.github/` are landed by the owner.

```mermaid
stateDiagram-v2
  [*] --> Unrated: opened
  Unrated --> Short: tier computed, people missing
  Unrated --> Enough: tier computed, nobody further needed
  Short --> Enough: approval on the head commit
  Enough --> Short: push, or approval withdrawn, or tier raised
  Short --> Short: approval on an older commit, by a bot, or by the author
  Enough --> Admitted: queue recomputes from main and agrees
  Enough --> Short: queue recomputes from main and disagrees
  Admitted --> [*]
```

## Trying it

```sh
node gates/risk.mjs --pr 12                 # a real pull request
node gates/risk.mjs --fixture fixtures/risk/workflow-by-an-agent-unreviewed.json
RISK_ENFORCE=0 node gates/risk.mjs --pr 12  # observe only: report, exit 0
```

Twenty-five recorded pull requests in [`fixtures/risk/`](fixtures/risk/) say what the rule must answer, and four properties are checked over random changes: adding a file never lowers a tier; a label never lowers it below the floor; raising the floor never lets fewer people through; an approval that does not count never makes a failing change pass.

## A proposal: veto classes

Not decided. It is here as code so it can be read and tried.

The rule rates paths and size. The change that turns a feature on is often the smallest of the feature: one line of a flag file. It is rated by that line, so the change with the widest effect on visitors can be the lowest-rated one of the feature, and can land with fewer people than any change that built it. It is sharpest when the feature is one the pipeline cannot test: then the flag is the only place the feature's behaviour is let out, the gates vouch only that the site still works with it on, and the line count says nothing about what was not verified.

So: a class of change is named, and a change in that class is high whatever else is true of it.

| class | paths | already high before this proposal? |
|---|---|---|
| a feature flag is turned on or off | `data/flags.json` | no: it was an ordinary file, so a one-line change to it was medium. This is the class the proposal adds. The file does not exist on `main` yet; the class is stated by path. |
| a limit or a promise is changed | `budget.json`, `contract.json` | yes, by the high list |
| the pipeline or the queue is changed | `.github/**`, `queue/**` | yes, by the high list |

The high list was already "veto before score" in shape: any path on it makes the change high, and size only adds steps below high. What the proposal adds is the first class that is not part of the pipeline, a place to name such classes with their own reason (the check's line says "turns a feature on or off for every visitor", not "changes the pipeline"), and cases at one line each for all three (`fixtures/risk/one-line-*.json`, and "veto before score" in `test/risk.test.mjs`).

What it does not do, and the questions it leaves:

- **Off counts as much as on.** The class is the file, not the direction: the rule sees paths and counts, not contents. Reading the flag's value before and after would need the file at two commits, which the rule does not fetch today. Turning a feature off is also a change to what every visitor gets, so the proposal rates both.
- **"The pipeline cannot test this" could be declared.** An option, not built: a field beside the flag (for example `{"name": {"on": false, "verified": false}}`) that says the gates do not exercise the feature, read by the rule, so that only turning on a feature the gates do not exercise is in the class. It needs the rule to read contents, and somebody to keep the field true.
- **Which diff is rated for a stacked change.** The rule rates the diff against the pull request's base. For a change stacked on another, that is the parent's branch, so the last change of a stack is rated as the slice it adds. Should it be rated against the branch it will land on instead? Then every change of an open stack would carry the rating of everything beneath it until that lands. Not decided, and not changed here.
- **A flag by another name.** A feature turned on by a constant in the script, or by a query parameter's default, is not in the class. The class is a convention: flags live in one file.

## Limits

- Two accounts can write here today. A high-risk change typed by a person needs two other people and cannot land until there is a third; a high-risk change written by an agent needs one. That is the rule working, not a bug.
- The tier knows paths and size, not meaning. A dangerous one-line change to `site/app.js` is medium.
- Run it in observe-only mode first, and compare tiers with what was later reverted before trusting the lists.
