// The pipeline's workflows and checks, by name, in flow order. GitHub reads workflows only
// from the top of .github/workflows, so the structure is in the names: a two-digit stage,
// then what it is. Everything that starts a workflow, waits for a check or lints the
// directory takes the name from here; queue/lint-workflows.mjs fails the build when this
// file and the directory disagree.
export const WORKFLOWS = {
  code: '10-code.yml',               // pull request: what can be said without running the site
  exec: '20-exec.yml',               // pull request: build and run it; plant faults; test the queue
  risk: '30-policy-risk.yml',        // pull request and review: tier and people required (advice)
  admit: '40-queue-admit.yml',       // label: ask for a run of the drain
  drain: '41-queue-drain.yml',       // by hand, by label's ask, by schedule (best effort): the queue
  staging: '50-env-staging.yml',     // started by the drain: validate a group commit
  production: '60-env-production.yml', // started by the drain: deploy a validated build and verify it
  labProduction: '61-env-lab.yml',   // started by the lab lane's drain: the same, against a mock production
};

export const CHECKS = {
  // Must be present and green on a pull request's head before the queue admits it.
  required: ['exec / gate', 'exec / selftest'],
  // Not a verdict on the change: the job that asks for the queue, and the pull request's own
  // run of the risk rule, which is advice (the queue runs the rule itself, from main).
  ignored: ['queue / kick', 'policy / risk', 'policy / recheck'],
  gate: 'exec / gate',
};
