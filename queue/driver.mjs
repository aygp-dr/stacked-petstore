// The mock merge queue. One driver runs at a time and drains the queue:
//
//   admit      the oldest pull requests labelled `queue` whose checks are green
//   build      a group commit on top of main: one merge commit per pull request
//   validate   the group head on staging (the gate, on exactly that commit)
//   deploy     that same build to production, and verify it there
//   land       fast-forward main to the group head, with the production tag and
//              the update log, in one push
//
// A group that fails is split in two; a pull request that fails alone on staging
// is retried once and then ejected; a production verdict is never retried.
//
// That is what a VERDICT costs. Everything the driver asks of something outside itself can
// also fail without saying anything about a change: the forge, a runner, a workflow that will
// not start, a status that never arrives, a production nobody can read. queue/failure.mjs
// names the two classes. An infra failure ejects nothing: the attempt is abandoned,
// production is put back if it was touched, the changes keep their label, and the log says
// what failed. A run that ends that way exits 4; INFRA_LIMIT of them in a row halt the queue.
// docs/queue-model.md has the states, the messages and the invariants (I1 to I8)
// this file is tested against. Faults planted in this file (QUEUE_FAULT) exist so
// queue/selftest.mjs can prove the tests notice each one.
//
// A driver works one lane (queue/lanes.mjs): `main`, which is all of the above, or `lab`,
// the same queue on the branch `lab` with a mock production. It reads and writes its own
// lane's refs only.
//
// In a lane whose production can hold two builds (the lab lane), ROLLOUT=telemetry replaces
// "deploy that build and verify it" with a rollout: the build goes in beside what is served,
// traffic moves to it in steps, and at each step it is compared with the stable slot over the
// same minutes (queue/rollout.mjs; docs/rollout-model.md). Everything else is as above.
import { pathToFileURL } from 'node:url';
import { Git, ZERO, unreachable, interrupted } from './git.mjs';
import { LANES, laneNamed, otherLanes } from './lanes.mjs';
import { WORKFLOWS, CHECKS } from './names.mjs';
import { UpdateLog } from './log.mjs';
import { CLASS, INFRA, VERDICT, InfraError, isInfra, classOf, asInfra, verdictOf, blames, pass, fail, unknown } from './failure.mjs';
import { ACTION, settings as rolloutSettings, unworkable, analyse, decide, describe, summary } from './rollout.mjs';

export const LABEL = {
  queue: 'queue',
  first: 'queue:first',
  landed: 'queue:landed',
  conflict: 'queue:conflict',
  ejected: 'queue:ejected',
  needsOwner: 'queue:needs-owner',
  // Set aside for a person after a rollout: worse on the business metric alone (queue/rollout.mjs).
  held: 'queue:held',
  // A person's word that a change set aside may be rolled out again as it is (queue/rollout.mjs). Used once.
  again: 'queue:rollout-again',
};
const OUTCOME_LABELS = [LABEL.landed, LABEL.conflict, LABEL.ejected, LABEL.needsOwner, LABEL.held];

// WHY A PULL REQUEST LEAVES THE QUEUE. Two kinds, and the difference is a rule of this file.
// BLAME: the change is the reason. Each needs an answer that is `fail` (queue/failure.mjs): something
// said no and that was read. Driver.eject refuses one that comes with `pass`, `unknown` or nothing.
// WITHDRAWN: its author, or a person, took it out. Nobody is blamed and no answer is needed.
// test/queue-blame.test.mjs holds this list against every place in this file that ejects.
export const BLAME = Object.freeze({
  checks: [LABEL.ejected], risk: [LABEL.ejected], stacked: [LABEL.ejected], 'needs-owner': [LABEL.needsOwner],
  conflict: [LABEL.conflict], failed: [LABEL.ejected], production: [LABEL.ejected], 'ends-runner': [LABEL.ejected],
  held: [LABEL.held],
  // A commit that was set aside and comes back unchanged: the answer it stands on is the one already in the log.
  'held-unchanged': [LABEL.held],
  // A migration with no down, in a run that rolls out: read from the change's own tree. A person lands it.
  'contract-migration': [LABEL.needsOwner],
});
// The reasons that are a verdict of the pipeline on a change, or the evidence of a control. Each ends a row
// of runs that ended for the platform.
const VERDICT_REASONS = ['failed', 'production', 'ends-runner', 'held'];
// What the circuit breaker counts: verdicts, and not the evidence of a control (`ends-runner`).
const BREAKER_REASONS = ['failed', 'production', 'held'];
export const WITHDRAWN = Object.freeze(['head-moved', 'label-removed', 'closed']);

// Mutations of the driver that queue/selftest.mjs plants, each with the test case that must catch it.
export const DRIVER_FAULTS = {
  'land-without-validating': { caughtBy: 'T02', what: 'skips staging and treats the group as valid' },
  'skip-production': { caughtBy: 'T03', what: 'lands after staging without deploying the group to production' },
  'no-rollback': { caughtBy: 'T03', what: 'leaves production on a group that failed there' },
  'retry-production': { caughtBy: 'T03', what: 'retries a production verdict' },
  'eject-group': { caughtBy: 'T02', what: 'ejects every member of a failed group instead of splitting it' },
  'no-retry': { caughtBy: 'T08', what: 'ejects a single change on its first staging failure' },
  'retry-twice': { caughtBy: 'T09', what: 'retries a single change a second time' },
  'follow-renames': { caughtBy: 'T05', what: 'lets git move an edit across a rename instead of calling it a conflict' },
  'ignore-main-move': { caughtBy: 'T06', what: 'does not compare main with what the queue last left there' },
  'ignore-head-move': { caughtBy: 'T07', what: 'lands a member whose branch moved after validation' },
  'ignore-halt': { caughtBy: 'T10', what: 'admits and lands while the queue is halted' },
  'skip-tree-check': { caughtBy: 'T11', what: 'does not compare what landed with what was validated' },
  'breaker-off': { caughtBy: 'T12', what: 'never trips the circuit breaker' },
  'no-log': { caughtBy: 'T01', what: 'lands without writing the update log' },
  'forget-tag': { caughtBy: 'T01', what: 'lands without moving the production tag' },
  'no-recovery': { caughtBy: 'T13', what: 'ignores a group that an earlier run left unfinished' },
  'order-by-number': { caughtBy: 'T15', what: 'takes pull requests by number instead of by the time `queue` was added' },
  'ignore-checks': { caughtBy: 'T16', what: 'admits a pull request whose checks are not green' },
  // Named for the exercises in SICP 3.3.4 that they are the pipeline's form of: docs/sicp-framing.md.
  'exercise-3.31': { caughtBy: 'T25', what: 'takes a required check that has never run on a head as passed (a gate added later is not evaluated on what was already open)' },
  'exercise-3.32': { caughtBy: 'T26', what: 'takes the result that finished last as the verdict, whichever commit it was computed for' },
  'admit-workflow-changes': { caughtBy: 'T17', what: 'admits a pull request that changes the pipeline\'s own files' },
  'ignore-risk': { caughtBy: 'T18', what: 'admits a pull request that too few people have approved' },
  'trust-unattested': { caughtBy: 'T27', what: 'deploys on a green staging run without asking whether that run, and only it, vouches for the commit' },
  'trust-any-status': { caughtBy: 'T28', what: 'lands a commit that already carries a `queue` status the queue did not set' },
  'admit-stacked': { caughtBy: 'T24', what: 'admits a branch that carries another open pull request, landing that one unseen' },
  'stacked-by-head': { caughtBy: 'T34', what: 'asks only whether another pull request\'s present head is in the branch, so a pull request that has moved since no longer counts as carried' },
  // Lanes. `lanes`: the lanes a fault is planted in (the rest are planted in the main lane's driver only).
  'land-on-other-lane': { caughtBy: 'T29', lanes: ['main', 'lab'], what: 'lands a group on another lane\'s branch and production tag' },
  'deploy-to-other-production': { caughtBy: 'T29', lanes: ['main', 'lab'], what: 'deploys a group to another lane\'s production' },
  'admit-other-base': { caughtBy: 'T30', lanes: ['main', 'lab'], what: 'admits a pull request whose base is another lane\'s branch' },
  'group-in-other-namespace': { caughtBy: 'T31', lanes: ['main', 'lab'], what: 'pushes its group ref under another lane\'s prefix' },
  'reset-unvalidated': { caughtBy: 'T32', lanes: ['lab'], what: 'resets the lane to a commit staging never validated' },
  // The platform failing (queue/failure.mjs; docs/queue-model.md, section 13).
  'eject-on-infra': { caughtBy: 'T37', what: 'charges a run that gave no verdict to the group, as a failed gate' },
  'double-comment': { caughtBy: 'T36', what: 'posts a comment again without asking whether the first one arrived' },
  'forget-the-told': { caughtBy: 'T36', what: 'does not go back to a landing whose pull requests were never told' },
  'no-infra-limit': { caughtBy: 'T38', what: 'lets any number of runs in a row end on the platform without halting' },
  'retry-timeout': { caughtBy: 'T38', what: 'starts staging again in the same run after a status that never arrived' },
  'trust-deploy-report': { caughtBy: 'T39', what: 'lands on the deploy run\'s own report, without asking what production serves' },
  'no-infra-rollback': { caughtBy: 'T39', what: 'leaves production where a deploy that never verified put it' },
  'promote-on-no-data': { caughtBy: 'T41', what: 'lands when what production serves cannot be read' },
  'count-infra-in-breaker': { caughtBy: 'T42', what: 'counts the platform\'s failures toward the circuit breaker' },
  // Round two: answers that are neither yes nor no, a change that ends its runner, and what is owed.
  'blame-unknown': { caughtBy: 'T46', what: 'takes "the risk rule could not be run" and "the check has not reported" for a no, once a change is in a group' },
  'no-control': { caughtBy: 'T43', what: 'takes two runs with no verdict as the platform\'s, without asking the platform anything that has no change in it' },
  'eject-without-control': { caughtBy: 'T37', what: 'ejects a change for ending its runner while the base alone ends it too' },
  'no-bisect': { caughtBy: 'T44', what: 'does not split a group that gives no verdict while the base alone passes' },
  'forget-the-untold': { caughtBy: 'T47', what: 'does not go back to a pull request that was taken out, or landed, and never told' },
  'row-not-consecutive': { caughtBy: 'T48', what: 'counts platform-ended runs as a row even when runs that ended well came between them' },
  'lost-answer-is-refusal': { caughtBy: 'T48', what: 'takes a landing push whose answer was lost for a refused one' },
  'no-evidence-bound': { caughtBy: 'T76', what: 'goes on ejecting on evidence, change after change, with nothing landing in between' },
  'halt-settles': { caughtBy: 'T78', what: 'takes a halt for an outcome of the intent before it, so nothing puts production back and nothing says it is in doubt' },
  'die-when-unreachable': { caughtBy: 'T79', what: 'lets a remote that cannot be reached end the driver, instead of the run' },
  'control-gets-one-try': { caughtBy: 'T80', what: 'halts the queue when the control could not be started, as if it had run and given no report' },
  'door-open-while-busy': { caughtBy: 'T55', what: 'admits while a production run it did not start is queued or going' },
  'intent-hidden': { caughtBy: 'T53', what: 'takes the last record that is not a platform note for the state of production, so an ejection written after an intent hides it' },
  'any-control-will-do': { caughtBy: 'T52', what: 'takes a control that passed for another group, on another base, as the control before a change\'s own runs' },
  'unanswered-is-refused': { caughtBy: 'T54', what: 'takes a landing push that was not answered, and did not land, for a refusal, and does not send it again' },
  'build-by-the-clock': { caughtBy: 'T39', what: 'builds the same members on the same base into the same commit when the clock has not moved, so two staging runs come to vouch for one commit' },
  'count-rollback-too': { caughtBy: 'T51', what: 'counts a production verdict toward the circuit breaker twice: its rollback, and its ejection' },
  // A rollout judged on telemetry (queue/rollout.mjs; docs/rollout-model.md). Only the lab lane has one.
  'rollout-absolute-threshold': { caughtBy: 'T56', lanes: ['lab'], what: 'judges the candidate against a fixed error rate instead of against the stable slot over the same minutes' },
  'rollout-fail-on-unknown': { caughtBy: 'T57', lanes: ['lab'], what: 'reads telemetry that could not be read, or is not there, as a verdict on the change' },
  'rollout-promote-on-no-data': { caughtBy: 'T58', lanes: ['lab'], what: 'promotes a candidate the provider has no visits for' },
  'rollout-no-extension-limit': { caughtBy: 'T58', lanes: ['lab'], what: 'waits for more data without end instead of a bounded number of times' },
  'rollout-always-redeploy': { caughtBy: 'T59', lanes: ['lab'], what: 'rolls back by a new deployment while the stable slot still holds the build' },
  'rollout-hold-halts': { caughtBy: 'T60', lanes: ['lab'], what: 'stops the whole queue for a change that is worse on the business metric, when it was to be set aside' },
  'rollout-skip-marker': { caughtBy: 'T61', lanes: ['lab'], what: 'judges a candidate without a deployment marker that names its commit' },
  'rollout-count-probes': { caughtBy: 'T62', lanes: ['lab'], what: 'counts the pipeline\'s own verification traffic as visitors' },
  'rollout-pretend-rollback': { caughtBy: 'T66', lanes: ['lab'], what: 'moves traffic back past a migration that has no down, and records it as rolled back' },
  'rollout-held-not-counted': { caughtBy: 'T65', lanes: ['lab'], what: 'does not count a change set aside on a telemetry verdict toward the circuit breaker' },
  // Round three: what an independent read of the rollout found.
  'rollout-admit-contract': { caughtBy: 'T64', lanes: ['lab'], what: 'admits a change that carries a migration with no down to a rollout' },
  'rollout-halt-whole-group': { caughtBy: 'T60', lanes: ['lab'], what: 'halts on a group\'s business verdict without splitting it to find which change it is about' },
  'rollout-trust-counts': { caughtBy: 'T67', lanes: ['lab'], what: 'takes a count that is missing, or is not a number of visits, as zero' },
  'rollout-no-floor': { caughtBy: 'T67', lanes: ['lab'], what: 'passes a candidate against a stable slot that is itself failing' },
  'rollout-throw-splits': { caughtBy: 'T68', lanes: ['lab'], what: 'lets a throw in the middle of a rollout end the run with traffic still split' },
  'rollout-no-deadline': { caughtBy: 'T68', lanes: ['lab'], what: 'lets a rollout go on for as long as it likes' },
  'rollout-ignore-cancel': { caughtBy: 'T68', lanes: ['lab'], what: 'goes on with a rollout after the run was told to stop' },
  'rollout-door-open': { caughtBy: 'T75', lanes: ['lab'], what: 'admits while a candidate this run did not place is in a slot' },
  'rollout-override-spent-early': { caughtBy: 'T90', lanes: ['lab'], what: 'takes a person\'s word to roll a held commit out again as spent once it is written down, whether or not the rollout had an answer' },
  'rollout-anyone-overrides': { caughtBy: 'T90', lanes: ['lab'], what: 'takes the label of the change\'s author, or of a bot, for a person\'s word' },
  'rollout-clear-blind': { caughtBy: 'T91', lanes: ['lab'], what: 'clears on what production answers alone, with a candidate that takes no traffic still in a slot' },
  'rollout-held-by-number': { caughtBy: 'T92', lanes: ['lab'], what: 'knows a commit that was set aside by its pull request\'s number, so the same commit in another pull request is rolled out again' },
  'rollout-held-rollout-only': { caughtBy: 'T92', lanes: ['lab'], what: 'refuses a commit that was set aside only in a run asked for a rollout, so a run that was not lands it whole' },
  'rollout-recover-any-candidate': { caughtBy: 'T93', lanes: ['lab'], what: 'drops whatever candidate is in the slot when it recovers an unfinished group, and records it as that group\'s rollback' },
  'breaker-count-changes': { caughtBy: 'T94', what: 'counts a head once toward the breaker however many verdicts it was given' },
  'rollout-stop-after-placing': { caughtBy: 'T95', lanes: ['lab'], what: 'sees a stop only once a rollout is under way, so a stop during staging still places the candidate' },
  'rollout-any-settings': { caughtBy: 'T96', lanes: ['lab'], what: 'starts a rollout whose settings cannot be carried out' },
  'rollout-doubt-leaves-split': { caughtBy: 'T97', lanes: ['lab'], what: 'asks the git remote before moving any traffic back, and leaves the traffic split between two builds when it cannot be reached' },
  'git-words-on-a-list': { caughtBy: 'T98', lanes: ['lab'], what: 'takes a failure to read the git remote for the platform\'s only when its words are on a list, so a 429 or a closed connection ends the driver' },
  'rollout-rollback-may-throw': { caughtBy: 'T99', lanes: ['lab'], what: 'lets something thrown on the way back that is not a platform error end the driver, with the candidate keeping its traffic' },
  'rollout-remote-first': { caughtBy: 'T100', lanes: ['lab'], what: 'asks the git remote before moving the traffic back, so the candidate keeps its traffic for as long as the remote takes to fail' },
  'rollout-judge-stale': { caughtBy: 'T101', lanes: ['lab'], what: 'judges a step on counts that have not grown since the last look' },
  'rollout-guard-whole-deploy': { caughtBy: 'T102', lanes: ['lab'], what: 'halts as roll-forward-only on the way back from a whole deploy, in a run that was not asked for a rollout' },
  'rollout-trust-unlabelled': { caughtBy: 'T103', lanes: ['lab'], what: 'believes the rates when verification was sent and the provider counts none of it apart' },
  'rollout-door-asks-forge': { caughtBy: 'T104', lanes: ['lab'], what: 'leaves it to the forge to say whether a candidate sits in a slot' },
  'rollout-word-outlives-exit': { caughtBy: 'T105', lanes: ['lab'], what: 'lets a person\'s word to roll a commit out again stand after the change has left the queue' },
  'rollout-says-back-unverified': { caughtBy: 'T106', lanes: ['lab'], what: 'says the traffic is back without reading the router\'s answer or what production serves' },
  'rollout-reset-over-migration': { caughtBy: 'T66', lanes: ['lab'], what: 'resets the lane to a tree that does not carry a migration with no down that production\'s schema holds' },
  'rollout-blame-probe': { caughtBy: 'T69', lanes: ['lab'], what: 'takes a verification nobody answered, or the stable slot answered, for the candidate saying it is another commit' },
  'rollout-flag-recovery': { caughtBy: 'T71', lanes: ['lab'], what: 'puts a production left split back by deploying whole, when the recovering run was not asked for a rollout' },
  'rollout-blind-retry': { caughtBy: 'T72', lanes: ['lab'], what: 'asks the router to abandon again after a lost answer, without reading what the first call did' },
  'rollout-readmit-held': { caughtBy: 'T73', lanes: ['lab'], what: 'rolls out again, unchanged and unasked, a commit that was set aside' },
  'rollout-count-records': { caughtBy: 'T73', lanes: ['lab'], what: 'counts a commit toward the circuit breaker each time it is set aside on telemetry, not once' },
};

