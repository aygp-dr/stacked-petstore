// A rollout judged on telemetry: the rules, as pure functions. The driver calls them
// (queue/driver.mjs, rollout()); the stand-in production they are run against is in
// queue/production-fake.mjs. docs/rollout-model.md has the rules numbered and the table of
// what ends where.
//
// A rollout puts the validated build beside what production serves (two slots, `stable` and
// `candidate`), and moves traffic to it in steps. At each step the candidate is compared with
// the stable slot OVER THE SAME MINUTES. Not with a fixed threshold, and not with last week:
// if the platform is having a bad hour, both slots are having it.
//
// THREE VALUES, AS EVERYWHERE IN THE QUEUE (queue/failure.mjs), AND ONLY ONE OF THEM BLAMES.
//
//   pass      the candidate is not worse. The next step, or promotion.
//   fail      the candidate is worse, and that was read from telemetry about both slots. A
//             verdict on the change. On the technical metric (its error rate) traffic goes
//             back and the change is ejected. On the business metric alone (adoption requests
//             per visit) traffic goes back and the change is SET ASIDE for a person: out of the
//             queue under its own label, and the queue goes on. (ROLLOUT_HOLD=halt stops the
//             queue instead, with the change still in it.)
//   unknown   nobody could say: the provider could not be read; its answer is not counts
//             anybody can use (a field missing, a number that is not a whole number of visits);
//             it has no visits for a slot, or too few; the stable slot is itself unhealthy, so
//             there is nothing sound to compare with; or the difference is between "not worse"
//             and "worse". More minutes may settle all but the first, so the step is given its
//             minutes again a bounded number of times. Still unknown: nothing is promoted and
//             nobody is blamed. That is the platform's (the infra class): traffic goes back,
//             the run ends, the change keeps its label and its place.
//
// AN ANSWER IS READ BEFORE IT IS BELIEVED. A count that is missing is not zero. Each slot's
// visits, errors and adoptions must be whole numbers, none negative, none too large to be
// exact, errors and adoptions no more than visits; anything else, on either slot, is unknown. analyse() gives one of the
// three values for ANY input and never throws: the driver has traffic split while it asks.
//
// MISSING DATA NEVER PROMOTES, AND NEVER BLAMES. No visits recorded for the candidate is not
// "no errors", and it is not "errors" either.
//
// A business metric moves for reasons that are not the change, and every extra guardrail
// that can take a change out on its own adds false alarms. That is why it asks a person, and
// why it does not ask the whole queue to wait unless told to.
//
// The numbers a slot reports are of organic traffic. The verification traffic the pipeline
// sends is labelled where it is sent and reported apart (`synthetic`), so that the candidate
// is not judged on the pipeline's own probes: they visit and never adopt.
import { VERDICT, verdictOf, pass, fail, unknown } from './failure.mjs';

// What the driver does about an analysis.
//   promote   go on: the next step, or promotion after the last
//   wait      stay at this weight for the step's minutes again (bounded by `extends`)
//   eject     a verdict on the technical metric: roll back, then the queue's path for a production verdict
//   aside     a verdict on the business metric: roll back, set this one change aside, and go on
//   halt      the same verdict with ROLLOUT_HOLD=halt: roll back and stop the queue for a person
//   stop      still unknown: roll back and end the run for the platform; nothing ejected
export const ACTION = Object.freeze({ promote: 'promote', wait: 'wait', eject: 'eject', aside: 'aside', halt: 'halt', stop: 'stop' });

const whole = (name, text, fallback, least = 0) => {
  if (text === undefined || text === '') return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < least) throw new Error(`${name} must be a whole number, ${least} or more, got ${JSON.stringify(text)}`);
  return value;
};

const share = (name, text, fallback) => {
  if (text === undefined || text === '') return fallback;
  const value = Number(text);
  if (!(value >= 0 && value <= 1)) throw new Error(`${name} must be a share from 0 to 1, got ${JSON.stringify(text)}`);
  return value;
};

