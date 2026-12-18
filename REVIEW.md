# Review: how many people a change needs

A change's risk tier is computed from its diff. The tier sets how many people must approve it before the queue will take it. Nothing about who wrote it lowers the tier.

| tier | what puts a change here | people who must approve |
|---|---|---|
| `risk:low` | **every** changed file is documentation (`**/*.md`, `docs/**`) | 0, once the checks are green |
| `risk:medium` | everything else: the site, its data, its tests | 1 |
| `risk:high` | **any** changed file is part of the pipeline or its rules: `.github/**`, `gate.mjs`, `selftest.mjs`, `faults.mjs`, `gates/**`, `scripts/**`, `queue/**`, `stamp.mjs`, `docs/queue-model.md`, `risk.json`, `contract.json`, `budget.json`, `package.json`, the lock, `REVIEW.md`, `AGENTS.md`, `CODEOWNERS` | 2 |

The lists are in [`risk.json`](risk.json); the rule is [`lib/risk.mjs`](lib/risk.mjs), about seventy lines.

## The rules

1. The tier starts at medium.
2. It is low only if every changed file is on the low list.
3. Any file on the high list makes it high. A rule can raise a tier; no rule lowers one. So a documentation change that also edits `REVIEW.md` is high.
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

Eighteen recorded pull requests in [`fixtures/risk/`](fixtures/risk/) say what the rule must answer, and four properties are checked over random changes: adding a file never lowers a tier; a label never lowers it below the floor; raising the floor never lets fewer people through; an approval that does not count never makes a failing change pass.

## Limits

- Two accounts can write here today. A high-risk change typed by a person needs two other people and cannot land until there is a third; a high-risk change written by an agent needs one. That is the rule working, not a bug.
- The tier knows paths and size, not meaning. A dangerous one-line change to `site/app.js` is medium.
- Run it in observe-only mode first, and compare tiers with what was later reverted before trusting the lists.