const list = (text, fallback) => (text === undefined || text === '' ? fallback : text.split(',').map((item) => item.trim()).filter(Boolean));
const count = (name, text, fallback) => {
  if (text === undefined || text === '') return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number, zero or more, got ${JSON.stringify(text)}`);
  return value;
};
const positive = (name, text, fallback) => {
  if (text === undefined || text === '') return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer, got ${JSON.stringify(text)}`);
  return value;
};

// Configuration, from repository variables passed in as environment. Nothing here is a secret.
export function config(env = {}, lane = LANES.main) {
  const mergeAfter = env.MERGE_AFTER || 'production';
  if (!['production', 'staging'].includes(mergeAfter)) throw new Error(`MERGE_AFTER must be production or staging, got ${JSON.stringify(mergeAfter)}`);
  const rollout = env.ROLLOUT || 'verify';
  if (!['verify', 'telemetry'].includes(rollout)) throw new Error(`ROLLOUT must be verify or telemetry, got ${JSON.stringify(rollout)}`);
  // One static site serves every visitor the same files: there are no two builds to weigh against each other.
  if (rollout === 'telemetry' && !lane.rollout) throw new Error(`ROLLOUT=telemetry is not for the ${lane.name} lane: its production cannot hold two builds and split traffic between them`);
  return {
    groupMax: positive('GROUP_MAX', env.GROUP_MAX, 4),
    mergeAfter,
    breakerWindow: positive('BREAKER_WINDOW', env.BREAKER_WINDOW, 10),
    breakerThreshold: positive('BREAKER_THRESHOLD', env.BREAKER_THRESHOLD, 3),
    // Checks that must be green on a pull request's head before it is admitted.
    // Every other check on the head must be green too; these must also be present.
    requiredChecks: list(env.REQUIRED_CHECKS, CHECKS.required),
    // Checks that are not a verdict on the change: the job that starts the queue, and the
    // pull request's own run of the risk rule, which is advice (the queue runs the rule itself).
    ignoredChecks: list(env.IGNORED_CHECKS, CHECKS.ignored),
    // Changes under these paths are the pipeline itself: the workflows (which the workflow token
    // may not push anyway) and, in the main lane, the queue's own code. A person lands them.
    protectedPaths: list(env.PROTECTED_PATHS, [...lane.protectedPaths]),
    atomic: env.QUEUE_ATOMIC !== '0',
    budgetMinutes: positive('DRAIN_BUDGET_MINUTES', env.DRAIN_BUDGET_MINUTES, 300),
    // The platform failing (queue/failure.mjs). Every one of these is a bound on a retry or a wait.
    // How many times one call to the forge that is safe to repeat is asked again.
    askRetries: count('ASK_RETRIES', env.ASK_RETRIES, 2),
    // How many times in one run a group is built and validated again after staging gave no verdict.
    infraRetries: count('INFRA_RETRIES', env.INFRA_RETRIES, 1),
    // Runs in a row that may end on the platform before the queue halts for a person.
    infraLimit: positive('INFRA_LIMIT', env.INFRA_LIMIT, 3),
    // Changes ejected on evidence (`ends-runner`), one after another with no landing between, before the
    // queue stops believing the evidence and halts: a fault that spares the bare base looks like every change.
    evidenceLimit: positive('EVIDENCE_LIMIT', env.EVIDENCE_LIMIT, 2),
    // How long a required check may stay unreported on a queued head before its author is told.
    pendingMinutes: positive('PENDING_MINUTES', env.PENDING_MINUTES, 120),
    // What "deploy and verify" is in this lane: `verify` (the build, whole, then asked what it serves) or
    // `telemetry` (a rollout in steps, judged against the stable slot; queue/rollout.mjs).
    rollout,
    roll: rollout === 'telemetry' ? rolloutSettings(env) : null,
    // Where a change declares its migrations: one file each under this prefix, {"kind": "expand"} if it has a
    // down. The stand-in's builds read the same files (queue/production-fake.mjs).
    migrations: env.ROLLOUT_MIGRATIONS || 'plant/migration-',
  };
}

// Where in a run the platform failed: what an `infra` record's `where` may say. A forge names the call
// that failed; the driver says which of these it was part of.
const PHASES = ['checkpoint', 'admission', 'staging', 'production', 'rollback', 'announce'];
const during = async (phase, work) => {
  try { return await work(); } catch (error) {
    if (isInfra(error) && !PHASES.includes(error.where)) error.where = phase;
    throw error;
  }
};

// The intent of a group whose outcome nothing in the log records: production is in doubt. An intent is
// settled by a landing, a rollback, a clear or a reset after it, and by nothing else: an ejection,
// a platform note, a control or a telling written after it says nothing about where production is. (Until
// 2026-12-25 recovery looked at the last record that was not `infra`, so a member taken out for a moved
// head, between the intent and a rollback that could not be carried out, hid the intent.)
// A halt is not on the list: it stops the queue, and resolves nothing about production. (It was, until
// 2026-12-26: a halt written over an intent ended recovery while its own words said a run would recover.)
const SETTLES = (fault) => ['landed', 'rolled-back', 'clear', 'reset', ...(fault === 'halt-settles' ? ['halt'] : [])];
export function unsettled(records, fault = '') {
  const at = records.map((r) => r.kind).lastIndexOf('intent');
  if (at < 0 || records.slice(at + 1).some((r) => SETTLES(fault).includes(r.kind))) return null;
  return records[at];
}

// Who may say that a commit set aside on a telemetry verdict is to be rolled out again as it is: somebody
// the forge can name, who is not the change's author (their label is the same wish that queued it) and is
// not a bot (an account whose name ends in `[bot]`, as the forge writes an app's).
export const isPerson = (who, author) => typeof who === 'string' && who.trim() !== '' && who !== author && !/\[bot\]$/i.test(who);

// Thrown to end a run in a recorded state; not an error.
class Stop extends Error { constructor(state) { super(state); this.state = state; } }

const short = (sha) => String(sha).slice(0, 7);
const numbers = (members) => members.map((m) => `#${m.number}`).join(', ');
const brief = (members) => members.map((m) => ({ number: m.number, head: m.head, ...(m.commit ? { commit: m.commit } : {}) }));

export class Driver {
  // hooks are for tests only: they plant a crash or a concurrent writer at a named point.
  constructor({ git, forge, cfg, say = console.log, fault = '', hooks = {}, now, clock = () => Date.now(), lane = git.lane }) {
    if (fault && !DRIVER_FAULTS[fault]) throw new Error(`unknown driver fault: ${fault}`);
    if (git.lane !== lane) throw new Error(`the driver is for the ${lane.name} lane and its git is for ${git.lane.name}`);
    Object.assign(this, { git, cfg: cfg || config({}, lane), say, fault, hooks, lane, clock });
    this.forge = this.patient(forge);
    this.refs = lane.refs;
    this.branch = lane.branch;
    this.log = new UpdateLog(git, now);
    this.infraLeft = this.cfg.infraRetries;
    this.controls = [];   // the control runs that passed in this run of the driver, for the planted fault that misuses them
    this.builds = 0;      // how many group commits this run has built
    this.leftOut = new Set();   // pull requests left out of a group in this run because a check had not reported
  }