// "10:10,50:10": to 10% of traffic for ten minutes, then to 50% for ten. Promotion (all of
// it) follows the last step. Weights rise, and stay below 100: a step at 100 would be a
// promotion nobody analysed afterwards.
export function parseSteps(text) {
  const steps = String(text).split(',').map((item) => item.trim()).filter(Boolean).map((item) => {
    const [weight, minutes, ...rest] = item.split(':').map(Number);
    if (rest.length || !Number.isInteger(weight) || !Number.isInteger(minutes) || weight < 1 || weight > 99 || minutes < 1) throw new Error(`ROLLOUT_STEPS: ${JSON.stringify(item)} is not WEIGHT:MINUTES with a weight from 1 to 99 and at least one minute`);
    return { weight, minutes };
  });
  if (!steps.length) throw new Error('ROLLOUT_STEPS names no step');
  if (steps.some((step, i) => i > 0 && step.weight <= steps[i - 1].weight)) throw new Error(`ROLLOUT_STEPS: the weights must rise, got ${steps.map((step) => step.weight).join(', ')}`);
  return steps;
}

// Settings, from repository variables passed in as environment. Every one is a bound.
// A setting given as an empty string is not given: a repository variable that was never set arrives that way.
const given = (text, fallback) => (text === undefined || text === '' ? fallback : text);

export function settings(env = {}) {
  const failZ = Number(given(env.ROLLOUT_FAIL_Z, 3));
  const marginZ = Number(given(env.ROLLOUT_MARGIN_Z, 2));
  if (!(failZ > 0) || !(marginZ > 0) || marginZ > failZ) throw new Error(`ROLLOUT_MARGIN_Z (${marginZ}) and ROLLOUT_FAIL_Z (${failZ}) must be positive, the margin not above the failure`);
  // The business metric has a threshold of its own: it is a different question, asked of a noisier number.
  const businessZ = Number(given(env.ROLLOUT_BUSINESS_Z, 3));
  if (!(businessZ > 0)) throw new Error(`ROLLOUT_BUSINESS_Z must be positive, got ${JSON.stringify(env.ROLLOUT_BUSINESS_Z)}`);
  const hold = env.ROLLOUT_HOLD || 'aside';
  if (!['aside', 'halt'].includes(hold)) throw new Error(`ROLLOUT_HOLD must be aside or halt, got ${JSON.stringify(hold)}`);
  return {
    steps: parseSteps(given(env.ROLLOUT_STEPS, '10:10,50:10')),
    // Minutes after the deployment marker that are not judged: a build that has just started is not what is being asked about.
    warmupMinutes: whole('ROLLOUT_WARMUP_MINUTES', env.ROLLOUT_WARMUP_MINUTES, 2),
    // Organic visits each slot must have in the window before anything is said. A wait needs data points, not only minutes.
    minSample: whole('ROLLOUT_MIN_SAMPLE', env.ROLLOUT_MIN_SAMPLE, 200, 1),
    // How many times a step that is inconclusive is given its minutes again before a person is asked.
    extends: whole('ROLLOUT_EXTENDS', env.ROLLOUT_EXTENDS, 2),
    // An absolute floor under a comparison that is otherwise only relative: with the stable slot answering
    // more than this share of its visits with an error, it is no measure of anything, and the answer is unknown.
    stableCeiling: share('ROLLOUT_STABLE_CEILING', env.ROLLOUT_STABLE_CEILING, 0.25),
    // How much higher the candidate's error rate must be, in absolute terms, to be a fail at all: with enough
    // visits any difference is "significant", and a hundredth of a percent is not a reason to eject a change.
    minEffect: share('ROLLOUT_MIN_EFFECT', env.ROLLOUT_MIN_EFFECT, 0.005),
    // The longest a rollout may take by the driver's clock, from placing the candidate to its last answer.
    maxMinutes: whole('ROLLOUT_MAX_MINUTES', env.ROLLOUT_MAX_MINUTES, 120, 1),
    // What a verdict on the business metric alone does: `aside` sets the one change aside and the queue
    // goes on; `halt` stops the queue with the change still in it. docs/rollout-model.md has the cost of each.
    hold,
    failZ,
    marginZ,
    businessZ,
  };
}

// Settings that are each allowed and together cannot be carried out, in words, or '' if they can. The
// driver refuses them when a run starts, before anything is validated or placed.
//   a step longer than the whole rollout may take: it would be stopped for the clock before its first answer
//   a warm-up as long as the first step: the window that step is judged on would be empty
export function unworkable(cfg) {
  const long = cfg.steps.find((step) => step.minutes > cfg.maxMinutes);
  if (long) return `ROLLOUT_MAX_MINUTES (${cfg.maxMinutes}) is shorter than a step of ROLLOUT_STEPS (${long.weight}:${long.minutes}): that step could never be judged`;
  if (cfg.warmupMinutes >= cfg.steps[0].minutes) return `ROLLOUT_WARMUP_MINUTES (${cfg.warmupMinutes}) leaves the first step of ROLLOUT_STEPS (${cfg.steps[0].weight}:${cfg.steps[0].minutes}) no minutes to judge`;
  return '';
}

