// What failed: the change, or something the change did not do.
//
// The queue takes a change out (ejects it) for one reason only: a verdict on the change. A
// verdict is something a gate said about the change's own build, or a fact about the change
// itself (it conflicts, a required check is red on its head). Everything else that can go
// wrong between the label and the landing is the platform: the forge answering 5xx, a
// workflow that cannot be started, a run that never appears, never finishes, or ends before
// the gate has said anything, a deploy that stops half way, a production nobody can read.
//
//   change   a verdict. The change is split out, retried once on staging, ejected.
//   infra    not a verdict. NOTHING IS EJECTED. The attempt is abandoned, production is put
//            back if it was touched, the change keeps its label and its place, and the log
//            gets an `infra` record that names what failed.
//
// A failure nobody classified is infra: not knowing is not a verdict. docs/queue-model.md,
// section 13, has the table of what ends where.
//
// A third thing is neither: the driver's own process dying (its runner lost, a bug). It can
// record nothing. What it leaves is the intent record, and the next run's recovery.

export const CLASS = Object.freeze({ change: 'change', infra: 'infra' });

// Every way the platform fails that the driver knows by name. `again`: may the same step be
// tried again in the same run? Only where trying again cannot act twice.
export const INFRA = Object.freeze({
  'forge-unavailable': { again: true, what: 'the forge answered with a server error, or could not be reached' },
  'dispatch-refused': { again: true, what: 'a workflow could not be started; nothing was started' },
  'run-not-started': { again: false, what: 'a workflow was started and no run of it appeared in time; it may still appear' },
  'run-timeout': { again: false, what: 'a run did not finish in time: a status that never arrives' },
  'runner-lost': { again: true, what: 'a run ended before a gate gave a verdict' },
  'deploy-incomplete': { again: false, what: 'a deploy ended before its verification gave a verdict' },
  'deploy-unconfirmed': { again: false, what: 'a deploy reported success and production does not serve the commit' },
  'observation-unavailable': { again: false, what: 'what production serves could not be read' },
  'status-missing': { again: false, what: 'a required check has not reported on a queued head for longer than the limit' },
  // A rollout judged on telemetry (queue/rollout.mjs).
  'telemetry-unavailable': { again: false, what: 'the telemetry provider could not be read, so the candidate could not be judged' },
  'marker-missing': { again: false, what: 'no deployment marker names the candidate, so there is no window to judge' },
  unclassified: { again: false, what: 'a failure nobody classified' },
});

export class InfraError extends Error {
  constructor(what, detail, { where = '', run = null } = {}) {
    super(`${what}: ${detail}`);
    if (!INFRA[what]) throw new Error(`unknown infra failure: ${what}`);
    Object.assign(this, { class: CLASS.infra, what, detail, where, run, again: INFRA[what].again });
  }
}

export const isInfra = (error) => error instanceof InfraError;

// The class of a result that is not ok. Only an explicit `change` blames the change.
export function classOf(result) {
  if (result?.class === CLASS.change) return CLASS.change;
  return CLASS.infra;
}

// The same result as an error, for a caller that handles infra failures in one place.
export function asInfra(result, where) {
  const what = INFRA[result?.what] && result.class === CLASS.infra ? result.what : 'unclassified';
  return new InfraError(what, result?.detail || INFRA[what].what, { where, run: result?.run ?? null });
}

// ---- reading GitHub's record of a run. Pure: the forge hands in what it read.

const failedStep = (job) => (job?.steps || []).find((step) => step.conclusion === 'failure');

// A staging run. `verdict` is the gate's own report (queue/verdict.mjs), or null when the run
// uploaded none. `steps` names the steps whose failure is a verdict (queue/names.mjs).
//
// Only two things blame the group: the gate's report saying FAIL, and the selftest step
// itself failing. A run that ended any other way without success said nothing about the
// change. That includes a run that failed while installing: a change that breaks the install
// looks the same as a registry that is down, and the pull request's own `exec / gate` has
// already installed that change once.
export function classifyStaging({ run, jobs = [], verdict, names }) {
  const id = run.id;
  if (run.conclusion === 'timed-out') return { ok: false, class: CLASS.infra, what: 'run-timeout', run: id, detail: `staging run ${id} did not finish in time and was cancelled` };
  if (verdict && verdict.verdict !== 'PASS') return { ok: false, class: CLASS.change, stage: verdict.stage || 'unknown', run: id };
  if (!verdict) return { ok: false, class: CLASS.infra, what: 'runner-lost', run: id, detail: `staging run ${id} ended (${run.conclusion}) before the gate gave a verdict` };
  if (run.conclusion === 'success') return { ok: true, run: id };
  const selftest = jobs.find((job) => job.name === names.selftestJob);
  const failed = failedStep(selftest);
  if (selftest?.conclusion === 'failure' && failed?.name === names.selftestStep) return { ok: false, class: CLASS.change, stage: 'selftest', run: id };
  return { ok: false, class: CLASS.infra, what: 'runner-lost', run: id, detail: `staging run ${id} ended (${run.conclusion}) with the gate passed and no verdict from the selftest` };
}

// A production run (the public site's, or the lab lane's mock). A verdict is one of the
// verification steps failing: production was asked and said no. A run that failed anywhere
// else (the build refused, the deploy step, an install, a lost runner) did not verify
// anything, and production may or may not hold the commit.
export function classifyDeploy({ run, jobs = [], names }) {
  const id = run.id;
  if (run.conclusion === 'success') return { ok: true, run: id };
  if (run.conclusion === 'timed-out') return { ok: false, class: CLASS.infra, what: 'run-timeout', run: id, detail: `deploy run ${id} did not finish in time and was cancelled` };
  const verify = jobs.find((job) => job.name === names.verifyJob);
  const failed = failedStep(verify);
  if (verify?.conclusion === 'failure' && failed && names.verdictSteps.includes(failed.name)) return { ok: false, class: CLASS.change, stage: 'production', run: id, step: failed.name };
  return { ok: false, class: CLASS.infra, what: 'deploy-incomplete', run: id, detail: `deploy run ${id} ended (${run.conclusion}) before its verification gave a verdict` };
}

// A failed `gh` call. A server error, or no answer at all, is the platform. A 4xx is an
// answer: the caller decides what it means (a refused dispatch is infra; anything else is a
// bug in the request, and is thrown as it is).
export const serverSide = (stderr) => /HTTP 5\d\d|HTTP 429|rate limit|timeout|timed out|connection reset|connection refused|could not resolve|EOF|TLS handshake|i\/o timeout|bad gateway|service unavailable/i.test(stderr || '');
