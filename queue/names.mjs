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

// Whose failure is a verdict on the change (queue/failure.mjs). A staging run blames a group
// through the gate's own report, or through the selftest step failing. A production run blames
// it through one of its verification steps failing. A run that fails anywhere else has said
// nothing about the change, and the queue ejects nothing for it. These are names in workflow
// files, so queue/lint-workflows.mjs fails the build when a workflow no longer has them: a
// renamed step would otherwise turn every real verdict into "the platform failed".
export const VERDICTS = {
  staging: { selftestJob: 'exec / selftest', selftestStep: 'every planted fault is caught by the stage that should catch it' },
  // servedStep: the step that asks what production serves. It leaves a report (the artifact `served`), and
  // the report, not the step's conclusion, says whether its failing is a verdict.
  production: { verifyJob: 'production / verify', servedStep: 'the public URL serves this commit, from this run and attempt', verdictSteps: ['the public URL serves this commit, from this run and attempt', 'the commit\'s own smoke test', 'e2e against the public URL'], buildJob: 'production / build', deployJob: 'production / deploy' },
  labProduction: { verifyJob: 'lab production / verify', servedStep: 'it serves this commit, from this run and attempt', verdictSteps: ['it serves this commit, from this run and attempt', 'the commit\'s own smoke test', 'e2e against the mock production'], buildJob: 'lab production / build', deployJob: 'lab production / deploy' },
};