// How far apart two proportions are, in standard errors (the pooled two-proportion z). Positive: the
// first is higher. It is a plain test, looked at once a step; it is not a sequential test, and the
// thresholds are settings because of that.
export function zScore(x1, n1, x2, n2) {
  if (!(n1 > 0) || !(n2 > 0)) return null;
  const pooled = (x1 + x2) / (n1 + n2);
  const error = Math.sqrt(pooled * (1 - pooled) * (1 / n1 + 1 / n2));
  if (!(error > 0)) return 0;
  return (x1 / n1 - x2 / n2) / error;
}

const rate = (part, all) => (all > 0 ? Number((part / all).toFixed(4)) : null);
const FIELDS = ['visits', 'errors', 'adoptions'];
// Whole, not negative, and small enough to be exact: above 2^53 a count is no longer the number it says it is.
const count = (value) => Number.isSafeInteger(value) && value >= 0;

// What is wrong with one slot's answer, in words, or '' if it can be used. A slot that is absent is not
// wrong: it has no data, which is its own answer.
export function malformed(slot) {
  if (slot === undefined || slot === null) return '';
  if (typeof slot !== 'object' || Array.isArray(slot)) return 'is not a set of counts';
  for (const field of FIELDS) {
    if (!(field in slot)) return `has no ${field}`;
    if (!count(slot[field])) return `has ${field} ${JSON.stringify(typeof slot[field] === 'number' ? String(slot[field]) : slot[field])}, which is not a whole number of visits`;
  }
  if (slot.errors > slot.visits) return `has more errors (${slot.errors}) than visits (${slot.visits})`;
  if (slot.adoptions > slot.visits) return `has more adoption requests (${slot.adoptions}) than visits (${slot.visits})`;
  if (slot.synthetic !== undefined && (slot.synthetic === null || typeof slot.synthetic !== 'object' || !count(slot.synthetic.visits) || !count(slot.synthetic.errors) || slot.synthetic.errors > slot.synthetic.visits)) return 'has verification counts that are not whole numbers of requests';
  return '';
}

const read = (slot) => ({ visits: slot.visits, errors: slot.errors, adoptions: slot.adoptions });
const NOTHING = { visits: 0, errors: 0, adoptions: 0 };

// The candidate against the stable slot over the same window, as one answer: pass, fail or unknown.
// `data` is { candidate, stable }, each { visits, errors, adoptions, synthetic: { visits, errors } } or
// absent; or null when the provider could not be read at all. Whatever it is handed, it answers.
//
// `planted` is for queue/selftest.mjs only: the mutations of this function that the cases must catch.
//
// `look` is what the driver knows that the provider's answer does not say:
//   before   each slot's visits at the last look of this rollout, or null at the first. An answer whose counts
//            have not grown since then says nothing new, and is not judged again as if it did.
//   probed   verification traffic was sent to the candidate inside the window. If the provider counts none of
//            it apart, the label was lost: the probes are among the visitors or nowhere, and the rates are not
//            to be believed.
export function analyse(data, cfg, planted = '', look = {}) {
  try { return judge(data, cfg, planted, look || {}); } catch (error) {
    // Nothing above should throw. If something does, that is one more way of not knowing.
    return unknown({ reason: 'malformed', why: `the analysis could not read the answer (${error instanceof Error ? error.message : String(error)})`, candidate: { ...NOTHING, error_rate: null, adoption_rate: null, synthetic_visits: 0 }, stable: { ...NOTHING, error_rate: null, adoption_rate: null } });
  }
}