  // The forge, asked patiently. A call that is safe to repeat (a read; a label or a status, which
  // say the same thing the second time) is asked again, ASK_RETRIES times, when the platform fails.
  // A comment is not safe to repeat: the first one may have arrived. It carries a key, and before
  // it is posted again the forge is asked whether a comment with that key is there. Starting a
  // workflow is never repeated here: validate and deploy are the driver's to decide about.
  patient(forge) {
    // Of a rollout's calls: the reads, and the one that says the same thing the second time (the weight to a
    // number). Abandoning a candidate is NOT here: it takes migrations back out, so after an answer that was
    // lost the state is read before anything is asked again (rollback()).
    const REPEATABLE = new Set(['queued', 'openHeads', 'pr', 'checks', 'lastReported', 'risk', 'label', 'statuses', 'setStatus', 'productionServing', 'productionBusy', 'commented', 'markers', 'telemetry', 'slots', 'weight', 'labelledBy']);
    const again = async (name, tries, error) => {
      if (!isInfra(error) || !error.again || tries >= this.cfg.askRetries) throw error;
      this.say(`queue: ${name}: ${error.detail}; asking again (${tries + 1} of ${this.cfg.askRetries})`);
      await forge.wait(2000 * (tries + 1));
    };
    const repeat = (name) => async (...args) => {
      for (let tries = 0; ; tries++) {
        try { return await forge[name](...args); } catch (error) { await again(name, tries, error); }
      }
    };
    const comment = async (number, body, key) => {
      for (let tries = 0; ; tries++) {
        try { return await forge.comment(number, body, key); } catch (error) {
          await again('comment', tries, error);
          if (key && this.fault !== 'double-comment' && await repeat('commented')(number, key)) return undefined;
        }
      }
    };
    return new Proxy(forge, {
      get: (target, name) => {
        if (name === 'comment') return comment;
        if (REPEATABLE.has(name) && typeof target[name] === 'function') return repeat(name);
        const value = target[name];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  // Only the planted lane faults ask for this: the lane this driver must never touch.
  otherLane() { return otherLanes(this.lane)[0]; }

  // ---- the queue: idle -> admitting -> (one group) -> ... -> idle | halted

  async run() {
    if (this.cfg.mergeAfter !== 'production') {
      throw new Error('MERGE_AFTER=staging is designed (docs/queue-model.md) and not built: the driver only lands what production has served');
    }
    // A rollout that was asked for and cannot be carried out is refused, loudly: verifying the old way
    // in its place would be a control that reads as operating and is not.
    if (this.rollsOut() && !this.forge.rollsOut?.(this.lane)) {
      throw new Error(`ROLLOUT=telemetry: this forge cannot hold two builds in the ${this.lane.name} lane's production and split traffic between them. It is built for the local stand-in (queue/production-fake.mjs); docs/rollout-model.md says what the workflow would need.`);
    }
    // Settings that could not be carried out are refused here, before anything is validated or placed.
    const wrong = this.rollsOut() && this.fault !== 'rollout-any-settings' ? unworkable(this.cfg.roll) : '';
    if (wrong) throw new Error(wrong);
    const started = Date.now();
    try {
      this.fresh('checkpoint');
      // A lane that follows another has no branch until its first reset. That is nothing to do, not something wrong.
      if (this.lane.resetsTo && !this.git.ref(this.refs.branch)) {
        this.say(`queue: the ${this.lane.name} lane has no branch yet (${this.branch}); a reset creates it`);
        return { state: 'absent' };
      }
      if (this.halted()) throw new Stop('halted');
      await during('rollback', () => this.recover());
      this.sweep();
      await during('announce', () => this.settle());
      for (;;) {
        await during('checkpoint', () => this.checkpoint());
        const batch = await during('admission', () => this.admit());
        if (!batch.length) return this.steady('idle');
        await this.attempt(batch, { retries: 0, split: false });
        if (Date.now() - started > this.cfg.budgetMinutes * 60000) { await this.forge.continueLater(this.lane); return this.steady('continued'); }
      }
    } catch (error) {
      let stop = error;
      // The platform failed and nothing more can be done in this run. That is a recorded end, not a crash.
      if (isInfra(error)) { try { await this.ended(error); stop = new Stop('infra'); } catch (inner) { stop = inner; } }
      if (!(stop instanceof Stop)) throw stop;
      return this.report(stop.state, isInfra(error) ? error.what : undefined);
    }
  }

  // The run ends without the platform having failed it. If runs before it did, the row is over.
  steady(state) {
    const row = this.infraRuns(this.log.records());
    if (row > 0) this.log.append({ kind: 'infra-end', after: row });
    return this.report(state);
  }

  report(state, what) {
    const halt = this.haltRecord();
    this.say(state === 'halted' ? `queue: HALTED (${halt?.reason || 'unknown'}): ${halt?.detail || ''}` : `queue: ${state}`);
    return { state, reason: state === 'halted' ? halt?.reason : what };
  }

  // ---- the platform failing

  // How many runs in a row, up to now, ended because the platform failed. A run that ended any other
  // way ends the row (it writes `infra-end` if there was one to end), and so does a record that shows
  // the pipeline gave a verdict or finished something.
  infraRuns(records) {
    let runs = 0;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (r.kind === 'infra' && r.ended) runs++;
      // `infra-end`: a run that ended without the platform failing. In a row means one after another.
      else if (r.kind === 'infra-end' && this.fault !== 'row-not-consecutive') break;
      else if (['landed', 'split', 'retry', 'clear', 'reset'].includes(r.kind) || (r.kind === 'ejected' && VERDICT_REASONS.includes(r.reason))) break;
    }
    return runs;
  }

  // One line in the log for a platform failure. `ended`: the run stopped for it.
  note(error, fields = {}) {
    return this.log.append({ kind: 'infra', class: CLASS.infra, where: error.where || 'unknown', what: error.what, detail: error.detail, ...(error.prs ? { prs: error.prs } : {}), ...(error.run ? { run: error.run } : {}), ...fields });
  }

  // The run ends here, for something that is not a verdict on any change. Nothing is ejected and
  // what was queued is still queued. INFRA_LIMIT such runs in a row and the queue halts: a queue
  // that cannot get a verdict is not operating, and that is a state for a person, not a silent stall.
  async ended(error) {
    // With the remote unreachable there is nowhere to write the record. The run still ends as a run, and says so.
    let reached = error.what !== 'remote-unreachable';
    if (reached) { try { this.fresh('checkpoint'); } catch (failure) { if (!isInfra(failure)) throw failure; reached = false; } }
    if (!reached) {
      if (this.fault === 'die-when-unreachable') throw new Error(error.message);
      this.say(`queue: INFRA (${error.what}) at ${error.where || 'unknown'}: ${error.detail}. This could not be recorded: the log is on the remote, and the remote cannot be reached. What the log already holds stands, and the next run reads it.`);
      return;
    }
    const row = this.infraRuns(this.log.records()) + 1;
    this.note(error, { ended: true, row });
    const owed = this.owed().length;
    this.say(`queue: INFRA (${error.what}) at ${error.where || 'unknown'}: ${error.detail}. The platform's failure is held against no change.${owed ? ` ${owed} pull request(s) left the queue or landed and could not be told; the next run tells them.` : ''} ${row} run(s) one after another ended this way (limit ${this.cfg.infraLimit}). Nothing asks for the next run: it is the schedule's, or a person's (gh workflow run ${WORKFLOWS.drain} --ref main${this.lane.name === 'main' ? '' : ` -f lane=${this.lane.name}`}).`);
    if (row >= this.cfg.infraLimit && this.fault !== 'no-infra-limit') {
      const doubt = unsettled(this.log.records(), this.fault);
      const out = this.wayOut();
      await this.halt('infra', `${row} runs one after another ended because the platform failed, the last at ${error.where || 'unknown'} (${error.what}): ${String(error.detail).replace(/\.? Production is in doubt.*$/, '')}. The platform's failure is held against no change.${doubt ? ` PRODUCTION IS IN DOUBT: group ${doubt.group_head} was being deployed and has no outcome on record, and while the queue is halted no run will put it back.` : ''} To get out: ${out}${await this.candidateLeft()}`);
    }
  }

  // What a person does to get a halted lane out, as commands. A clear is refused unless production serves the
  // branch, so the branch is deployed by hand first; T78 does exactly this.
  wayOut() {
    const lab = this.lane.name !== 'main';
    return `deploy ${this.branch} by hand (gh workflow run ${lab ? WORKFLOWS.labProduction : WORKFLOWS.production} --ref main -f mode=sync -f sha=$(git rev-parse origin/${this.branch})), then clear (gh workflow run ${WORKFLOWS.drain} --ref main${lab ? ` -f lane=${this.lane.name}` : ''} -f action=clear -f reason='...').`;
  }

  // For a halt's words, in a lane whose production has slots: is a candidate in one? A clear is refused
  // while one is (clear()), so the halt has to say so, and that the deployment it has just printed is what
  // removes it: otherwise its "then clear" leads nowhere. If the slots cannot be read either, it says that.
  async candidateLeft() {
    if (!this.forge.rollsOut?.(this.lane)) return '';
    let slots = null;
    try { slots = await this.slotsOf(); } catch (error) {
      if (!isInfra(error)) throw error;
      return ` What production's slots hold could not be read (${error.detail}). A clear is refused while a candidate is in one, and says what removes it.`;
    }
    if (!slots?.candidate) return '';
    return ` Note that ${this.candidateWords(slots)}, and a clear is refused while one is: the deployment above replaces what is in both slots, so it comes first. If that candidate is a rollout somebody is carrying out, let it end instead.`;
  }

  candidateWords(slots) {
    return `a candidate (${short(slots.candidate)}${slots.by ? `, placed by ${slots.by}` : ''}, taking ${slots.weight}% of traffic) is in a slot of the ${this.lane.name} lane's production`;
  }

  // The remote, read. A remote that cannot be reached is the platform's failure like any other, but one that
  // nothing can be decided or recorded on: production is left exactly as it is (`doubt`), and the run ends.
  fresh(where) {
    try { this.git.sync(); } catch (error) {
      const words = String(error.message || '').split('\n').filter(Boolean).slice(-1)[0];
      // The words git has for "could not be reached".
      const listed = /Failed to connect|Could not resolve|Couldn't connect|Connection (reset|timed out|refused)|timed out|no answer from the remote|returned error: 50/.test(error.message);
      // And every other way a command that talks to the remote can fail: a 429, a 403, a refused login, a
      // connection closed without a word. As for `gh`, what is not known for an answer is the platform's. (Until
      // 2026-12-27 only the words on the list were, and anything else ended the driver where it stood: in the
      // middle of a rollout, with the traffic split.) A failure of a command that does not talk to the remote
      // is still a bug, and still thrown.
      const platform = listed || (error.remote === true && this.fault !== 'git-words-on-a-list');
      if (this.fault === 'die-when-unreachable' || !platform) throw error;
      throw Object.assign(new InfraError('remote-unreachable', listed ? `the git remote could not be reached (${words})` : `the git remote could not be read: it failed in words that are no answer this knows (${words})`, { where }), { doubt: true });
    }
  }

  // Changes ejected on evidence, one after another, with no landing since: the newest last.
  evidenceStreak(records) {
    const streak = [];
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (['landed', 'clear', 'reset'].includes(r.kind)) break;
      if (r.kind === 'ejected' && r.reason === 'ends-runner') streak.unshift(r);
    }
    return streak;
  }

  // What the log says is owed: a pull request that was taken out, or landed, and could not be told, with
  // no `told` record after it.
  owed() {
    const records = this.log.records();
    const done = new Set(records.filter((r) => r.kind === 'told').map((r) => r.of));
    return records.filter((r) => r.untold && !done.has(r.seq));
  }

  // Finish what an earlier run could not: tell each pull request the log says was never told, and set
  // its labels. The record is the intent; a `told` record closes it; the comment's key keeps a second
  // telling from being a second comment. Then the one case no record covers: a driver that died between
  // the landing push and the telling leaves the last landing's members without their label.
  async settle() {
    if (this.fault === 'forget-the-untold') return;
    const records = this.log.records();
    for (const owed of this.owed()) {
      const landed = owed.kind === 'infra' ? records[owed.landed - 1] : null;
      if (landed) {
        this.say(`queue: ${numbers(owed.prs)} landed in record ${landed.seq} and could not be told; telling ${owed.prs.length > 1 ? 'them' : 'it'} now`);
        await this.announce(owed.prs, landed.main, landed.seq, { again: true });
      } else if (owed.kind === 'ejected') {
        const [member] = owed.prs;
        const now = await this.forge.pr(member.number);
        // Still the head that was judged: finish taking it out. (If its author put `queue` back on this same
        // head in between, it comes off again, with the old words: a known limit, in docs/queue-model.md.)
        if (now.state === 'open' && now.head === member.head) {
          this.say(`queue: #${member.number} left the queue in record ${owed.seq} (${owed.reason}) and could not be told; telling it now`);
          await this.forge.label(member.number, { add: BLAME[owed.reason] || [], remove: [LABEL.queue] });
          if (!(await this.forge.commented(member.number, owed.untold))) await this.forge.comment(member.number, owed.comment, owed.untold);
        }
      }
      this.log.append({ kind: 'told', of: owed.seq, prs: owed.prs });
    }
    if (this.fault === 'forget-the-told') return;
    const last = [...records].reverse().find((r) => r.kind === 'landed');
    if (!last) return;
    for (const member of last.prs) {
      if ((await this.forge.pr(member.number)).labels.includes(LABEL.landed)) continue;
      this.say(`queue: #${member.number} landed in record ${last.seq} and was never told; telling it now`);
      await this.announce([member], last.main, last.seq, { again: true });
    }
  }

  halted() { return this.fault !== 'ignore-halt' && this.git.ref(this.refs.halt) !== null; }

  haltRecord() { return this.git.ref(this.refs.halt) ? [...this.log.records()].reverse().find((r) => r.kind === 'halt') : null; }

  // I8: a halt is a recorded state. It is written with its log record in one push and ends the run.
  async halt(reason, detail) {
    this.git.sync();
    const prepared = this.log.prepare({ kind: 'halt', reason, detail, main: this.git.ref(this.refs.branch), production: this.git.ref(this.refs.production) });
    const pushed = this.git.push([this.log.update(prepared), { ref: this.refs.halt, to: prepared.commit }], { atomic: true });
    if (!pushed.ok) throw new Error(`could not record the halt (${reason}: ${detail})\n${pushed.text}`);
    this.git.sync();
    throw new Stop('halted');
  }

  // Before admitting and before production is touched: is the queue halted, and is the
  // estate what the queue last left? (I1, I3, I4, I8)
  async checkpoint() {
    this.fresh('checkpoint');
    if (this.halted()) throw new Stop('halted');
    // A run that rolls out and was told to stop goes no further: this is asked before admitting and again
    // before production is touched, so a stop that arrives during staging places nothing.
    if (this.cancelled && this.rollsOut() && this.fault !== 'rollout-stop-after-placing') throw new InfraError('run-cancelled', `the run was told to stop (${this.cancelled}) before anything of this group was placed in production`, { where: 'checkpoint' });
    const main = this.git.ref(this.refs.branch);
    const production = this.git.ref(this.refs.production);
    const b = this.branch;
    if (!main) throw new Error(`the remote has no ${b}`);
    const baseline = [...this.log.records()].reverse().find((r) => ['landed', 'clear', 'reset'].includes(r.kind));
    const sameTree = production && this.git.tree(main) === this.git.tree(production);
    // No baseline is never assumed to mean "first run": a deleted log looks the same. A person says so, with `clear`.
    if (!baseline) await this.halt('no-baseline', `the update log has no record of where the queue left ${b} (${main}); clear the queue to give it one`);
    if (this.fault !== 'ignore-main-move' && main !== baseline.main) {
      await this.halt('main-moved', `${b} is ${main}; the queue last left it at ${baseline.main} (record ${baseline.seq}). Something else moved it.`);
    }
    if (!sameTree) await this.halt('production-differs', `${b} (${main}) and the production tag (${production}) hold different trees`);
    // A production run that is queued or going was not started by this run (this is asked before it starts
    // any): one asked for by an earlier run and never seen, appearing late, or a person's. Production is about
    // to change under the queue, so the door stays shut until that run has ended.
    const going = this.fault === 'door-open-while-busy' ? [] : await this.forge.productionBusy(this.lane);
    // Where production has slots, a candidate in one is a rollout that is going, at any weight: at none, what
    // production answers does not show it, and placing or deploying over it would end it unjudged. The forge
    // is asked which production RUNS are going and may know nothing of slots, so this is the driver's own
    // question, asked of the slots, whatever this run was told about rollouts.
    const slots = ['rollout-door-open', 'rollout-door-asks-forge'].includes(this.fault) ? null : await this.slotsOf();
    const busy = slots?.candidate ? [...going, slots.by || `candidate ${short(slots.candidate)}`] : going;
    if (busy.length) throw new InfraError('production-busy', `a production run that this run did not start is queued or in progress (run ${busy.join(', ')}), so nothing was admitted and nothing was deployed`, { where: 'checkpoint' });
    const serving = await this.forge.productionServing(this.lane);
    if (!serving) throw new InfraError('observation-unavailable', 'what production serves could not be read, so nothing was admitted and nothing was deployed', { where: 'checkpoint' });
    if (serving !== production) await this.halt('production-drift', `production serves ${serving}; the production tag is ${production}`);
  }

  // A run that died between writing its intent and its outcome left production in doubt.
  // The intent record says what it was doing; the refs say how far it got.
  async recover() {
    // An intent with no outcome after it stands, whatever else was written since.
    const records = this.log.records();
    const last = this.fault === 'intent-hidden' ? records.filter((r) => r.kind !== 'infra').at(-1) : unsettled(records, this.fault);
    if (!last || last.kind !== 'intent' || this.fault === 'no-recovery') return;
    const main = this.git.ref(this.refs.branch);
    const production = this.git.ref(this.refs.production);
    const members = last.prs;
    if (main === last.group_head) {
      // main moved and the run died before the tag or the record: finish the landing.
      this.say(`queue: recovering group ${short(last.group_head)}: ${this.branch} has it; completing the tag and the record`);
      const prepared = this.log.prepare({
        kind: 'landed', recovered: true, prs: members, old_main: last.base, main, group_head: last.group_head,
        production_old: last.production, production: main, staging_run: last.staging_run, staging_attempt: last.staging_attempt ?? null, digest: last.digest,
      });
      const updates = [this.log.update(prepared)];
      if (production !== main) updates.unshift({ ref: this.refs.production, to: main, expect: production || ZERO });
      const pushed = this.git.push(updates, { atomic: true });
      if (!pushed.ok) throw new Error(`recovery could not complete the landing of ${last.group_head}\n${pushed.text}`);
      this.git.sync();
      await this.told(members, main);
    } else if (main === last.base && production === last.production) {
      // Only what that group left is put back. Another build in the candidate slot is somebody else's
      // rollout: it is left where it is, nothing is recorded as this group's rollback, and the door (which
      // is asked next) answers that production is busy. The intent stands until that rollout has ended.
      const slots = this.fault === 'rollout-recover-any-candidate' ? null : await this.slotsOf();
      if (slots?.candidate && slots.candidate !== last.group_head) {
        this.say(`queue: recovering group ${short(last.group_head)}: the candidate in production's slot is ${short(slots.candidate)}${slots.by ? ` (placed by ${slots.by})` : ''}, not this group's; leaving it, and recording nothing as rolled back`);
        return;
      }
      this.say(`queue: recovering group ${short(last.group_head)}: it never landed; putting production back on ${short(production)}`);
      // Always redeploy, even if the public URL still shows the tag: the dead run's deploy may be
      // in flight, and the rollback queues behind it in the production workflow's concurrency group.
      await this.rollback({ head: last.group_head, members }, 'recovered');
    } else {
      await this.halt('main-moved', `an unfinished group (record ${last.seq}) expected ${this.branch} at ${last.base} or ${last.group_head} and the production tag at ${last.production}; found ${main} and ${production}`);
    }
  }

  // Group refs left by a run that died. Only one driver runs, so any that exist are stale.
  sweep() {
    const stale = this.git.remoteGroupRefs();
    if (stale.length) this.git.push(stale.map((ref) => ({ ref, to: null })));
  }

  // ---- admission

  // Changes ejected for a verdict, within the last BREAKER_WINDOW landings: one for each change. When there
  // are more than BREAKER_THRESHOLD the queue is NOT stopped: it goes on in groups of one, with every
  // change's risk tier raised by one, until someone clears the breaker. Nothing a change does halts the
  // queue; what halts it is the estate not being what the queue left, and the platform (section 13).
  breakerTripped(records) {
    const lastIndex = (kind) => records.map((r) => r.kind).lastIndexOf(kind);
    const cleared = lastIndex('breaker-clear');
    if (lastIndex('breaker-trip') > cleared) return true;
    let from = 0;
    let landings = 0;
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i].kind === 'landed' && ++landings === this.cfg.breakerWindow) { from = i; break; }
    }
    const window = records.slice(Math.max(from, cleared + 1));
    // Only verdicts count. The platform's failures (`infra` records, and a rollback made for one) do not:
    // they say nothing about the changes, and they have a limit of their own (INFRA_LIMIT).
    const infra = (r) => this.fault === 'count-infra-in-breaker' && ((r.kind === 'infra') || (r.kind === 'rolled-back' && r.reason === 'infra'));
    // One for each change a verdict (or the evidence of a control) took out, and nothing else. Until
    // 2026-12-24 a production rollback counted as well, so one change that failed in production counted
    // twice: for its rollback, and for its ejection.
    const twice = (r) => this.fault === 'count-rollback-too' && r.kind === 'rolled-back' && r.reason === 'production' && !r.split;
    // `ends-runner` is not counted: it is evidence, not a verdict, and if the evidence is ever wrong it was the platform.
    // A change set aside on a telemetry verdict (`held`) is counted: something was read that said no.
    // Telemetry that was unknown is not: it ejects nobody, so there is nothing here to count.
    const reasons = this.fault === 'rollout-held-not-counted' ? ['failed', 'production'] : BREAKER_REASONS;
    // A verdict counts each time it is given, as it always did: a head that fails a gate, is labelled again
    // as it was and fails again is two. One thing is counted once however often: the same commit set aside
    // on telemetry (`held`), because the second time is a person asking for the same answer about the same
    // build, not a second failure. No run that is not a rollout writes `held`, so nothing else's count moves.
    const seen = new Set();
    const once = (r) => {
      if (r.reason !== 'held' && this.fault !== 'breaker-count-changes') return true;
      if (this.fault === 'rollout-count-records') return true;
      const key = (r.prs || []).map((pr) => pr.head).join('+');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    };
    const count = window.filter((r) => (r.kind === 'ejected' && reasons.includes(r.reason) && once(r)) || twice(r) || infra(r)).length;
    if (count <= this.cfg.breakerThreshold || this.fault === 'breaker-off') return false;
    this.log.append({ kind: 'breaker-trip', count, threshold: this.cfg.breakerThreshold, window: this.cfg.breakerWindow });
    this.say(`queue: circuit breaker tripped: ${count} real failures and production rollbacks within the last ${this.cfg.breakerWindow} landings (threshold ${this.cfg.breakerThreshold}); groups of one until it is cleared`);
    return true;
  }

  // Results are asked for by commit, never by pull request: a slow result for an older head can finish
  // after the newer head's, and it is not about this head. (Exercise 3.32: an action that carries an old
  // value, run last, leaves the output wrong.)
  checksOf({ number, head }) { return this.fault === 'exercise-3.32' ? this.forge.lastReported(number) : this.forge.checks(head); }

  // The checks on a head, as one answer. fail: one of them concluded in failure, which is a verdict.
  // unknown: one is still running, or never reported, or ended in a way that is no verdict (cancelled,
  // timed out, stale: the forge gives those as `pending`). pass: all green, the required ones present.
  checkState(checks) {
    const names = Object.keys(checks).filter((name) => !this.cfg.ignoredChecks.includes(name));
    const failed = names.filter((name) => checks[name] === 'failure');
    if (failed.length) return fail({ failed });
    // A required check that is absent has not passed: it has not run. (Exercise 3.31: a gate added to a
    // wire must be run on the wire's present value, or its output is whatever it started as.)
    const missing = this.fault === 'exercise-3.31' ? [] : this.cfg.requiredChecks.filter((name) => checks[name] !== 'success');
    if (missing.length || names.some((name) => checks[name] !== 'success')) return unknown({ missing });
    return pass();
  }

  // The risk rule, asked patiently: "could not be computed" is asked again before it is taken for an answer.
  async riskOf(number, raise) {
    for (let tries = 0; ; tries++) {
      const risk = await this.forge.risk(number, { raise });
      if (verdictOf(risk) !== VERDICT.unknown || tries >= this.cfg.askRetries) return risk;
      await this.forge.wait(2000 * (tries + 1));
    }
  }

  // Up to GROUP_MAX of the oldest labelled pull requests that are ready. One that is
  // not ready yet (a draft, a check still running) keeps its place and is passed over.
  async admit() {
    const tripped = this.breakerTripped(this.log.records());
    const max = tripped ? 1 : this.cfg.groupMax;
    // A tripped breaker also raises every change's risk tier one step. The state lives in
    // the queue's log, and is handed to the rule; the rule's own file is not edited.
    const raise = tripped ? 1 : 0;
    const main = this.git.ref(this.refs.branch);
    const isRevert = (pr) => pr.labels.includes(LABEL.first) && /^revert\b/i.test(pr.title);
    // A pull request belongs to the lane whose branch is its base, and to no other.
    const queued = (await this.forge.queued()).filter((pr) => pr.base === this.branch || this.fault === 'admit-other-base');
    const open = queued.length ? await this.forge.openHeads() : [];
    const commits = new Map();   // what each open pull request has beyond the lane's branch, worked out once a run
    if (this.fault === 'order-by-number') queued.sort((a, b) => a.number - b.number);
    else queued.sort((a, b) => isRevert(b) - isRevert(a) || a.labeledAt - b.labeledAt || a.number - b.number);
    const batch = [];
    for (const pr of queued) {
      if (batch.length === max) break;
      if (pr.draft) continue;
      // Left out of a group earlier in this run for a check that had not reported: its turn is the next run's.
      // Without this, a head that is admitted and at once found not ready would be admitted again, for ever.
      if (this.leftOut.has(pr.number)) continue;
      const checks = this.checkState(await this.checksOf(pr));
      if (this.fault !== 'ignore-checks') {
        if (blames(checks)) { await this.eject(pr, 'checks', { checks: checks.failed }, checks); continue; }
        if (verdictOf(checks) === VERDICT.unknown) { await this.waiting(pr, checks); continue; }
      }
      // The risk rule is run here, from main's copy of it. The pull request's own run is advice.
      const risk = this.fault === 'ignore-risk' ? pass() : await this.riskOf(pr.number, raise);
      if (blames(risk)) { await this.eject(pr, 'risk', { text: risk.text }, risk); continue; }
      if (verdictOf(risk) === VERDICT.unknown) { await this.waiting(pr, { rule: String(risk.text).split('\n')[0] }); continue; }
      if (this.git.fetchHead(pr.fetchRef) !== pr.head) continue;
      if (this.git.isAncestor(pr.head, main)) { await this.forge.label(pr.number, { remove: [LABEL.queue] }); continue; }
      // A branch that carries another open pull request's commits would land them too, unseen.
      const carried = this.stackedOn(pr, open, main, commits);
      if (!carried) { this.say(`queue: #${pr.number} passed over: the commits of another open pull request could not be read, so it cannot be said whether this one carries them`); continue; }
      if (carried.length) { await this.eject(pr, 'stacked', { against: numbers(carried) }, fail({ carried: carried.map((other) => other.number) })); continue; }
      const paths = this.git.changedPaths(main, pr.head);
      const guarded = paths.filter((path) => this.cfg.protectedPaths.some((prefix) => path.startsWith(prefix)));
      if (guarded.length && this.fault !== 'admit-workflow-changes') { await this.eject(pr, 'needs-owner', { paths: guarded }, fail({ paths: guarded })); continue; }
      if (this.rollsOut()) {
        // A migration with no down removes the way back from a rollout the moment it is applied, so a change
        // that carries one is not rolled out at all. It is read from the change's own tree, before staging.
        const noDown = this.fault === 'rollout-admit-contract' ? [] : this.migrationsOf(pr.head, paths).filter((migration) => !migration.reversible).map((migration) => migration.id);
        if (noDown.length) { await this.eject(pr, 'contract-migration', { migrations: noDown }, fail({ migrations: noDown })); continue; }
      }
      // A commit that was set aside on a telemetry verdict and comes back as it was would be judged the same
      // way, at the cost of another share of visitors; landed whole by a run that was not asked for a rollout,
      // it would not be judged at all. The verdict was about the commit, so the commit is what is looked for:
      // in any pull request, and whatever this run was asked for. It waits for a new commit, or a person's word.
      const held = this.heldBefore(pr);
      if (held) {
        const word = this.wordFor(held, pr);
        if (word) this.say(`queue: #${pr.number} was set aside in record ${held.seq}; ${word.by} asked for it to be rolled out again (record ${word.seq}) and that has had no answer yet, so the word stands`);
        else {
          const who = pr.labels.includes(LABEL.again) && this.forge.labelledBy ? await this.forge.labelledBy(pr.number, LABEL.again) : null;
          // A person: somebody the forge can name, who is not the change's author and is not a bot.
          const person = this.fault === 'rollout-anyone-overrides' ? Boolean(who) : isPerson(who, pr.author);
          if (!person) { await this.eject(pr, 'held-unchanged', { record: held.seq, by: who || null }, fail({ record: held.seq })); continue; }
          // The word is written down here and is spent only by the answer it buys (wordFor()): a run that
          // ends for the platform before the rollout has one leaves it standing.
          this.log.append({ kind: 'override', reason: 'held', prs: brief([pr]), by: who, of: held.seq, ...(pr.labeledAt !== undefined ? { queued: pr.labeledAt } : {}) });
          this.say(`queue: #${pr.number} was set aside in record ${held.seq} and has not changed; ${who} asked for it to be rolled out again`);
        }
      }
      // What an earlier turn left on it, and a word to roll out again that was not needed this time.
      const stale = pr.labels.filter((label) => OUTCOME_LABELS.includes(label) || label === LABEL.again);
      if (stale.length) await this.forge.label(pr.number, { remove: stale });
      batch.push({ number: pr.number, title: pr.title, head: pr.head, paths, raise });
    }
    if (batch.length) this.say(`queue: admitted ${numbers(batch)} (group of ${batch.length}, limit ${max})`);
    return batch;
  }

  // The record that set this commit aside on a telemetry verdict, if one did: the last such. Keyed on the
  // commit and not on the pull request's number, because the verdict was read about a build of that commit.
  // (An amended commit with the same tree is another commit, and is rolled out again: docs/rollout-model.md.)
  heldBefore(pr) {
    if (this.fault === 'rollout-readmit-held' || (this.fault === 'rollout-held-rollout-only' && !this.rollsOut())) return null;
    const same = (each) => each.head === pr.head && (this.fault !== 'rollout-held-by-number' || each.number === pr.number);
    return [...this.log.records()].reverse().find((r) => r.kind === 'ejected' && r.reason === 'held' && (r.prs || []).some(same)) || null;
  }

  // A person's word to roll that commit out again, if one is in the log for that verdict and still stands.
  // It is for one stay in the queue, and for one answer:
  //   spent by the answer it bought     the commit lands (then nothing asks again), or is taken out again
  //   gone when the change leaves        by any exit: its label taken off, a failed gate, a red check, the
  //                                      risk rule, a conflict. `queue` put back afterwards is a new stay.
  //   standing through                   a run that ended for the platform: the change kept its label and its
  //                                      place, nothing was answered, and nobody is asked twice.
  // A stay is known two ways, either of which ends the word: an `ejected` record for the commit after it,
  // and the moment `queue` was put on (kept with the word), which changes when the label comes off and goes back.
  wordFor(held, pr) {
    if (this.fault === 'rollout-override-spent-early') return null;
    const records = this.log.records();
    const mine = (r) => (r.prs || []).some((each) => each.head === pr.head);
    const word = [...records].reverse().find((r) => r.kind === 'override' && r.of === held.seq && mine(r));
    if (!word) return null;
    // Planted: only a production verdict spends it, as it once was.
    if (this.fault === 'rollout-word-outlives-exit') return records.some((r) => r.seq > word.seq && r.kind === 'ejected' && ['held', 'production'].includes(r.reason) && mine(r)) ? null : word;
    const left = records.some((r) => r.seq > word.seq && r.kind === 'ejected' && mine(r));
    const anotherStay = word.queued !== undefined && pr.labeledAt !== undefined && word.queued !== pr.labeledAt;
    return left || anotherStay ? null : word;
  }

  // A queued head whose checks have not all reported. It keeps its place and is passed over, for as long
  // as it takes: a status that never arrives is not a verdict, and the queue ejects nothing for it. But a
  // wait with no end and no word is how a change is forgotten, so past PENDING_MINUTES its author is told,
  // once for that head, and the log says so.
  // The same for the risk rule when it cannot be run at all (`rule`): passed over, and told once.
  async waiting(pr, checks) {
    if (checks.rule) {
      this.say(`queue: #${pr.number} passed over: the risk rule could not be run (${checks.rule})`);
      if (!pr.queuedAt) return;
      const waited = Math.floor((this.clock() - pr.queuedAt) / 60000);
      const about = `rule:${pr.head}`;
      if (waited < this.cfg.pendingMinutes || await this.forge.commented(pr.number, about)) return;
      await this.forge.comment(pr.number, `**Still queued, and waiting.** The queue has not been able to run its risk rule on \`${short(pr.head)}\` in the ${waited} minutes since \`queue\` was added, so it cannot say who has approved it. That is the platform's doing, not this change's: it keeps its place, and is admitted when the rule can be run.`, about);
      this.log.append({ kind: 'infra', class: CLASS.infra, where: 'admission', what: 'rule-unavailable', detail: `the risk rule could not be run on ${pr.head} for ${waited} minutes`, prs: brief([pr]) });
      return;
    }
    const names = checks.missing?.length ? checks.missing : ['a check'];
    this.say(`queue: #${pr.number} passed over: ${names.join(', ')} ${names.length > 1 ? 'have' : 'has'} not reported success on ${short(pr.head)}`);
    if (!pr.queuedAt) return;
    const minutes = Math.floor((this.clock() - pr.queuedAt) / 60000);
    if (minutes < this.cfg.pendingMinutes) return;
    const key = `waiting:${pr.head}`;
    if (await this.forge.commented(pr.number, key)) return;
    await this.forge.comment(pr.number, `**Still queued, and waiting.** ${names.map((name) => `\`${name}\``).join(', ')} ${names.length > 1 ? 'have' : 'has'} not reported success on \`${short(pr.head)}\` in the ${minutes} minutes since \`queue\` was added. The queue takes nothing out for a check that has not answered: this keeps its place. Run the check again, or push; the queue admits it when the checks are green.`, key);
    this.log.append({ kind: 'infra', class: CLASS.infra, where: 'admission', what: 'status-missing', detail: `${names.join(', ')} not reported on ${pr.head} after ${minutes} minutes`, prs: brief([pr]) });
  }

  // The open pull requests this one sits on top of: it carries commits of theirs that have not landed, so
  // landing it would land them without their own checks, approvals or record. docs/queue-model.md, section 11.
  // What is compared is commits beyond the lane's branch, not where anybody's head happens to be now.
  // Returns null when another pull request's commits cannot be read: not knowing is not a no.
  stackedOn(pr, open, main, commits) {
    if (this.fault === 'admit-stacked') return [];
    const others = open.filter((other) => other.number !== pr.number);
    // Planted: the rule as it was until 2026-12-22. It asks only where the other head is now.
    if (this.fault === 'stacked-by-head') return others.filter((other) => this.git.isAncestor(other.head, pr.head) && !this.git.isAncestor(other.head, main));
    if (!others.length) return [];
    // What has landed is nobody's own: this lane's branch, and the branch it follows (a commit that is on
    // `main` and not yet on `lab` is in every branch cut from `main` since, and belongs to none of them).
    const followed = this.lane.resetsTo ? this.git.ref(`refs/heads/${this.lane.resetsTo}`) : null;
    const landed = [main, followed].filter(Boolean);
    const own = this.git.beyond(landed, pr.head);
    if (!own) return null;
    const self = open.find((other) => other.number === pr.number) || {};
    if (!commits.fetched) { commits.fetched = true; this.git.fetchHeads(open.map((other) => other.fetchRef).filter(Boolean)); }
    const beyond = (other) => { if (!commits.has(other.number)) commits.set(other.number, this.git.beyond(landed, other.head)); return commits.get(other.number); };
    const on = [];
    for (const other of others) {
      // S1. The other one, whole, is inside this one.
      if (own.has(other.head)) { on.push(other); continue; }
      const theirs = beyond(other);
      if (!theirs) return null;
      // S2. This one, whole, is inside the other: this one is underneath, and its turn is first.
      if (theirs.has(pr.head)) continue;
      // S3. The other says so itself: its base is this one's branch.
      if (self.ref && other.base === self.ref) continue;
      // S4. This one holds a head the other had and has since replaced (a rebase, an amend); and the reverse.
      if ((other.replaced || []).some((sha) => own.has(sha))) { on.push(other); continue; }
      if ((self.replaced || []).some((sha) => theirs.has(sha))) continue;
      // S5. They share commits and neither holds the other: the commits are taken to be those of the one opened first.
      if (other.number < pr.number && [...own].some((sha) => theirs.has(sha))) on.push(other);
    }
    return on;
  }

  // Members that are no longer what was admitted. Three things can have happened, and they are kept apart:
  //   its author, or a person, took it out (closed, branch moved, label removed): out, with a word, unblamed;
  //   something now says no (a check concluded in failure, the risk rule counts too few approvals): ejected;
  //   something cannot be said (a check is running again, or never reported): it is left out of THIS group
  //     and keeps its label and its place. If the risk rule cannot be run at all, that is the platform:
  //     the attempt is abandoned for everybody and nobody is ejected.
  async withdrawn(members) {
    if (this.fault === 'ignore-head-move') return [];
    const gone = [];
    for (const member of members) {
      const now = await this.forge.pr(member.number);
      const details = { now: now.head };
      let why = '';
      let answer;
      if (now.state !== 'open') why = 'closed';
      else if (now.head !== member.head) why = 'head-moved';
      else if (!now.labels.includes(LABEL.queue)) why = 'label-removed';
      else {
        const checks = this.checkState(await this.checksOf(member));
        const mistaken = this.fault === 'blame-unknown';
        if (blames(checks) || (mistaken && verdictOf(checks) === VERDICT.unknown)) { why = 'checks'; answer = fail({ failed: checks.failed || checks.missing }); details.checks = checks.failed || checks.missing; }
        else if (verdictOf(checks) === VERDICT.unknown) why = 'not-ready';
        else if (this.fault !== 'ignore-risk') {
          const risk = await this.riskOf(member.number, member.raise || 0);
          if (blames(risk) || (mistaken && verdictOf(risk) === VERDICT.unknown)) { why = 'risk'; answer = fail({ text: risk.text }); details.text = risk.text; }
          else if (verdictOf(risk) === VERDICT.unknown) throw new InfraError('rule-unavailable', `the risk rule could not be run for #${member.number} (${String(risk.text).split('\n')[0]}), so nobody can say whether it is still approved`);
        }
      }
      if (!why) continue;
      gone.push(member);
      if (why === 'not-ready') this.leftOut.add(member.number);
      if (why === 'not-ready') { this.say(`queue: #${member.number} is left out of this group, not out of the queue: a check on ${short(member.head)} is running again or has not reported. It keeps its label and its place.`); continue; }
      await this.eject(member, why, details, answer);
    }
    return gone;
  }

  // ---- one group

  // line: what is known of these members' runs with no report, on this base (see lost()). It is handed down,
  // never kept in the driver: evidence about one group on one base is evidence about nothing else.
  async attempt(members, { retries, split, line = null }) {
    await during('checkpoint', () => this.checkpoint());
    const gone = await during('admission', () => this.withdrawn(members));
    const present = members.filter((m) => !gone.includes(m));
    if (!present.length) return;
    const base = this.git.ref(this.refs.branch);
    const { head, included } = await during('admission', () => this.build(base, present));
    if (!included.length) return;
    const groupRef = `${(this.fault === 'group-in-other-namespace' ? this.otherLane() : this.lane).refs.groupPrefix}${head.slice(0, 12)}`;
    const created = this.git.push([{ ref: groupRef, to: head }]);
    if (!created.ok) throw new Error(`could not push the group ref ${groupRef}\n${created.text}`);
    let outcome;
    try {
      outcome = await this.carry({ base, head, included, groupRef, retries, split });
    } catch (error) {
      // A halted queue keeps the group ref for whoever repairs it; the next run sweeps it.
      if (!(error instanceof Stop)) this.git.push([{ ref: groupRef, to: null }]);
      if (!isInfra(error)) throw error;
      error.prs = brief(included);
      if (error.where !== 'staging') throw error;
      // A run existed on this group's own commit and gave no verdict. That may be the platform, and it may
      // be something the group holds: lost() finds out which, and ejects nothing without evidence.
      if (error.suspect && this.fault !== 'eject-on-infra') {
        // The line holds only for the same base. Its losses hold only for the same members: a group that has
        // shrunk since (a member withdrawn, left out, conflicting) has not lost a run as it now is.
        const key = included.map((m) => m.number).join('+');
        const same = line && line.base === base;
        const mine = { base, key, losses: same && line.key === key ? line.losses : [], controls: same ? line.controls : [] };
        await this.lost(included, error, { retries, split, line: mine });
        return;
      }
      // Nothing ran on the group (the workflow would not start, the forge did not answer): the same members
      // are built and validated again, INFRA_RETRIES times a run. A run that may still be going (it never
      // appeared, or never finished) is not started again beside itself.
      const may = (error.again || this.fault === 'retry-timeout') && this.infraLeft > 0;
      if (!may) throw error;
      this.infraLeft--;
      this.note(error, { again: true });
      this.say(`queue: group ${short(head)}: staging gave no verdict (${error.what}: ${error.detail}); validating ${numbers(included)} again, ejecting nothing`);
      // A workflow that could not be started is often startable a little later; seen: under a minute.
      await this.forge.wait(error.what === 'dispatch-refused' ? 30000 : 5000);
      await this.attempt(included, { retries, split });
      return;
    }
    this.git.push([{ ref: groupRef, to: null }]);
    if (outcome.kind === 'failed') await this.failed(included, { ...outcome, retries, split });
    if (outcome.kind === 'changed') await this.attempt(outcome.rest, { retries, split });
  }

  // A STAGING RUN OF THIS GROUP GAVE NO REPORT. Nothing has said anything about any change, so nothing may
  // be charged to one on that alone. What can be done instead is to ask the platform a question that has no
  // change in it, and compare. After EVERY such run:
  //
  //   a CONTROL: the lane's branch alone, no change on it, through the same staging.
  //     the control gives no report either    it is the platform. Halt; nobody is ejected.
  //     the control fails its gate            the branch itself is broken. Halt; nobody is ejected.
  //     the control passes                    the platform works, and this group did not get through it. Then:
  //
  //   a group, lost once        the same group again
  //   a group, lost twice       split in two, as a red group is, each half judged the same way. Splitting
  //                             blames nobody, so two losses with a control that passed between them is enough.
  //   one change                ejected only when it has lost TWICE, ALONE, EACH TIME BETWEEN TWO CONTROLS THAT
  //                             PASSED: control, loss, control, loss, control, all on this base and all after
  //                             this change's own line began. Until then, the same change again.
  //
  // Two losses count as two incidents because a control that passed lies between them: the platform is shown
  // to work in between, which no pause of whatever length would show. The controls that count are this line's
  // own: a control that passed for another group, or on a base that has since moved, says nothing here.
  //
  // That is evidence, not a verdict, and the comment and the record say so (`ends-runner`, `by: evidence`).
  // What it costs in runs, and the bound, is in docs/queue-model.md, section 13.
  async lost(included, error, { retries, split, line }) {
    const stale = this.fault === 'any-control-will-do' && this.controls.length > 0;
    // between: a control of this line had already passed when this run was lost. The one after it is run now.
    const loss = { run: error.run || null, between: line.controls.length > 0 || stale || this.fault === 'eject-without-control' };
    this.note(error, { again: true, lost: line.losses.length + 1 });
    if (this.fault === 'no-control') throw error;
    const control = this.fault === 'eject-without-control' ? { run: null } : await this.control(included, error);
    const next = { base: line.base, key: line.key, losses: [...line.losses, loss], controls: [...line.controls, control.run] };
    if (included.length > 1) {
      if (next.losses.length < 2) {
        this.say(`queue: ${numbers(included)} gave no report and the base alone passes (run ${control.run}); validating the same group again, ejecting nothing`);
        await this.attempt(included, { retries, split, line: next });
        return;
      }
      if (this.fault === 'no-bisect') throw error;
      this.say(`queue: ${numbers(included)} gave no report twice, with the base alone passing between and after (runs ${next.controls.slice(-2).join(', ')}): something in the group ends its runner; splitting it`);
      this.log.append({ kind: 'split', prs: brief(included), where: 'staging', stage: 'no-verdict', runs: next.losses.map((each) => each.run), control: control.run });
      const middle = Math.ceil(included.length / 2);
      // Each half starts a line of its own, with this line's controls behind it for as long as the base stands.
      const halves = { base: line.base, key: '', losses: [], controls: next.controls };
      await this.attempt(included.slice(0, middle), { retries: 0, split: true, line: halves });
      await this.attempt(included.slice(middle), { retries: 0, split: true, line: halves });
      return;
    }
    const [member] = included;
    const between = next.losses.filter((each) => each.between);
    if (between.length < 2) {
      this.say(`queue: #${member.number} gave no report and the base alone passes (run ${control.run}); it has now done so ${between.length} time(s) between two controls that passed, and nothing is said of it before two: running it again`);
      await this.attempt(included, { retries, split, line: next });
      return;
    }
    // THE BOUND. The evidence shows that the base alone gets through staging and this change does not. A fault
    // that loses every run with a change on it, and spares the bare base, shows exactly that for every change.
    // So the evidence is believed EVIDENCE_LIMIT times running: that many changes ejected on it, one after
    // another, with nothing landing in between, and the next one is not ejected. The queue stops, says it takes
    // this for the platform, and tells those it ejected in the streak that they may be clean.
    const streak = this.evidenceStreak(this.log.records());
    if (streak.length >= this.cfg.evidenceLimit && this.fault !== 'no-evidence-bound') {
      const out = streak.flatMap((r) => r.prs);
      for (const each of out) {
        await this.forge.comment(each.number, `**This may have been the platform, not your change.** The queue took this out because its staging run ended twice with no report while \`${this.branch}\` alone passed. Since then ${streak.length} changes in a row have met that same evidence, and nothing has landed in between: that is what a fault in the platform looks like when it loses runs that carry a change and spares the bare branch. The queue has stopped ejecting on it and is halted. This change may be clean. When the halt is cleared, add \`queue\` again: nothing needs to change on the branch.`, `streak:${each.head}`);
      }
      await this.halt('evidence-streak', `${streak.length} changes in a row were ejected because their staging runs ended with no report while ${this.branch} alone passed (${numbers(out)}), nothing landed in between, and #${member.number} now meets the same evidence. EVIDENCE_LIMIT is ${this.cfg.evidenceLimit}: the queue takes this for the platform, not for ${streak.length + 1} bad changes in a row, and ejects no more on it. #${member.number} was not ejected. ${numbers(out)} have been told they may be clean and to add \`queue\` again. Find what loses a staging run that carries a change; then clear.`);
    }
    const runs = between.slice(-2).map((each) => each.run);
    const controls = next.controls.slice(-3);
    await this.eject(member, 'ends-runner', { runs, controls, base: line.base }, fail({ by: 'evidence', runs, controls }));
  }

  // The control: the lane's branch as it is, with no change on it, through the same staging workflow.
  // Returns the run that passed. Anything else halts: if the base alone does not get a verdict, no group
  // on top of it can be judged, and no change is to be blamed for what the platform does to all of them.
  async control(suspects, error) {
    this.git.sync();
    const base = this.git.ref(this.refs.branch);
    const ref = `${this.refs.groupPrefix}${base.slice(0, 12)}`;
    const pushed = this.git.push([{ ref, to: base }]);
    if (!pushed.ok) throw new Error(`could not push the control ref ${ref}\n${pushed.text}`);
    this.say(`queue: control: validating ${this.branch} alone (${short(base)}), with no change on it`);
    // A control is a run like any other: one that could not be started is asked for again, INFRA_RETRIES times.
    // If it cannot be run at all, nothing has been learned: the run ends for the platform, and nothing halts.
    // Only a control that RAN and gave no report says "the platform loses runs, whatever is in them".
    let said;
    try {
      for (let tries = 0; ; tries++) {
        try { said = await this.forge.validate({ ref, sha: base, prs: [], lane: this.lane, control: true }); break; } catch (failure) {
          if (!isInfra(failure)) throw failure;
          if (this.fault === 'control-gets-one-try') { said = { ok: false, class: CLASS.infra, what: failure.what, detail: failure.detail, run: failure.run }; break; }
          failure.where = 'staging';
          failure.prs = brief(suspects);
          if (!failure.again || tries >= this.cfg.infraRetries) throw Object.assign(failure, { detail: `the control (${this.branch} alone) could not be run after ${numbers(suspects)} gave no report: ${failure.detail}` });
          this.say(`queue: control: ${failure.detail}; asking again (${tries + 1} of ${this.cfg.infraRetries})`);
          await this.forge.wait(failure.what === 'dispatch-refused' ? 30000 : 5000);
        }
      }
    } finally {
      this.git.push([{ ref, to: null }]);
    }
    // It ran, and did not finish in time: that is not "gave no report" either. The run ends; nothing halts.
    if (!said.ok && said.class === CLASS.infra && !INFRA[said.what]?.suspect && this.fault !== 'control-gets-one-try') {
      this.log.append({ kind: 'control', base, run: said.run ?? null, outcome: 'not-run', what: said.what, after: brief(suspects) });
      throw new InfraError(INFRA[said.what] ? said.what : 'unclassified', `the control (${this.branch} alone) did not finish after ${numbers(suspects)} gave no report: ${said.detail || 'no words'}`, { where: 'staging', run: said.run });
    }
    const verdict = verdictOf(said);
    this.log.append({ kind: 'control', base, run: said.run ?? null, outcome: verdict === VERDICT.pass ? 'passed' : verdict === VERDICT.fail ? 'failed' : 'no-verdict', ...(said.stage ? { stage: said.stage } : {}), ...(said.what ? { what: said.what } : {}), after: brief(suspects) });
    if (verdict === VERDICT.pass) { this.controls.push(said.run); return said; }   // this.controls: for the planted fault only
    if (verdict === VERDICT.fail) await this.halt('control-failed', `${this.branch} alone (${base}) failed on staging at ${said.stage} (run ${said.run}), after ${numbers(suspects)} gave no report. The branch itself does not pass its gate, so nothing on top of it can be judged. No change was ejected.`);
    await this.halt('infra', `${numbers(suspects)} gave no report on staging (${error.what}), and neither did ${this.branch} alone, with no change on it (${said.what || 'no verdict'}: ${said.detail || 'no words'}). It is the platform, not a change. No change was ejected.`);
    return null;
  }

  // The group commit: on top of main, one merge commit per member, in queue order. The
  // member's head is the second parent, so landing the group lands the pull request as
  // its author pushed it. A member that does not merge cleanly is ejected and the group
  // goes on without it.
  async build(base, members) {
    this.builds++;
    let tip = base;
    const included = [];
    for (const member of members) {
      const merged = this.git.mergeTree(tip, member.head, { renames: this.fault === 'follow-renames' });
      // What this member really adds to the group, whatever its history looks like.
      const adds = merged.tree ? this.git.changedPaths(tip, merged.tree, { direct: true }) : [];
      const guarded = adds.filter((path) => this.cfg.protectedPaths.some((prefix) => path.startsWith(prefix)));
      if (guarded.length && this.fault !== 'admit-workflow-changes') { await this.eject(member, 'needs-owner', { paths: guarded }, fail({ paths: guarded })); continue; }
      if (merged.tree) {
        // Queue-Build makes every build of a group its own commit: the length of the log, and which build of
        // this run it is. Without it the same members on the same base, built twice inside one second, are one
        // commit, and a second staging run on it is a second run vouching for the same commit, which the
        // attestation refuses (seen 2026-12-24, when the real adapter first ran in the cases on a fast machine).
        const build = this.fault === 'build-by-the-clock' ? '' : `Queue-Build: ${this.log.records().length}.${this.builds}\n`;
        const message = `${member.title} (#${member.number})\n\nQueue-PR: ${member.number}\nQueue-Head: ${member.head}\nQueue-Base: ${base}\n${build}`;
        tip = this.git.commitTree(merged.tree, [tip, member.head], message);
        included.push({ ...member, commit: tip });
        continue;
      }
      const withMain = this.git.mergeTree(base, member.head).conflicts.length > 0;
      const siblings = included.filter((other) => other.paths.some((path) => merged.conflicts.some((c) => c === path || c.startsWith(`${path}/`) || path.startsWith(`${c}/`))));
      await this.eject(member, 'conflict', { paths: merged.conflicts, against: withMain ? this.branch : numbers(siblings) || 'an earlier member of the group' }, fail({ paths: merged.conflicts }));
    }
    return { head: tip, included };
  }

  // validate -> deploy -> land, for one built group. Returns what happened to it.
  async carry({ base, head, included, groupRef, retries, split }) {
    const tree = this.git.tree(head);
    this.say(`queue: group ${short(head)} = ${numbers(included)} on ${short(base)}: validating on staging`);
    let verdict;
    try {
      verdict = this.fault === 'land-without-validating'
        ? { ok: true, sha: head, tree, run: null, digest: null }
        : await this.forge.validate({ ref: groupRef, sha: head, prs: included.map((m) => m.number), lane: this.lane });
    } catch (error) {
      if (isInfra(error)) error.where = 'staging';
      throw error;
    }
    if (!verdict.ok) {
      // Only a verdict is charged to the group. A run that gave none is the platform's (queue/failure.mjs).
      if (classOf(verdict) === CLASS.infra && this.fault !== 'eject-on-infra') throw asInfra(verdict, 'staging');
      return { kind: 'failed', where: 'staging', stage: verdict.stage || 'setup', run: verdict.run, answer: verdict };
    }
    // I2: what staging says it validated must be this commit, not merely a green run.
    if (verdict.sha !== head || verdict.tree !== tree) {
      await this.halt('validation-mismatch', `staging reported commit ${verdict.sha} (tree ${verdict.tree}); the group head is ${head} (tree ${tree})`);
    }
    // And the run must be the only thing that vouches for it: one run, one attempt, started by the queue (queue/attest.mjs).
    if (verdict.unattested?.length && this.fault !== 'trust-unattested') {
      await this.halt('unattested', `staging run ${verdict.run} does not vouch for ${head}: ${verdict.unattested.join('; ')}`);
    }

    // Second look, before production is touched.
    await during('checkpoint', () => this.checkpoint());
    let gone = await during('admission', () => this.withdrawn(included));
    if (gone.length) return { kind: 'changed', rest: included.filter((m) => !gone.includes(m)) };
    const production = this.git.ref(this.refs.production);
    // Write-ahead: from here until the outcome is recorded, production is in doubt.
    this.log.append({ kind: 'intent', prs: brief(included), base, group_head: head, production, staging_run: verdict.run, staging_attempt: verdict.attempt ?? null, digest: verdict.digest });

    let deployed = { ok: true, run: null };
    try {
      if (this.fault !== 'skip-production' && this.rollsOut()) {
        const rolled = await this.rollout({ head, included, verdict, split });
        if (rolled.kind) return rolled;
        deployed = rolled.deployed;
      } else if (this.fault !== 'skip-production') {
        this.say(`queue: group ${short(head)}: staging passed; deploying that build to production`);
        deployed = await this.forge.deploy({ sha: head, mode: 'group', run: verdict.run, attempt: verdict.attempt ?? null, digest: verdict.digest, lane: this.fault === 'deploy-to-other-production' ? this.otherLane() : this.lane });
        // A deploy that ended without its verification saying anything is not a verdict on the group.
        if (!deployed.ok && classOf(deployed) === CLASS.infra && this.fault !== 'eject-on-infra') throw asInfra(deployed, 'production');
        if (!deployed.ok) {
          await this.rollback({ head, members: included }, 'production', { split });
          return { kind: 'failed', where: 'production', stage: 'production', run: deployed.run, answer: deployed };
        }
        // The deploy run's own report is not the evidence: production is asked. No answer never promotes.
        if (this.fault !== 'trust-deploy-report') {
          const serving = await this.forge.productionServing(this.lane, { expect: head });
          if (!serving && this.fault !== 'promote-on-no-data') throw new InfraError('observation-unavailable', `the deploy of ${head} reported success (run ${deployed.run}) and what production serves could not be read`, { where: 'production', run: deployed.run });
          if (serving && serving !== head) throw new InfraError('deploy-unconfirmed', `the deploy of ${head} reported success (run ${deployed.run}) and production serves ${serving}`, { where: 'production', run: deployed.run });
        }
      }

      // Third look, before main moves.
      this.fresh('production');
      if (this.halted()) { await this.rollback({ head, members: included }, 'halted'); throw new Stop('halted'); }
      gone = await this.withdrawn(included);
      if (gone.length) {
        await this.rollback({ head, members: included }, 'member-changed');
        return { kind: 'changed', rest: included.filter((m) => !gone.includes(m)) };
      }
      await this.land({ base, head, tree: verdict.tree, included, production, verdict, deployed, retries });
      return { kind: 'landed' };
    } catch (error) {
      // The platform failed with the group in production, or on its way there, and before main moved.
      // Production goes back to the tag; nothing is ejected; the run ends. If production cannot be put
      // back either, rollback() says so and the intent record stands for the next run's recovery.
      // `doubt`: nothing could be read, so nothing is known about whether the group landed. Production is left
      // as it is; the intent stands; the next run's recovery reads the refs and finishes it one way or the other.
      if (!isInfra(error) || error.where === 'rollback' || error.doubt) throw error;
      error.where = 'production';
      this.say(`queue: group ${short(head)}: ${error.what} (${error.detail}); putting production back, ejecting nothing`);
      if (this.fault !== 'no-infra-rollback') await this.rollback({ head, members: included }, 'infra', { rollout: error.rollout || null });
      throw error;
    }
  }

  // ---- a rollout judged on telemetry (queue/rollout.mjs; docs/rollout-model.md)

  rollsOut() { return this.cfg.rollout === 'telemetry'; }

  // The run is told to stop (a signal, a cancelled job). A rollout that is under way puts traffic back and
  // ends at its next look; nothing else in a run holds production in a state that needs undoing by hand.
  cancel(why = 'cancelled') { this.cancelled = why; }

  // The migrations a commit declares, from its own tree (cfg.migrations): [{ id, reversible }]. `among`:
  // only the files in that list. A declaration that cannot be read, or says anything but `expand`, has no down.
  migrationsOf(commit, among = null) {
    const prefix = this.cfg.migrations;
    const files = this.git.files(commit, prefix).filter((name) => !among || among.includes(name));
    return files.map((name) => {
      let kind = '';
      try { kind = JSON.parse(this.git.show(commit, name) || '{}').kind; } catch { kind = ''; }
      return { id: name.slice(prefix.length), reversible: kind === 'expand' };
    });
  }

  // What production's slots hold, if this lane's production has slots at all. Asked whatever THIS run was
  // told about rollouts: a production left split by an earlier run is split all the same.
  async slotsOf() {
    if (this.fault === 'rollout-flag-recovery' && !this.rollsOut()) return null;
    return this.forge.rollsOut?.(this.lane) ? this.forge.slots(this.lane) : null;
  }

  // The migrations in production's schema that have no down and that a commit's tree does not declare: what
  // stands between production and a deployment of that commit.
  noWayBackTo(slots, commit) {
    if (!slots) return [];
    const keeps = new Set(this.migrationsOf(commit).map((migration) => migration.id));
    return (slots.schema || []).filter((migration) => !migration.reversible && !keeps.has(migration.id)).map((migration) => migration.id);
  }

  // The validated build goes into the candidate slot beside what production serves, and traffic moves
  // to it in steps. At each step the candidate is compared with the stable slot over the same minutes,
  // and the answer is one of three (queue/failure.mjs): pass, fail, unknown. Only a fail costs a change
  // anything. Returns { deployed } when the candidate was promoted (production then serves the group
  // head, all of it), or { kind: 'failed' } after a fail and the rollback that follows it:
  //
  //   fail, on the error rate            a production verdict: rollback, then split or eject, no retry
  //   fail, on the business metric only  rollback, then split, or this one change set aside (`held`) and
  //                                      the queue goes on. ROLLOUT_HOLD=halt: halt `rollout-held` instead,
  //                                      with the change still queued
  //
  // An answer that is unknown is thrown as the platform failing: carry() puts production back, nothing
  // is promoted, nobody is blamed, and the run ends.
  //
  //   the provider cannot be read             `telemetry-unavailable`, at once
  //   no visits for a slot, too few, or       `telemetry-inconclusive`, after the step was given its
  //   between "not worse" and "worse"         minutes again ROLLOUT_EXTENDS times
  //   no marker names the candidate's commit  `marker-missing` or `deploy-unconfirmed`: no window to judge
  async rollout({ head, included, verdict, split }) {
    // NOTHING THAT GOES WRONG IN HERE MAY LEAVE TRAFFIC SPLIT WITH NOBODY LOOKING. Whatever is thrown that is
    // not already the platform's failure or a recorded stop (a bug, an answer of a shape nobody foresaw)
    // becomes one: carry() then puts production back, nothing is ejected, and the run ends in a recorded state.
    try { return await this.steps({ head, included, verdict, split }); } catch (error) {
      if (isInfra(error) || error instanceof Stop || this.fault === 'rollout-throw-splits') throw error;
      this.say(`queue: group ${short(head)}: the rollout threw (${error.message}); putting production back`);
      throw new InfraError('unclassified', `the rollout of ${numbers(included)} threw before it had an answer: ${error.message}`, { where: 'production' });
    }
  }

  async steps({ head, included, verdict, split }) {
    const lane = this.lane;
    const roll = this.cfg.roll;
    const members = { head, members: included };
    const began = this.clock();
    this.say(`queue: group ${short(head)}: staging passed; putting that build in the candidate slot, taking no traffic yet`);
    const placed = await this.forge.candidate({ sha: head, run: verdict.run, attempt: verdict.attempt ?? null, digest: verdict.digest, lane });
    if (!placed.ok) throw asInfra(placed, 'production');
    // The marker is what ties the telemetry to a commit. Without one that names this commit there is
    // nothing to judge, and that says nothing about the change. It is THIS placement's marker that is
    // looked for: one an earlier run left for another candidate is not an answer about this one.
    const marker = (await this.forge.markers(lane)).filter((each) => each.slot === 'candidate' && each.by === placed.run).at(-1);
    if (this.fault !== 'rollout-skip-marker') {
      if (!marker) throw new InfraError('marker-missing', `the candidate deployment of ${head} (run ${placed.run}) left no deployment marker, so no window of telemetry can be said to be about it`, { where: 'production', run: placed.run });
      if (marker.sha !== head) throw new InfraError('deploy-unconfirmed', `the candidate deployment of ${head} (run ${placed.run}) is marked as ${marker.sha}: the telemetry in that window is about another commit`, { where: 'production', run: placed.run });
    }
    // Every look has two bounds that have nothing to do with telemetry: the run may have been told to stop,
    // and a rollout may only take so long by the clock.
    const look = () => {
      if (this.cancelled && this.fault !== 'rollout-ignore-cancel') throw new InfraError('run-cancelled', `the run was told to stop (${this.cancelled}) with the rollout of ${numbers(included)} under way`, { where: 'production', run: placed.run });
      const minutes = (this.clock() - began) / 60000;
      if (minutes > roll.maxMinutes && this.fault !== 'rollout-no-deadline') throw new InfraError('rollout-timeout', `the rollout of ${numbers(included)} has taken ${Math.round(minutes)} minutes, and may take ${roll.maxMinutes}`, { where: 'production', run: placed.run });
    };
    // Verification traffic, before any visitor is sent and again at every step: does the candidate answer
    // with this commit? It is labelled where it is sent, so that the provider reports it apart from visitors.
    // As for a build deployed whole (queue/failure.mjs, classifyDeploy), only one answer is a verdict: the
    // candidate THIS run placed, saying it is another commit. Nobody answering, or the stable slot answering,
    // says nothing about the change.
    const verify = async () => {
      const probe = await this.forge.probe({ sha: head, lane });
      if (probe.serves === head) return null;
      const own = probe.by === placed.run && typeof probe.serves === 'string';
      if (!own && this.fault !== 'rollout-blame-probe') {
        throw new InfraError('deploy-unconfirmed', probe.serves ? `verification of the candidate ${head} was answered by ${probe.by || 'something else'}, serving ${probe.serves}: not by the build this run placed (${placed.run})` : `the candidate ${head} (run ${placed.run}) gave verification no answer`, { where: 'production', run: placed.run });
      }
      const why = `the candidate answered verification with ${probe.serves}, not ${head}`;
      await this.rollback(members, 'production', { split, rollout: { why } });
      return { kind: 'failed', where: 'production', stage: 'production', run: placed.run, why, answer: fail({ reason: 'serves-another-commit', metric: 'technical', served: probe.serves }) };
    };
    let failed = await verify();
    if (failed) return failed;
    const since = (marker?.at ?? 0) + roll.warmupMinutes;
    const steps = [];
    // Each slot's visits at the last look: a step is judged on what is new since then (queue/rollout.mjs).
    let before = null;
    for (const step of roll.steps) {
      look();
      this.say(`queue: group ${short(head)}: ${step.weight}% of traffic to the candidate for ${step.minutes} minutes`);
      await this.forge.weight({ to: step.weight, lane });
      let analysis;
      let action;
      for (let extended = 0; ; extended++) {
        await this.forge.bake({ minutes: step.minutes, lane });
        look();
        failed = await verify();
        if (failed) return failed;
        // A provider that cannot be read is an answer too: unknown. It is not thrown past the analysis.
        let data = null;
        try { data = await this.forge.telemetry({ since, lane }); } catch (error) {
          if (!isInfra(error)) throw error;
          this.say(`queue: group ${short(head)}: the telemetry provider could not be read (${error.detail})`);
        }
        // `probed`: verify() has just sent the candidate its verification, inside the window.
        analysis = analyse(data, roll, this.fault, { before, probed: true });
        const visits = (slot) => (Number.isSafeInteger(data?.[slot]?.visits) ? data[slot].visits : null);
        if (visits('candidate') !== null && visits('stable') !== null) before = { candidate: visits('candidate'), stable: visits('stable') };
        steps.push(summary(step.weight, analysis));
        action = decide(analysis, { extended, limit: this.fault === 'rollout-no-extension-limit' ? 50 : roll.extends, hold: this.fault === 'rollout-hold-halts' ? 'halt' : roll.hold });
        this.say(`queue: group ${short(head)}: at ${step.weight}%: ${verdictOf(analysis)} (${describe(analysis)})`);
        if (action !== ACTION.wait) break;
      }
      if (action === ACTION.promote) continue;
      const why = describe(analysis);
      const seen = { marker: marker || null, window_since: since, steps, why };
      if (action === ACTION.stop) {
        // Unknown: nothing is promoted and nobody is blamed. carry() puts production back and the run ends.
        const error = new InfraError(analysis.reason === 'unreadable' ? 'telemetry-unavailable' : 'telemetry-inconclusive', `the rollout of ${numbers(included)} stopped at ${step.weight}% with no answer: ${why}`, { where: 'production', run: placed.run });
        error.rollout = seen;
        throw error;
      }
      // A fail. Traffic goes back first. A group is then split, whatever the fail was on and whatever
      // ROLLOUT_HOLD says: the answer is about a build, and only a build of one change says which change.
      const business = action === ACTION.aside || action === ACTION.halt;
      const alone = included.length === 1 || this.fault === 'rollout-halt-whole-group';
      if (action === ACTION.halt && alone) {
        // ROLLOUT_HOLD=halt, and this is the one change: it stays queued, and the whole queue waits for a person.
        await this.rollback(members, 'held', { rollout: seen });
        await this.halt('rollout-held', `the rollout of ${numbers(included)} (group ${head}) stopped at ${step.weight}% on the business metric alone: ${why}. Traffic is back on the stable slot and nothing was ejected. A person decides: clear, and the queue rolls it out again from the start; or take \`queue\` off it first, and it stays out.`);
      }
      await this.rollback(members, business ? 'held' : 'production', { split, rollout: seen });
      return { kind: 'failed', where: 'production', stage: 'rollout', run: placed.run, why, answer: analysis, held: business };
    }
    look();
    const promoted = await this.forge.promote({ sha: head, lane });
    if (!promoted.ok) throw asInfra(promoted, 'production');
    // The report is not the evidence here either: production is asked what it serves now.
    const serving = await this.forge.productionServing(lane, { expect: head });
    if (!serving) throw new InfraError('observation-unavailable', `the candidate ${head} was promoted (run ${promoted.run}) and what production serves could not be read`, { where: 'production', run: promoted.run });
    if (serving !== head) throw new InfraError('deploy-unconfirmed', `the candidate ${head} was promoted (run ${promoted.run}) and production serves ${serving}`, { where: 'production', run: promoted.run });
    this.say(`queue: group ${short(head)}: promoted; production serves it`);
    return { deployed: { ok: true, run: promoted.run, attempt: promoted.attempt ?? null, rollout: { candidate_run: placed.run, marker, window_since: since, steps, migrations: (placed.migrations || []).map((migration) => migration.id) } } };
  }

  // I1, I2, I3: main, the production tag and the log record move together, to the commit
  // staging validated and production served. Where the remote cannot take the three as
  // one transaction the order is main, tag, record; recover() finishes what a crash leaves.
  async land({ base, head, tree, included, production, verdict, deployed, retries }) {
    // The ruleset on the lane's branch asks only for the lane's status (`queue`, in the main lane). If this
    // commit already has one that no run of the queue set, something else is trying to vouch for it: put production back and stop.
    const context = this.lane.status;
    const foreign = this.fault === 'trust-any-status' ? [] : (await this.forge.statuses(head, context, this.lane)).filter((status) => !status.ours);
    if (foreign.length) {
      await this.rollback({ head, members: included }, 'foreign-status');
      await this.halt('foreign-status', `${head} carries a \`${context}\` status the queue did not set (${foreign.map((status) => `${status.state} by ${status.by}`).join(', ')}); it was not landed`);
    }
    await this.forge.setStatus(head, context, 'success', `validated on staging and verified in production: ${numbers(included)}`);
    const prepared = this.log.prepare({
      kind: 'landed', prs: brief(included), old_main: base, main: head, group_head: head, production_old: production, production: head,
      staging_run: verdict.run, staging_attempt: verdict.attempt ?? null, deploy_run: deployed.run, deploy_attempt: deployed.attempt ?? null, digest: verdict.digest, ...(retries ? { after_retry: true } : {}),
      ...(deployed.rollout ? { rollout: deployed.rollout } : {}),
    });
    const target = this.fault === 'land-on-other-lane' ? this.otherLane().refs : this.refs;
    const updates = [
      { ref: target.branch, to: head, expect: base },
      ...(this.fault === 'forget-tag' ? [] : [{ ref: target.production, to: head, expect: production }]),
      ...(this.fault === 'no-log' ? [] : [this.log.update(prepared)]),
    ];
    await this.hooks.beforeLand?.();
    let pushed = { ok: false, text: '' };
    for (let tries = 1; tries <= 4 && !pushed.ok; tries++) {
      pushed = this.cfg.atomic ? this.git.push(updates, { atomic: true }) : await this.pushInOrder(updates);
      if (!pushed.ok && this.cfg.atomic && /does not support --atomic/.test(pushed.text)) pushed = await this.pushInOrder(updates);
      // A status just written may not be visible to the push yet; only that refusal is retried.
      if (pushed.ok || !/Required status check/i.test(pushed.text)) break;
      await this.forge.wait(5000);
    }
    // An answer that never came back is not a refusal. If the branch, the tag and the log are where this
    // push put them, it landed: say so and go on. Nothing else could have put that log record there.
    // null: the remote could not be read, so whether the push landed is not known.
    const arrived = () => {
      try { this.fresh('landing'); } catch (error) { if (!isInfra(error)) throw error; return null; }
      return this.fault !== 'lost-answer-is-refusal' && this.git.ref(target.branch) === head && this.git.ref(target.production) === head && this.git.ref(this.log.ref) === prepared.commit;
    };
    if (!pushed.ok) {
      if (arrived()) {
        this.say(`queue: the landing push of ${short(head)} was not answered (${pushed.text.split('\n').filter(Boolean).slice(-1)[0] || 'no words'}), and the remote holds it: it landed`);
        pushed = { ok: true, text: pushed.text };
      }
    }
    // Not answered, and not landed: nothing was refused. Each ref goes with a lease on its old value, so the
    // same push is safe to send again; it is sent three more times before the queue stops for it.
    const unanswered = (text) => unreachable(text) || interrupted(text) || /no answer from the remote/.test(text);
    let asked = 1;
    // (Sending again a push that did arrive is answered "up to date", so either planted fault must stop this too.)
    while (!pushed.ok && unanswered(pushed.text) && asked < 4 && !['unanswered-is-refused', 'lost-answer-is-refusal'].includes(this.fault)) {
      asked++;
      this.say(`queue: the landing push of ${short(head)} was not answered and the remote does not hold it; sending it again (${asked} of 4)`);
      await this.forge.wait(5000 * asked);
      pushed = this.cfg.atomic ? this.git.push(updates, { atomic: true }) : await this.pushInOrder(updates);
      if (!pushed.ok && arrived()) pushed = { ok: true, text: pushed.text };
    }
    // Never answered, and the remote cannot be read either: nobody knows whether it landed. Rolling back now
    // could put production behind a main that did move. So nothing is done: the group stays on production, in
    // doubt, the intent stands, and the run ends. fresh() throws that, or reads the remote after all.
    if (!pushed.ok && unanswered(pushed.text) && this.fault !== 'unanswered-is-refused') this.fresh('landing');
    if (!pushed.ok) {
      // Fail closed: production goes back to what main describes, and a person looks.
      const silent = unanswered(pushed.text) && this.fault !== 'unanswered-is-refused';
      this.git.sync();
      await this.rollback({ head, members: included }, silent ? 'landing-unanswered' : 'landing-refused');
      const main = this.git.ref(this.refs.branch);
      // The group head must not stay acceptable to the ruleset: withdraw the status that says it may land. If that
      // cannot be said either, the halt below still happens, and says so: nothing here may end the run without it.
      let withdrawn = '';
      if (main !== head) {
        try { await this.forge.setStatus(head, context, 'failure', `not landed: the push to ${this.branch} was ${silent ? 'not answered' : 'refused'}`); } catch (error) {
          if (!isInfra(error)) throw error;
          withdrawn = ` The \`${context}\` status on ${head} could not be withdrawn (${error.detail}): withdraw it by hand before clearing.`;
        }
      }
      if (silent && main === base) await this.halt('landing-unanswered', `the push of ${head} to ${this.branch} was sent ${asked} times and never answered, and the remote does not hold it: ${pushed.text.split('\n').filter(Boolean).slice(-2).join(' | ')}. Nothing was refused. Production was put back.${withdrawn}`);
      const byQueue = this.log.records().some((r) => r.kind === 'landed' && r.main === main && r.seq >= prepared.record.seq);
      const reason = main === base ? 'landing-refused' : byQueue ? 'race' : 'main-moved';
      await this.halt(reason, `the push of ${head} to ${this.branch} was refused${main === base ? '' : `; ${this.branch} is now ${main}`}: ${pushed.text.split('\n').filter(Boolean).slice(-6).join(' | ')}${withdrawn}`);
    }
    await this.hooks.afterLand?.();
    this.git.sync();
    // The landing is a fact from here on: the members are told before anything else can stop the run.
    this.say(`queue: LANDED ${numbers(included)}: ${this.branch} ${short(base)} -> ${short(head)}, record ${prepared.record.seq}`);
    await this.told(included, head, prepared.record.seq);
    if (this.fault !== 'skip-tree-check') {
      const main = this.git.ref(this.refs.branch);
      if (main !== head || this.git.tree(main) !== tree) {
        await this.halt('tree-check', `${this.branch} is ${main} (tree ${main ? this.git.tree(main) : 'none'}) after landing ${head} (validated tree ${tree})`);
      }
    }
  }

  // The fallback for a remote without atomic pushes, and where tests plant a crash.
  async pushInOrder(updates) {
    const [main, ...rest] = updates;
    let pushed = this.git.push([main]);
    if (!pushed.ok) return pushed;
    await this.hooks.afterMainPush?.();
    for (const update of rest) {
      pushed = this.git.push([update]);
      if (!pushed.ok) throw new Error(`${this.branch} moved to ${main.to} and ${update.ref} did not follow; the next run completes it from the intent record\n${pushed.text}`);
      if (update.ref === this.refs.production) await this.hooks.afterTagPush?.();
    }
    return pushed;
  }

  // I4: put production back on the commit the production tag names. A rollback that does
  // not verify halts the queue: production is then in a state nobody has checked.
  //
  // With a rollout (queue/rollout.mjs) there are two ways back, and the record says which was taken and
  // how long it took. While the stable slot still holds the commit the tag names, the weight goes to
  // zero and the candidate is dropped: quick. Once the candidate was promoted that build is gone from
  // its slot, and the way back is a deployment like any other. Either way it restores what is served:
  // a migration that has a down is taken back out, and what was written meanwhile stays written. A
  // migration with NO down has removed the way back, and this does not pretend otherwise: it halts
  // (`roll-forward-only`) with traffic where it is, and nothing is recorded as rolled back.
  // THE WAY BACK. Where production has slots, nothing thrown in here may end the driver with a candidate still
  // taking visitors: what is not already the platform's failure or a recorded stop (a bug, an answer of a
  // shape nobody foresaw) becomes one, at `rollback`. The run then ends recorded, the intent stands, which
  // is what "production is in doubt" means, and the next run's recovery puts production back. A lane whose
  // production has no slots is as it was.
  async rollback(group, reason, options = {}) {
    if (this.fault === 'no-rollback') return undefined;
    if (!this.forge.rollsOut?.(this.lane) || this.fault === 'rollout-rollback-may-throw') return this.goBack(group, reason, options);
    try { return await this.goBack(group, reason, options); } catch (error) {
      if (isInfra(error) || error instanceof Stop) throw error;
      const words = error instanceof Error ? error.message.split('\n')[0] : String(error);
      this.say(`queue: group ${short(group.head)}: the way back threw (${words}); production is in doubt`);
      throw new InfraError('unclassified', `production was to go back after group ${group.head} (${reason}), and the way back threw before it was done: ${words}. Production is in doubt until the next run puts it back`, { where: 'rollback' });
    }
  }

  // The migrations that stand between production and a deployment of `to`, where that is this function's to
  // ask. It is a rollout's question: asked when this run rolls out, or when a candidate sits in a slot
  // (a production an earlier run left split is split all the same). A run that deploys whole and goes back
  // whole knows nothing of migrations, and goes back as it always did.
  stuckOn(slots, to) {
    if (this.fault === 'rollout-pretend-rollback' || !to) return [];
    const asks = this.rollsOut() || Boolean(slots?.candidate) || this.fault === 'rollout-guard-whole-deploy';
    return asks ? this.noWayBackTo(slots, to) : [];
  }

  // The quick way back: the traffic to the stable slot, the candidate out of its slot, its migrations with
  // a down taken out. The call takes migrations out, so after a lost answer it is not asked again blind: the
  // slots are read first, and what was taken down is read off them.
  async quickWayBack(head, slots, to) {
    const had = (slots.schema || []).map((migration) => migration.id);
    for (let tries = 0; ; tries++) {
      try { return await this.forge.abandon({ lane: this.lane }); } catch (error) {
        if (!isInfra(error)) throw error;
        const now = this.fault === 'rollout-blind-retry' ? slots : await this.forge.slots(this.lane);
        if (!now.candidate && now.weight === 0 && now.stable === to) {
          const has = (now.schema || []).map((migration) => migration.id);
          this.say(`queue: group ${short(head)}: the answer to abandoning the candidate was lost (${error.detail}); the slots show it was done`);
          return { ok: true, run: null, attempt: null, took: null, down: had.filter((id) => !has.includes(id)), lost: true };
        }
        if (tries >= this.cfg.askRetries) throw error;
        await this.forge.wait(2000 * (tries + 1));
      }
    }
  }

  // With the remote out of reach after the traffic was to be moved back: what can be said. "Back" is said
  // only when the router's answer and production's own both say so; anything less is production in doubt.
  async saysBack(head, to, result, failure) {
    let serving = null;
    try { serving = await this.forge.productionServing(this.lane); } catch (error) { if (!isInfra(error)) throw error; }
    const verified = !failure && Boolean(result) && result.ok !== false && serving === to;
    if (verified || this.fault === 'rollout-says-back-unverified') {
      this.say(`queue: group ${short(head)}: the git remote cannot be read, so nothing can be recorded; the traffic is back on ${short(to)} all the same (production answers with it), and the candidate is out of its slot`);
    } else {
      const why = failure ? failure.detail : result && result.ok === false ? 'the router reports that it did not verify' : `production answers ${serving || 'nothing'}`;
      this.say(`queue: group ${short(head)}: the git remote cannot be read, so nothing can be recorded, and moving the traffic back is not verified (${why}). PRODUCTION IS IN DOUBT until the next run puts it back`);
    }
  }

  async goBack({ head, members }, reason, { split = false, rollout = null } = {}) {
    let result = null;
    let how = 'deploy';
    let stuck = [];
    let slots = null;
    let failure = null;
    // The slots, and the quick way back if it is open. The slots are asked about whether or not THIS run was
    // told to roll out: a production an earlier run left split is split all the same, and is not to be
    // deployed whole over. A candidate that is not this group's is not this group's to drop.
    const quick = async (to) => {
      slots = await this.slotsOf();
      if (slots?.candidate && slots.candidate !== head && this.fault !== 'rollout-recover-any-candidate') {
        throw new InfraError('production-busy', `production was to go back to ${to} after group ${head} (${reason}), and the candidate in its slot is ${slots.candidate}${slots.by ? ` (placed by ${slots.by})` : ''}, not this group's: a rollout this run did not start is going. Nothing was moved and nothing is recorded as rolled back`, { where: 'rollback' });
      }
      stuck = this.stuckOn(slots, to);
      if (!to || stuck.length || !slots?.candidate || slots.stable !== to || this.fault === 'rollout-always-redeploy') return;
      how = 'shift';
      result = await this.quickWayBack(head, slots, to);
    };
    const attempt = async (to) => { try { await quick(to); } catch (error) { if (!isInfra(error)) throw error; failure = error; } };
    // FIRST, WHAT NEEDS NOTHING FROM THE REMOTE. Before promotion the candidate sits beside the build that was
    // there, and moving the traffic back to it asks nothing of git: so that is done before the remote is
    // asked anything, on what the refs last read say the production tag names. A remote that is slow to
    // refuse, or does not answer, then costs visitors nothing. (Until 2026-12-27 the remote was asked first.)
    const last = this.git.seen ? this.git.ref(this.refs.production) : null;
    const remoteFirst = ['rollout-remote-first', 'rollout-doubt-leaves-split'].includes(this.fault);
    if (!remoteFirst) await attempt(last);
    try { this.fresh('rollback'); } catch (error) {
      // The remote cannot be read: nothing can be decided about main or recorded, and a group that was deployed
      // whole is left where it is. Nothing is recorded (nothing can be); the intent stands, and the next
      // run's recovery writes down what it finds.
      if (isInfra(error) && error.doubt) {
        if (this.fault === 'rollout-remote-first') await attempt(last);
        if (how === 'shift' || (failure && slots?.candidate === head)) await this.saysBack(head, last, result, failure);
      }
      throw error;
    }
    const to = this.git.ref(this.refs.production);
    const source = [...this.log.records()].reverse().find((r) => ['landed', 'reset'].includes(r.kind) && r.main === to);
    this.say(`queue: group ${short(head)}: rolling production back to ${short(to)} (${reason})`);
    if (!failure) {
      try {
        // With the tag as it reads now: whatever was not settled above.
        if (slots === null) await quick(to);
        else if (!result) {
          stuck = this.stuckOn(slots, to);
          if (!stuck.length && slots.candidate && slots.stable === to && this.fault !== 'rollout-always-redeploy') { how = 'shift'; result = await this.quickWayBack(head, slots, to); }
        }
        if (!result && !stuck.length) result = await this.forge.deploy({ sha: to, mode: 'rollback', run: source?.staging_run || null, attempt: source?.staging_attempt ?? null, digest: source?.digest || null, lane: this.lane });
      } catch (error) {
        if (!isInfra(error)) throw error;
        failure = error;
      }
    }
    if (failure) result = { ok: false, class: CLASS.infra, what: failure.what, detail: failure.detail, run: failure.run };
    if (stuck.length) {
      // A run that rolls out does not put such a migration in a slot: it refuses the change at admission. A
      // run that deploys whole can (it knows nothing of migrations), and so can anything outside the queue.
      // So it is checked here, because the other answer is to deploy over a schema the build cannot use.
      const ids = stuck.join(', ');
      // Where traffic is, for the record. Not being able to read it changes nothing about the halt.
      const where = await this.forge.productionServing(this.lane).catch(() => null) || 'unreadable';
      const laneInput = this.lane.name === 'main' ? '' : ` -f lane=${this.lane.name}`;
      await this.halt('roll-forward-only', `production was to go back to ${to} after group ${head} (${reason}), and it cannot: its schema holds a migration with no down (${ids}) that the build of ${short(to)} was written before. Nothing was rolled back and nothing is recorded as rolled back; traffic is where it was (${where}). A run that rolls out does not put such a migration there: it refuses the change at admission. A run that deploys whole knows nothing of migrations and can, and so can anything outside the queue. The way out is forward, and by hand: (1) take \`queue\` off ${numbers(members) || 'the change'}; (2) land on \`${this.branch}\`, with the bypass, a commit that carries ${ids} and serves; (3) deploy it: \`gh workflow run ${this.lane.name === 'main' ? WORKFLOWS.production : WORKFLOWS.labProduction} --ref main -f mode=sync -f sha=<the head of ${this.branch}>\`; (4) \`gh workflow run ${WORKFLOWS.drain} --ref main${laneInput} -f action=clear -f reason='...'\`. A reset is refused while this stands: it would deploy a tree without ${ids}.${rollout?.why ? ` What was seen: ${rollout.why}.` : ''}`);
    }
    // The rollback could not be carried out, which is not the same as carried out and failed. Nobody
    // can say production is back, so nothing is recorded as rolled back: the intent record stands, this
    // run ends, and the next run's recovery puts production back. INFRA_LIMIT bounds how often.
    if (!result.ok && classOf(result) === CLASS.infra) {
      throw new InfraError(INFRA[result.what] ? result.what : 'unclassified', `production was to go back to ${to} after group ${head} (${reason}), and the rollback could not be carried out: ${result.detail || 'no verdict'}. Production is in doubt: the next run's recovery puts it back, unless the queue halts first`, { where: 'rollback', run: result.run });
    }
    if (!result.ok) await this.halt('rollback-failed', `production was to go back to ${to} after group ${head} (${reason}); the rollback did not verify (run ${result.run})`);
    // And the rollback's own report is not the evidence either. An answer that disagrees halts; no answer
    // leaves the run's verification as what is known.
    const serving = this.fault === 'trust-deploy-report' ? to : await this.forge.productionServing(this.lane, { expect: to });
    if (serving && serving !== to) await this.halt('rollback-failed', `production was to go back to ${to} after group ${head} (${reason}); the rollback reported success (run ${result.run}) and production serves ${serving}`);
    this.log.append({
      kind: 'rolled-back', reason, prs: brief(members), group_head: head, to, deploy_run: result.run, deploy_attempt: result.attempt ?? null, ...(split ? { split: true } : {}),
      // Its own record: which way back, how long it took, what it took back out, and what it did not.
      ...(this.rollsOut() || how === 'shift' ? { how, took_minutes: result.took ?? null, migrations_down: result.down || [], data: 'not restored', ...(result.lost ? { answer: 'lost; read from the slots' } : {}) } : {}),
      ...(rollout ? { rollout } : {}),
    });
  }

  // A failed group is split in two and each half goes through the whole path again, the
  // second on top of whatever the first landed. A single change gets one retry on staging.
  async failed(included, { where, stage, run, retries, split, answer, why, held = false }) {
    this.say(`queue: ${numbers(included)} failed at ${stage} (${where})`);
    if (included.length > 1) {
      if (this.fault === 'eject-group') { for (const m of included) await this.eject(m, 'failed', { stage, run }, answer); return; }
      this.log.append({ kind: 'split', prs: brief(included), where, stage, run });
      const middle = Math.ceil(included.length / 2);
      await this.attempt(included.slice(0, middle), { retries: 0, split: true });
      await this.attempt(included.slice(middle), { retries: 0, split: true });
      return;
    }
    const [member] = included;
    const allowed = this.fault === 'no-retry' ? 0 : this.fault === 'retry-twice' ? 2 : 1;
    if ((where === 'staging' || this.fault === 'retry-production') && retries < allowed) {
      this.log.append({ kind: 'retry', prs: brief([member]), stage, run });
      await this.attempt([member], { retries: retries + 1, split });
      return;
    }
    // A rollout's verdict on the business metric alone: this one change is set aside for a person, and the
    // queue goes on. It is a verdict all the same (something was read that said no), and stands on that answer.
    if (held) { await this.eject(member, 'held', { stage, run, why }, answer); return; }
    await this.eject(member, where === 'production' ? 'production' : 'failed', { stage, run, retried: retries > 0, why }, answer);
  }

  // ---- telling the pull request

  // answer: what was read that makes the change the reason. A blaming reason (BLAME) with an answer that
  // is not `fail` is a bug in this file, and stops the run rather than cost a change anything.
  async eject(member, reason, details = {}, answer = undefined) {
    if (!BLAME[reason] && !WITHDRAWN.includes(reason)) throw new Error(`bug: no such reason to leave the queue: ${reason}`);
    if (BLAME[reason] && !blames(answer)) throw new Error(`bug: #${member.number} was to be ejected for \`${reason}\` on an answer that is ${verdictOf(answer)}, not fail. Only a fail may cost a change anything; nothing was done to it.`);
    const code = (text) => `\`${text}\``;
    const b = this.branch;   // `main`, in the main lane
    const pathList = (details.paths || []).map(code).join(', ');
    const text = {
      conflict: `**Out of the queue: conflict.** This does not merge cleanly onto ${details.against === b ? code(b) : `${details.against}, ahead of it in the same group`}. Paths: ${pathList}.\n\n${details.against === b ? `Merge ${code(b)} into the branch, resolve, push, and add \`queue\` again when the checks are green.` : `If that pull request lands, merge ${code(b)} into this branch and resolve; if it does not, this one is fine as it is. Either way, add \`queue\` again.`}`,
      failed: `**Out of the queue: failed at ${code(details.stage)}.** Validated alone on top of ${code(b)}, it failed at ${code(details.stage)}${details.retried ? ', and failed again on its one retry' : ''}${details.run ? ` (run ${details.run})` : ''}. Nothing landed and production did not change. Fix it on the branch, push, and add \`queue\` again when the checks are green.`,
      production: `**Out of the queue: failed in production.** It passed staging and ${details.why ? `its rollout was stopped: ${details.why}` : 'did not verify in production'}${details.run ? ` (run ${details.run})` : ''}. Production was rolled back to the ${code(this.refs.production.slice('refs/tags/'.length))} tag and nothing landed. A production verdict is not retried. Fix it on the branch, push, and add \`queue\` again.`,
      'ends-runner': `**Out of the queue: its staging run ends before any gate reports.** No gate has given a verdict on this change, so this is evidence and not a verdict. Validated alone on top of ${code(b)} (${code(short(details.base || ''))}), its staging run ended twice without a report (${(details.runs || []).map((run) => `run ${run}`).join(', ')}), while ${code(b)} alone, with no change on it, passed the same staging before, between and after them (${(details.controls || []).map((run) => `run ${run}`).join(', ')}). Something this change does ends its runner; the queue cannot say what. Nothing landed and production did not change. Look at those runs, fix it on the branch, push, and add \`queue\` again when the checks are green.`,
      checks: `**Out of the queue: ${(details.checks || []).map(code).join(', ') || 'a check'} is not green on ${code(short(member.head))}.** The queue only takes a head whose checks all pass. Fix it, push, and add \`queue\` again.`,
      risk: `**Out of the queue: not enough people have approved ${code(short(member.head))}.**\n\n\`\`\`\n${details.text || 'risk: FAIL'}\n\`\`\`\n\nThe queue runs the risk rule itself, from \`main\`. An approval counts for one commit: get the approvals on this head, then add \`queue\` again.`,
      'needs-owner': `**Out of the queue: needs the owner.** It changes the pipeline's own files (${pathList}). The queue does not land those; the owner does, by hand.`,
      stacked: `**Out of the queue: this branch contains commits of ${details.against}, which has not landed.** Landing this would land them too, without that pull request's own checks, approvals or record. Land ${details.against} first, or take its commits out of this branch; then add \`queue\` again.`,
      'head-moved': `**Out of the queue: the branch moved.** The queue admitted ${code(short(member.head))}; the branch is now at ${code(short(details.now))}. What was validated is not what the branch holds, so nothing from it landed. Add \`queue\` again when the checks are green on the new head.`,
      held: `**Set aside for a person.** It passed staging, and its rollout was stopped on the business metric alone: ${details.why || 'adoption requests per visit were lower on the candidate than on the stable slot over the same minutes'}${details.run ? ` (run ${details.run})` : ''}. Its error rate was not worse. Traffic went back to the stable slot, nothing of it landed, and the queue has gone on without it: what was behind it may land before it does. A business metric moves for reasons that are not the change, so a person decides. Adding \`queue\` again on its own is refused while this commit (${code(short(member.head))}) is what the branch holds. Push a new commit and add \`queue\` again; or, if a person has looked and wants this commit rolled out as it is, someone other than its author adds \`${LABEL.again}\` beside \`queue\`, and the log records who. Or leave it out.`,
      'held-unchanged': `**Still set aside.** This commit (${code(short(member.head))}) was set aside in queue record ${details.record} on what its rollout showed, and it has not changed since. Rolling it out again as it is would put the same build in front of visitors again and get the same answer; landing it without a rollout would skip the answer it already has. Push a new commit and add \`queue\` again; or, if a person has looked and wants this commit rolled out as it is, someone other than its author adds \`${LABEL.again}\` beside \`queue\`, and the log records who.${details.by ? ` (\`${LABEL.again}\` was on it, put there by ${details.by}: the author's own label, or a bot's, is not that word.)` : ''}`,
      'contract-migration': `**Out of the queue: it carries a migration with no down (${(details.migrations || []).map(code).join(', ')}).** In this lane a change is rolled out beside the build it would replace, and the way back from a rollout is to that build. A migration that cannot be taken back out removes that way back the moment it is applied: the build before it can no longer be served. The queue does not roll such a change out. A person lands it by hand; or split it, so that the step with a down and the code go through the queue first, and the step without one goes by hand once nothing reads the old shape.`,
      'label-removed': 'Taken out of the queue: the `queue` label was removed.',
      closed: 'Taken out of the queue: the pull request is no longer open.',
    }[reason];
    const record = { kind: 'ejected', reason, prs: brief([member]), ...(details.stage ? { stage: details.stage } : {}), ...(details.paths ? { paths: details.paths } : {}), ...(details.against ? { against: details.against } : {}), ...(details.run ? { run: details.run } : {}),
      ...(reason === 'held' ? { by: 'telemetry', metric: 'business' } : {}), ...(reason === 'held-unchanged' ? { of: details.record } : {}), ...(details.migrations ? { migrations: details.migrations } : {}),
      ...(reason === 'ends-runner' ? { by: 'evidence', runs: details.runs, controls: details.controls, base: details.base } : {}) };
    // The comment says which record this is the word for, so a later run can ask whether it arrived.
    const key = `${reason}:${member.head}:${this.log.records().length + 1}`;
    try {
      // A word to roll out again that is still on it as a label goes with it: it was for this stay.
      const word = this.fault !== 'rollout-word-outlives-exit' && member.labels?.includes(LABEL.again) ? [LABEL.again] : [];
      await this.forge.label(member.number, { add: BLAME[reason] || [], remove: [LABEL.queue, ...word] });
      await this.forge.comment(member.number, text, key);
    } catch (error) {
      if (!isInfra(error)) throw error;
      // It may be out of the queue already, and it has not been told why. The record says so, with the
      // words it is owed: the next run's settle() finishes it. Then this run ends for the platform.
      this.log.append({ ...record, untold: key, comment: text });
      this.say(`queue: #${member.number} left the queue (${reason}) and could not be told why (${error.detail}); the next run tells it`);
      throw error;
    }
    this.log.append(record);
    this.say(`queue: ejected #${member.number} (${reason}${details.stage ? ` at ${details.stage}` : ''})`);
  }

  // The comment first, the label last: the label is what settle() reads to know the telling was finished.
  // `again`: this is a second telling (settle()), so the comment may already be there.
  async announce(members, main, seq, { again = false } = {}) {
    for (const member of members) {
      const key = `landed:${member.head}`;
      if (!again || !(await this.forge.commented(member.number, key))) await this.forge.comment(member.number, `**Landed.** \`${this.branch}\` is now \`${main}\`${seq ? ` (queue record ${seq})` : ''}, and production served that commit before it landed. This pull request is \`${member.commit || member.head}\` in it.`, key);
      await this.forge.label(member.number, { add: [LABEL.landed], remove: [LABEL.queue] });
    }
  }

  // Telling the members of a landing that has happened. The landing is a fact whatever the forge does
  // next, so the platform failing here undoes nothing: it is noted, and the next run tells them (settle()).
  async told(members, main, seq) {
    try { await this.announce(members, main, seq); } catch (error) {
      if (!isInfra(error)) throw error;
      error.where = 'announce';
      error.prs = brief(members);
      const landed = seq || [...this.log.records()].reverse().find((r) => r.kind === 'landed')?.seq;
      this.note(error, { untold: true, landed });
      this.say(`queue: ${numbers(members)} landed and could not be told (${error.what}: ${error.detail}); the next run tells them`);
    }
  }

  // ---- deliberate, logged acts (the drain workflow's action input)

  // Clear a halt, or adopt a main the owner landed by hand. Refused unless production
  // serves main's head: clearing says "the estate is whole again", so it has to be.
  async clear(reason, actor) {
    if (!reason || !reason.trim()) throw new Error('a reason is required');
    this.git.sync();
    const b = this.branch;
    const main = this.git.ref(this.refs.branch);
    const production = this.git.ref(this.refs.production);
    // The slots are asked, and not only what production answers: a candidate that takes no traffic does not
    // show in the answer, and a lane cleared over one finds its door shut on every run after.
    const slots = this.fault === 'rollout-clear-blind' ? null : await this.slotsOf();
    if (slots?.candidate) throw new Error(`not cleared: ${this.candidateWords(slots)}. Clearing says the estate is whole, and it is not. Deploy ${b} first (${WORKFLOWS.labProduction}, mode sync), which replaces what is in both slots, then clear.`);
    const serving = await this.forge.productionServing(this.lane);
    if (serving !== main) throw new Error(`not cleared: production serves ${serving} and ${b} is ${main}. Deploy ${b} first (${this.lane.name === 'main' ? WORKFLOWS.production : WORKFLOWS.labProduction}, mode sync), then clear.`);
    const halt = this.haltRecord();
    const prepared = this.log.prepare({ kind: 'clear', reason, actor, main, production: main, production_old: production, ...(halt ? { halt: halt.seq, halted_for: halt.reason } : {}) });
    const updates = [this.log.update(prepared)];
    if (production !== main) updates.push({ ref: this.refs.production, to: main, expect: production || ZERO });
    if (this.git.ref(this.refs.halt)) updates.push({ ref: this.refs.halt, to: null, expect: this.git.ref(this.refs.halt) });
    const pushed = this.git.push(updates, { atomic: true });
    if (!pushed.ok) throw new Error(`not cleared: the push was refused\n${pushed.text}`);
    this.git.sync();
    this.say(`queue: cleared by ${actor}: ${reason} (record ${prepared.record.seq}; baseline ${b} ${short(main)})`);
    return prepared.record;
  }

  // Reset: make the lane's branch hold the tree of the branch it follows (`lab` follows `main`).
  // Only a lane that follows another can be reset; the main lane never is.
  //
  // Nothing is rewritten. If the lane's branch is behind, it moves forward to that commit; if it
  // has changes of its own, one commit is made on top of it with the other branch's tree and both
  // as parents. That commit goes the way a group goes: a group ref, staging, the lane's
  // production, then one push of the branch, the production tag and the log record. A reset can be
  // started in any state, a halt included: it ends with a branch, a tag and a production that
  // agree, which is what a halt waits for. Open pull requests on the lane are left alone.
  async reset(reason, actor) {
    if (!reason || !reason.trim()) throw new Error('a reason is required');
    const b = this.branch;
    const from = this.lane.resetsTo;
    if (!from) throw new Error(`not reset: the ${this.lane.name} lane follows no other branch, so there is nothing to reset it to`);
    this.git.sync();
    const source = this.git.ref(`refs/heads/${from}`);
    if (!source) throw new Error(`not reset: the remote has no ${from}`);
    const branch = this.git.ref(this.refs.branch);
    const production = this.git.ref(this.refs.production);
    const haltRef = this.git.ref(this.refs.halt);
    const halt = this.haltRecord();
    const records = this.log.records();
    const baseline = [...records].reverse().find((r) => ['landed', 'clear', 'reset'].includes(r.kind));
    // A reset deploys the tree of the branch the lane follows. If production's schema holds a migration with
    // no down that that tree does not carry, the build could not be served: refused, and nothing has moved.
    const noWay = this.fault === 'rollout-reset-over-migration' ? [] : this.noWayBackTo(await this.slotsOf(), source);
    if (noWay.length) throw new Error(`not reset: production's schema holds a migration with no down (${noWay.join(', ')}) that ${from} (${short(source)}) does not carry, so ${from}'s build could not be served. A reset is refused until \`${from}\` carries it: land the migration there, and then reset. (To go on without a reset: land a commit that carries it on ${b}, deploy it, and clear.)`);
    let head;
    if (!branch || this.git.isAncestor(branch, source)) head = source;
    else if (this.git.tree(branch) === this.git.tree(source) && this.git.isAncestor(source, branch)) head = branch;
    else head = this.git.commitTree(this.git.tree(source), [branch, source], `reset: ${b} takes the tree of ${from} (${short(source)})\n\nQueue-Reset: ${source}\n`);
    const settled = head === branch && production === branch && !haltRef && records.at(-1)?.kind !== 'intent' && baseline?.main === branch;
    if (settled && (await this.forge.productionServing(this.lane)) === branch) {
      this.say(`queue: ${b} (${short(branch)}) already holds the tree of ${from} (${short(source)}), and its production serves it: nothing to reset`);
      return null;
    }
    this.sweep();
    const tree = this.git.tree(head);
    const groupRef = `${this.refs.groupPrefix}${head.slice(0, 12)}`;
    // The workflow token may not push a change to a workflow file. When the branch the lane follows has one the lane
    // lacks, the remote says so here, on the first push, and nothing has moved.
    const workflows = (text) => (/workflows?\W+permission/i.test(text) ? `\n${from}'s workflow files differ from ${b}'s, and no workflow may push that. Someone who may bypass the ruleset on ${b} deletes ${b}; the next reset creates it again at ${from}.` : '');
    const created = this.git.push([{ ref: groupRef, to: head }]);
    if (!created.ok) throw new Error(`not reset: could not push the group ref ${groupRef}\n${created.text}${workflows(created.text)}`);
    try {
      this.say(`queue: reset ${b} to the tree of ${from} ${short(source)}: validating ${short(head)} on staging`);
      const verdict = this.fault === 'reset-unvalidated'
        ? { ok: true, sha: head, tree, run: null, attempt: null, digest: null }
        : await this.forge.validate({ ref: groupRef, sha: head, prs: [], lane: this.lane });
      if (!verdict.ok) throw new Error(`not reset: ${head} failed on staging at ${verdict.stage || 'unknown'} (run ${verdict.run}); nothing moved`);
      if (verdict.sha !== head || verdict.tree !== tree) throw new Error(`not reset: staging reported commit ${verdict.sha} (tree ${verdict.tree}); the reset commit is ${head} (tree ${tree})`);
      if (verdict.unattested?.length) throw new Error(`not reset: staging run ${verdict.run} does not vouch for ${head}: ${verdict.unattested.join('; ')}`);
      // Write-ahead, as for any group: from here until the outcome is recorded, production is in doubt.
      this.log.append({ kind: 'intent', reset: true, prs: [], base: branch, group_head: head, production, staging_run: verdict.run, staging_attempt: verdict.attempt ?? null, digest: verdict.digest });
      const deployed = await this.forge.deploy({ sha: head, mode: 'group', run: verdict.run, attempt: verdict.attempt ?? null, digest: verdict.digest, lane: this.lane });
      const undo = async (why) => { if (production) await this.rollback({ head, members: [] }, why); };
      if (!deployed.ok) { await undo('reset-failed'); throw new Error(`not reset: ${head} did not verify in production (run ${deployed.run}); nothing moved`); }
      await this.forge.setStatus(head, this.lane.status, 'success', `reset to ${from} ${short(source)}: validated on staging and verified in production`);
      const prepared = this.log.prepare({
        kind: 'reset', reason, actor, source, old_main: branch, main: head, group_head: head, production_old: production, production: head,
        staging_run: verdict.run, staging_attempt: verdict.attempt ?? null, deploy_run: deployed.run, deploy_attempt: deployed.attempt ?? null, digest: verdict.digest,
        ...(halt ? { halt: halt.seq, halted_for: halt.reason } : {}),
      });
      const updates = [
        ...(head === branch ? [] : [{ ref: this.refs.branch, to: head, expect: branch || ZERO }]),
        ...(head === production ? [] : [{ ref: this.refs.production, to: head, expect: production || ZERO }]),
        this.log.update(prepared),
        ...(haltRef ? [{ ref: this.refs.halt, to: null, expect: haltRef }] : []),
      ];
      let pushed = { ok: false, text: '' };
      for (let tries = 1; tries <= 4 && !pushed.ok; tries++) {
        pushed = this.git.push(updates, { atomic: true });
        // A status just written may not be visible to the push yet; only that refusal is retried.
        if (pushed.ok || !/Required status check/i.test(pushed.text)) break;
        await this.forge.wait(5000);
      }
      if (!pushed.ok) { await undo('reset-refused'); throw new Error(`not reset: the push was refused\n${pushed.text}${workflows(pushed.text)}`); }
      this.git.sync();
      this.say(`queue: RESET ${b} by ${actor}: ${reason} (record ${prepared.record.seq}; ${b} ${branch ? short(branch) : 'created'} -> ${short(head)}, the tree of ${from} ${short(source)})`);
      return prepared.record;
    } finally {
      this.git.push([{ ref: groupRef, to: null }]);
    }
  }

  async clearBreaker(reason, actor) {
    if (!reason || !reason.trim()) throw new Error('a reason is required');
    this.git.sync();
    const record = this.log.append({ kind: 'breaker-clear', reason, actor });
    this.say(`queue: circuit breaker cleared by ${actor}: ${reason} (record ${record.seq})`);
    return record;
  }

  async status() {
    this.git.sync();
    const records = this.log.records();
    const halt = this.haltRecord();
    const lastIndex = (kind) => records.map((r) => r.kind).lastIndexOf(kind);
    const lines = [
      ...(this.lane.name === 'main' ? [] : [`lane        ${this.lane.name}`]),
      `${this.branch.padEnd(12)}${this.git.ref(this.refs.branch)}`,
      `production  ${this.git.ref(this.refs.production)}`,
      `halted      ${halt ? `yes: ${halt.reason}: ${halt.detail}` : 'no'}`,
      `breaker     ${lastIndex('breaker-trip') > lastIndex('breaker-clear') ? 'tripped: groups of one' : 'closed'}`,
      `platform    ${this.infraRuns(records)} run(s) one after another ended on the platform (limit ${this.cfg.infraLimit})${this.infraRuns(records) ? '; the next run is the schedule\'s, or one started by hand' : ''}`,
      `in doubt    ${unsettled(records, this.fault) ? `YES: an intent has no outcome, so production may serve a group that did not land. ${halt ? `The queue is halted, so no run will put production back: ${this.wayOut()}` : 'The next run puts production back.'}` : 'no'}`,
      `records     ${records.length}`,
      ...records.slice(-10).map((r) => `  ${r.seq} ${r.at} ${r.kind}${r.reason ? ` (${r.reason})` : ''} ${(r.prs || []).map((pr) => `#${pr.number}`).join(' ')}`),
    ];
    for (const line of lines) this.say(line);
    return { halted: Boolean(halt), records };
  }
}

