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

// THREE VALUES, AND ONLY ONE OF THEM BLAMES. Every answer the driver judges (a head's checks, the
// risk rule, a staging run, a production run, what a branch carries) is one of:
//
//   pass      it is as it should be
//   fail      the thing asked about said no, or is wrong, and that was read: a verdict
//   unknown   nobody could say: the question was not answered, or the answer has no shape the
//             driver knows
//
// Only `fail` may cost a change anything. `unknown` is the platform's, whatever produced it.
// Driver.eject refuses a blaming reason that does not come with a `fail` answer, and
// test/queue-blame.test.mjs lists every place the driver ejects and fails when one appears
// that is not on the list.
export const VERDICT = Object.freeze({ pass: 'pass', fail: 'fail', unknown: 'unknown' });

export function verdictOf(answer) {
  if (!answer || typeof answer !== 'object') return VERDICT.unknown;
  // Object.hasOwn: `constructor`, `toString` and the like are on every object, and are none of the three.
  if (answer.verdict !== undefined) return Object.hasOwn(VERDICT, answer.verdict) ? VERDICT[answer.verdict] : VERDICT.unknown;
  if (answer.unknown) return VERDICT.unknown;
  if (answer.ok === true) return VERDICT.pass;
  if (answer.ok === false && answer.class === CLASS.change) return VERDICT.fail;
  return VERDICT.unknown;
}
export const pass = (fields = {}) => ({ ...fields, verdict: VERDICT.pass });
export const fail = (fields = {}) => ({ ...fields, verdict: VERDICT.fail });
export const unknown = (fields = {}) => ({ ...fields, verdict: VERDICT.unknown });
export const blames = (answer) => verdictOf(answer) === VERDICT.fail;

// Every way the platform fails that the driver knows by name. `again`: may the same step be
// tried again in the same run? Only where trying again cannot act twice.
export const INFRA = Object.freeze({
  'forge-unavailable': { again: true, what: 'the forge answered with a server error, or could not be reached' },
  'dispatch-refused': { again: true, what: 'a workflow could not be started; nothing was started' },
  'run-not-started': { again: false, what: 'a workflow was started and no run of it appeared in time; it may still appear' },
  'run-timeout': { again: false, what: 'a run did not finish in time: a status that never arrives' },
  // suspect: a run existed on the group's own commit and gave no verdict, so what the group holds could
  // be what ended it. Only such a failure starts the attribution of section 13 (a control, then halves).
  'runner-lost': { again: true, suspect: true, what: 'a run ended before a gate gave a verdict' },
  'remote-unreachable': { again: false, what: 'the git remote could not be reached, so nothing could be read from it or recorded on it' },
  'production-busy': { again: false, what: 'a production run this run did not start is queued or going' },
  'rule-unavailable': { again: false, what: 'the risk rule could not be run, so nobody can say who has approved' },
  'deploy-incomplete': { again: false, what: 'a deploy ended before its verification gave a verdict' },
  'deploy-unconfirmed': { again: false, what: 'a deploy reported success and production does not serve the commit' },
  'observation-unavailable': { again: false, what: 'what production serves could not be read' },
  'status-missing': { again: false, what: 'a required check has not reported on a queued head for longer than the limit' },
  // A rollout judged on telemetry (queue/rollout.mjs). Each is an answer that is `unknown`: nothing is
  // promoted on it and nobody is blamed for it. `rollout`: only a production that can hold two builds has
  // these, which today is the stand-in's; the real adapter cannot meet them.
  'telemetry-unavailable': { rollout: true, again: true, what: 'the telemetry provider could not be read, so the candidate could not be judged' },
  'telemetry-inconclusive': { rollout: true, again: false, what: 'the telemetry provider answered, and there was not enough to say whether the candidate is worse' },
  'marker-missing': { rollout: true, again: false, what: 'no deployment marker names the candidate, so there is no window to judge' },
  'rollout-timeout': { rollout: true, again: false, what: 'a rollout took longer than it may; traffic was put back' },
  'run-cancelled': { rollout: true, again: false, what: 'the run was told to stop in the middle of a rollout; traffic was put back' },
  unclassified: { again: false, what: 'a failure nobody classified' },
});