function judge(data, cfg, planted, look) {
  const blank = { candidate: { ...NOTHING, error_rate: null, adoption_rate: null, synthetic_visits: 0 }, stable: { ...NOTHING, error_rate: null, adoption_rate: null } };
  // Planted: no answer is read as the worst answer about the change.
  const none = (fields, seen = blank) => (planted === 'rollout-fail-on-unknown' ? fail({ ...fields, metric: 'technical', ...seen }) : unknown({ ...fields, ...seen }));
  if (data === null || data === undefined) return none({ reason: 'unreadable' });
  if (typeof data !== 'object' || Array.isArray(data)) return none({ reason: 'malformed', why: 'the provider\'s answer is not a set of slots' });
  // Read before believed. Planted: a missing or impossible count is taken as zero, as it once was.
  if (planted !== 'rollout-trust-counts') {
    for (const slot of ['candidate', 'stable']) {
      const wrong = malformed(data[slot]);
      if (wrong) return none({ reason: 'malformed', slot, why: `the answer for the ${slot} slot ${wrong}` });
    }
  }
  const lenient = (slot) => ({ visits: slot?.visits ?? 0, errors: slot?.errors ?? 0, adoptions: slot?.adoptions ?? 0 });
  const candidate = data.candidate ? (planted === 'rollout-trust-counts' ? lenient(data.candidate) : read(data.candidate)) : { ...NOTHING };
  const stable = data.stable ? (planted === 'rollout-trust-counts' ? lenient(data.stable) : read(data.stable)) : { ...NOTHING };
  if (planted === 'rollout-count-probes') {
    // Planted: the pipeline's own probes are counted as visitors.
    candidate.visits += data.candidate?.synthetic?.visits ?? 0;
    candidate.errors += data.candidate?.synthetic?.errors ?? 0;
  }
  const seen = {
    candidate: { ...candidate, error_rate: rate(candidate.errors, candidate.visits), adoption_rate: rate(candidate.adoptions, candidate.visits), synthetic_visits: data.candidate?.synthetic?.visits ?? 0 },
    stable: { ...stable, error_rate: rate(stable.errors, stable.visits), adoption_rate: rate(stable.adoptions, stable.visits) },
  };
  const empty = ['candidate', 'stable'].filter((slot) => !data[slot] || !(seen[slot].visits > 0));
  if (empty.length) {
    // Planted: a candidate nobody has visits for has no errors, so it passes.
    if (planted === 'rollout-promote-on-no-data') return pass({ reason: 'no-data', ...seen });
    return none({ reason: 'no-data', slots: empty }, seen);
  }
  // New since the last look, on both slots: both take visits at every weight a step may have. Planted: an
  // answer that repeats the last one is judged as if it were about this step.
  if (look.before && planted !== 'rollout-judge-stale' && (!(candidate.visits > look.before.candidate) || !(stable.visits > look.before.stable))) {
    return none({ reason: 'no-new-data', before: { candidate: look.before.candidate, stable: look.before.stable } }, seen);
  }
  // Verification was sent and none of it is counted apart. Planted: the counts are believed all the same.
  if (look.probed && planted !== 'rollout-trust-unlabelled' && !(seen.candidate.synthetic_visits > 0)) return none({ reason: 'probes-uncounted' }, seen);
  if (Math.min(candidate.visits, stable.visits) < cfg.minSample) return none({ reason: 'below-minimum', minimum: cfg.minSample }, seen);
  // The floor. A stable slot that is itself failing is no measure: against it a broken candidate looks
  // fine, and a fine one looks no better. Planted: the comparison is trusted whatever the stable slot does.
  if (planted !== 'rollout-no-floor' && stable.errors / stable.visits > cfg.stableCeiling) return none({ reason: 'stable-unhealthy', ceiling: cfg.stableCeiling }, seen);
  const errors = planted === 'rollout-absolute-threshold'
    // Planted: the candidate against a fixed error rate instead of against the stable slot now.
    ? (seen.candidate.error_rate > 0.05 ? cfg.failZ : 0)
    : zScore(candidate.errors, candidate.visits, stable.errors, stable.visits);
  if (!Number.isFinite(errors)) return none({ reason: 'malformed', why: 'the two error rates could not be compared' }, seen);
  const z = { errors: Number(errors.toFixed(2)) };
  const higher = candidate.errors / candidate.visits - stable.errors / stable.visits;
  if (errors >= cfg.failZ && (higher >= cfg.minEffect || planted === 'rollout-absolute-threshold')) return fail({ reason: 'errors', metric: 'technical', z, ...seen });
  if (errors >= cfg.marginZ && higher >= cfg.minEffect) return unknown({ reason: 'marginal', metric: 'technical', z, ...seen });
  const adoptions = zScore(candidate.adoptions, candidate.visits, stable.adoptions, stable.visits);
  if (!Number.isFinite(adoptions)) return none({ reason: 'malformed', why: 'the two adoption rates could not be compared' }, seen);
  z.adoptions = Number(adoptions.toFixed(2));
  if (adoptions <= -cfg.businessZ) return fail({ reason: 'adoptions', metric: 'business', z, ...seen });
  return pass({ reason: 'not-worse', z, ...seen });
}