// node queue/driver.mjs [--lane NAME] run | status | clear REASON | clear-breaker REASON | reset REASON
// The lane is `main` unless --lane or QUEUE_LANE says otherwise.
// Inside the drain workflow: the working directory is a full clone of the branch the run is on and GH_TOKEN is the workflow token.
// Told to stop (a signal: the job was cancelled). Only a run that rolls out reads the flag this sets, at the
// door and at each look of a rollout, so only such a run gets a handler: it puts traffic back and ends
// recorded. Anywhere else a handler would only keep the process from ending when it is told to, so there is
// none, and the signal ends the process as it always did. Returns the signals it listens for.
export function stops(driver, target = process) {
  if (!driver.rollsOut()) return [];
  const signals = ['SIGTERM', 'SIGINT'];
  for (const signal of signals) target.on(signal, () => driver.cancel(signal));
  return signals;
}

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf('--lane');
  const lane = laneNamed(at >= 0 ? args.splice(at, 2)[1] : process.env.QUEUE_LANE || 'main');
  const [action = 'run', ...rest] = args;
  // Everything but `status` writes, and is only ever done by the drain workflow, running from a branch
  // whose copy of it may drive this lane: main for the main lane; main, or the lane's own branch, for another.
  const trusted = process.env.GITHUB_ACTIONS === 'true' && lane.runsFrom.some((branch) => process.env.GITHUB_REF === `refs/heads/${branch}`);
  if (['run', 'clear', 'clear-breaker', 'reset'].includes(action) && !trusted) {
    const laneInput = lane.name === 'main' ? '' : ` -f lane=${lane.name}`;
    console.error(`queue: \`${action}\` runs only in ${WORKFLOWS.drain}, on ${lane.runsFrom.join(' or ')}: gh workflow run ${WORKFLOWS.drain} --ref main${laneInput}${action === 'run' ? '' : ` -f action=${action} -f reason='...'`}`);
    process.exit(2);
  }
  const { GitHubForge } = await import('./forge-github.mjs');
  const forge = new GitHubForge(process.env, lane);
  const driver = new Driver({ git: new Git(process.cwd(), process.env, lane), forge, cfg: config(process.env, lane), fault: process.env.QUEUE_FAULT || '', lane });
  const reason = rest.join(' ') || process.env.REASON || '';
  // 3: halted. 4: the platform failed and the run ended for it; nothing was ejected, and the next run tries again.
  if (action === 'run') {
    stops(driver);
    const result = await driver.run();
    process.exit(result.state === 'halted' ? 3 : result.state === 'infra' ? 4 : 0);
  }
  if (action === 'status') { await driver.status(); return; }
  if (action === 'clear' || action === 'clear-breaker' || action === 'reset') {
    await forge.requireMayClear(lane);
    if (action === 'clear') await driver.clear(reason, forge.actor());
    else if (action === 'clear-breaker') await driver.clearBreaker(reason, forge.actor());
    else await driver.reset(reason, forge.actor());
    return;
  }
  console.error('usage: node queue/driver.mjs [--lane NAME] run | status | clear REASON | clear-breaker REASON | reset REASON');
  process.exit(2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(`queue: ${error.message}`); process.exit(1); });
}