export class InfraError extends Error {
  constructor(what, detail, { where = '', run = null } = {}) {
    super(`${what}: ${detail}`);
    if (!INFRA[what]) throw new Error(`unknown infra failure: ${what}`);
    Object.assign(this, { class: CLASS.infra, what, detail, where, run, again: INFRA[what].again, suspect: Boolean(INFRA[what].suspect) });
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
  if (run.conclusion === 'timed-out') return { ok: false, class: CLASS.infra, what: 'run-timeout', run: id, detail: `staging run ${id} did not finish in time${run.cancelled === false ? ', and could not be cancelled: it is still going' : ' and was cancelled'}` };
  // A verdict is a report that says FAIL and names the stage that failed. A report that says anything
  // else (nothing; `no-verdict`, which queue/verdict.mjs writes when the gate printed no result; a word
  // this file does not know) is a gate that did not finish, and that is not a verdict.
  const staged = typeof verdict?.stage === 'string' && verdict.stage !== '' && verdict.stage !== 'no-verdict';
  if (verdict?.verdict === 'FAIL' && staged) return { ok: false, class: CLASS.change, stage: verdict.stage, run: id };
  if (verdict?.verdict !== 'PASS') return { ok: false, class: CLASS.infra, what: 'runner-lost', run: id, detail: `staging run ${id} ended (${run.conclusion}) before the gate gave a verdict` };
  if (run.conclusion === 'success') return { ok: true, run: id };
  const selftest = jobs.find((job) => job.name === names.selftestJob);
  const failed = failedStep(selftest);
  if (selftest?.conclusion === 'failure' && failed?.name === names.selftestStep) return { ok: false, class: CLASS.change, stage: 'selftest', run: id };
  return { ok: false, class: CLASS.infra, what: 'runner-lost', run: id, detail: `staging run ${id} ended (${run.conclusion}) with the gate passed and no verdict from the selftest` };
}

// A production run (the public site's, or the lab lane's mock). Production says no in one of three steps.
//
//   the first asks what production serves, and wants this commit from this run and attempt. It can fail
//   because the build is wrong, because the deploy never took, or because nobody answered. Those are
//   three different things and one step conclusion, so the step writes down what it was answered
//   (`served.json`: want and served, each "sha run attempt") and the report is what is read here:
//     this run and attempt, another commit    the build this run deployed says it is another commit: a verdict
//     another run or attempt                  production still serves an earlier deploy: `deploy-unconfirmed`
//     unreadable                              nobody answered: `observation-unavailable`
//     no report                               the step said nothing that can be read: `deploy-incomplete`
//   the other two are the commit's own smoke test and its e2e tests against production. Their failing is
//   taken as a verdict, as it always was.
//
// A run that failed anywhere else (the build refused, the deploy step, an install, a lost runner) verified
// nothing, and production may or may not hold the commit.
export function classifyDeploy({ run, jobs = [], names, report = null }) {
  const id = run.id;
  if (run.conclusion === 'success') return { ok: true, run: id };
  if (run.conclusion === 'timed-out') return { ok: false, class: CLASS.infra, what: 'run-timeout', run: id, detail: `deploy run ${id} did not finish in time${run.cancelled === false ? ', and could not be cancelled: it is still going' : ' and was cancelled'}` };
  const verify = jobs.find((job) => job.name === names.verifyJob);
  const failed = failedStep(verify);
  const incomplete = (why) => ({ ok: false, class: CLASS.infra, what: 'deploy-incomplete', run: id, detail: `deploy run ${id} ended (${run.conclusion}) ${why}` });
  if (verify?.conclusion !== 'failure' || !failed || !names.verdictSteps.includes(failed.name)) return incomplete('before its verification gave a verdict');
  if (failed.name !== names.servedStep) return { ok: false, class: CLASS.change, stage: 'production', run: id, step: failed.name };
  const [want, served] = [report?.want, report?.served].map((text) => (typeof text === 'string' ? text.trim().split(/\s+/) : null));
  if (!want || want.length !== 3 || !served) return incomplete('asking what production serves, and left no report of the answer');
  if (served[0] === 'unreadable') return { ok: false, class: CLASS.infra, what: 'observation-unavailable', run: id, detail: `deploy run ${id} could not read what production serves` };
  if (served.length !== 3) return incomplete(`asking what production serves, and was answered "${report.served}"`);
  if (served[1] !== want[1] || served[2] !== want[2]) return { ok: false, class: CLASS.infra, what: 'deploy-unconfirmed', run: id, detail: `deploy run ${id} finished deploying and production serves run ${served[1]}, attempt ${served[2]}: an earlier deploy` };
  if (served[0] !== want[0]) return { ok: false, class: CLASS.change, stage: 'production', run: id, step: failed.name, served: served[0] };
  return incomplete('saying production serves the commit, and failed all the same');
}

// One check run on a commit, as GitHub records it, in the three words the driver reads. `failure` is the
// only conclusion that is a verdict. A check that was cancelled, timed out, went stale, never started or
// concluded in a word this file does not know has not said anything about the commit: it has not reported.
export function checkWord(run) {
  if (run?.status !== 'completed') return 'pending';
  if (['success', 'skipped', 'neutral'].includes(run.conclusion)) return 'success';
  if (run.conclusion === 'failure') return 'failure';
  return 'pending';
}

// The risk rule's answer, from what gates/risk.mjs printed AND how it exited. A no is exit 1 together with
// the rule's own line, `risk: FAIL`: Node exits 1 for any uncaught exception too, and a rule that died has
// not counted anybody's approvals. A yes is exit 0 with `risk: PASS`. Anything else "could not be computed",
// which is nobody's no.
export function readRisk({ status, stdout = '', stderr = '' }) {
  const said = (word) => new RegExp(`^risk: ${word}\\b`, 'm').test(stdout);
  if (status === 0 && said('PASS')) return { ok: true, text: stdout.trim() };
  if (status === 1 && said('FAIL')) return { ok: false, class: CLASS.change, text: stdout.trim() };
  return { ok: false, unknown: true, text: `risk: could not be computed (exit ${status})\n${stderr.trim()}`.trim() };
}

// A `gh` call that exited non-zero: was it answered, or not? ANSWERED is the narrow reading: the words
// carry an explicit HTTP 4xx, and it is not a rate limit (429; or 403 whose words say rate limit or abuse).
// A refusal, a missing thing, a bad request: the caller decides what it means. EVERYTHING ELSE is the
// platform: a 5xx, a rate limit, a timeout, and any words with no status in them at all ("error connecting
// to api.github.com", a DNS failure, a TLS error, words this file has never seen). Until 2026-12-25 it was
// the other way round: the platform was a list of known words, and anything not on it was an answer.
export const answered = (stderr) => {
  const words = String(stderr || '');
  if (/HTTP 429/.test(words) || /rate limit|abuse detection/i.test(words)) return false;
  return /HTTP 4\d\d/.test(words);
};
// The name this had before; it now means "not answered".
export const serverSide = (stderr) => !answered(stderr);