// What follows from an analysis. `extended`: how many times this step has already been given its minutes
// again. Only a fail takes a change out, and nothing but an explicit fail reads as one (queue/failure.mjs).
export function decide(analysis, { extended = 0, limit = 0, hold = 'aside' } = {}) {
  const verdict = verdictOf(analysis);
  if (verdict === VERDICT.pass) return ACTION.promote;
  if (verdict === VERDICT.fail) {
    if (analysis.metric === 'technical') return ACTION.eject;
    return hold === 'halt' ? ACTION.halt : ACTION.aside;
  }
  // A provider that cannot be read is not helped by more minutes of traffic nobody can watch.
  if (analysis?.reason === 'unreadable') return ACTION.stop;
  return extended < limit ? ACTION.wait : ACTION.stop;
}

// One line a person can read, for a comment, a halt or the log.
export function describe(analysis) {
  const { candidate, stable, z = {} } = analysis;
  const pct = (value) => (value === null ? 'no data' : `${(value * 100).toFixed(1)}%`);
  const counts = `candidate ${candidate.visits} visits, stable ${stable.visits}`;
  switch (analysis.reason) {
    case 'unreadable': return 'the telemetry provider could not be read, so nothing can be said about the candidate';
    case 'malformed': return `${analysis.why || 'the provider\'s answer cannot be used'}; a count that is missing or impossible is not zero`;
    case 'stable-unhealthy': return `the stable slot is itself answering ${pct(stable.error_rate)} of its visits with an error (the ceiling is ${pct(analysis.ceiling)}), so there is nothing sound to compare the candidate's ${pct(candidate.error_rate)} with`;
    case 'no-data': return `no visits were recorded for ${(analysis.slots || []).join(' and ') || 'a slot'} in the window (${counts}); missing data is not a pass`;
    case 'below-minimum': return `too few visits to say (${counts}; each slot needs ${analysis.minimum})`;
    case 'no-new-data': return `the provider's counts have not grown since the last look (${counts}; then candidate ${analysis.before?.candidate}, stable ${analysis.before?.stable}): no new telemetry is not a pass`;
    case 'probes-uncounted': return `verification traffic was sent to the candidate and the provider counts none of it apart (${counts}): the label was lost on the way, so the probes are among the visitors or nowhere, and the rates are not to be believed`;
    case 'marginal': return `the candidate's error rate is ${pct(candidate.error_rate)} against ${pct(stable.error_rate)} for the stable slot over the same minutes (z ${z.errors}): more than chance would explain easily, less than a verdict`;
    case 'errors': return `the candidate's error rate is ${pct(candidate.error_rate)} against ${pct(stable.error_rate)} for the stable slot over the same minutes (z ${z.errors}; ${counts})`;
    case 'adoptions': return `adoption requests per visit are ${pct(candidate.adoption_rate)} on the candidate against ${pct(stable.adoption_rate)} on the stable slot over the same minutes (z ${z.adoptions}; ${counts}); its error rate is not worse`;
    default: return `the candidate is not worse than the stable slot over the same minutes (errors ${pct(candidate.error_rate)} against ${pct(stable.error_rate)}; adoption ${pct(candidate.adoption_rate)} against ${pct(stable.adoption_rate)}; ${counts})`;
  }
}

// What of an analysis goes into the log: enough to check the verdict by hand.
export const summary = (weight, analysis) => ({
  weight, verdict: verdictOf(analysis), reason: analysis.reason, ...(analysis.metric ? { metric: analysis.metric } : {}), ...(analysis.z ? { z: analysis.z } : {}),
  candidate: { visits: analysis.candidate.visits, errors: analysis.candidate.errors, adoptions: analysis.candidate.adoptions, synthetic_visits: analysis.candidate.synthetic_visits },
  stable: { visits: analysis.stable.visits, errors: analysis.stable.errors, adoptions: analysis.stable.adoptions },
});
