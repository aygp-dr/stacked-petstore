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
//   pass          the candidate is not worse. The next step, or promotion.
//   fail          the candidate is worse on the technical metric (its error rate). That is a
//                 verdict on the change: traffic goes back, the change is ejected.
//   inconclusive  there is not enough to say. Too few visits, no data for a slot, or a
//                 difference between "not worse" and "worse". More minutes may settle it, so
//                 the step is extended a bounded number of times; then a person is asked.
//
// One more thing asks for a person and never ejects: the candidate is worse on the business
// metric only (adoption requests per visit). A business metric moves for reasons that are not
// the change, and every extra guardrail that can roll back on its own adds false alarms.
//
// MISSING DATA NEVER PROMOTES. No visits recorded for the candidate is not "no errors".
//
// The numbers a slot reports are of organic traffic. The verification traffic the pipeline
// sends is labelled where it is sent and reported apart (`synthetic`), so that the candidate
// is not judged on the pipeline's own probes: they visit and never adopt.

export const OUTCOME = Object.freeze({ pass: 'pass', fail: 'fail', inconclusive: 'inconclusive' });

// What the driver does about an analysis.
//   promote   go on: the next step, or promotion after the last
//   wait      stay at this weight for the step's minutes again (bounded by `extends`)
//   eject     a verdict on the change: roll back, then the queue's ordinary path for a failure
//   hold      roll traffic back and stop for a person: neither promoted nor ejected
export const ACTION = Object.freeze({ promote: 'promote', wait: 'wait', eject: 'eject', hold: 'hold' });

const whole = (name, text, fallback, least = 0) => {
  if (text === undefined || text === '') return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < least) throw new Error(`${name} must be a whole number, ${least} or more, got ${JSON.stringify(text)}`);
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
export function settings(env = {}) {
  const failZ = Number(env.ROLLOUT_FAIL_Z ?? 3);
  const marginZ = Number(env.ROLLOUT_MARGIN_Z ?? 2);
  if (!(failZ > 0) || !(marginZ > 0) || marginZ > failZ) throw new Error(`ROLLOUT_MARGIN_Z (${marginZ}) and ROLLOUT_FAIL_Z (${failZ}) must be positive, the margin not above the failure`);
  return {
    steps: parseSteps(env.ROLLOUT_STEPS ?? '10:10,50:10'),
    // Minutes after the deployment marker that are not judged: a build that has just started is not what is being asked about.
    warmupMinutes: whole('ROLLOUT_WARMUP_MINUTES', env.ROLLOUT_WARMUP_MINUTES, 2),
    // Organic visits each slot must have in the window before anything is said. A wait needs data points, not only minutes.
    minSample: whole('ROLLOUT_MIN_SAMPLE', env.ROLLOUT_MIN_SAMPLE, 200, 1),
    // How many times a step that is inconclusive is given its minutes again before a person is asked.
    extends: whole('ROLLOUT_EXTENDS', env.ROLLOUT_EXTENDS, 2),
    failZ,
    marginZ,
  };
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

const organic = (slot) => ({ visits: slot?.visits ?? 0, errors: slot?.errors ?? 0, adoptions: slot?.adoptions ?? 0 });
const rate = (part, all) => (all > 0 ? Number((part / all).toFixed(4)) : null);

// The candidate against the stable slot over the same window. `data` is { candidate, stable }, each
// { visits, errors, adoptions, synthetic: { visits, errors } } or absent.
//
// `planted` is for queue/selftest.mjs only: the mutations of this function that the cases must catch.
export function analyse(data, cfg, planted = '') {
  const candidate = organic(data?.candidate);
  const stable = organic(data?.stable);
  if (planted === 'rollout-count-probes') {
    // Planted: the pipeline's own probes are counted as visitors.
    candidate.visits += data?.candidate?.synthetic?.visits ?? 0;
    candidate.errors += data?.candidate?.synthetic?.errors ?? 0;
  }
  const seen = {
    candidate: { ...candidate, error_rate: rate(candidate.errors, candidate.visits), adoption_rate: rate(candidate.adoptions, candidate.visits), synthetic_visits: data?.candidate?.synthetic?.visits ?? 0 },
    stable: { ...stable, error_rate: rate(stable.errors, stable.visits), adoption_rate: rate(stable.adoptions, stable.visits) },
  };
  const say = (outcome, reason, more = {}) => ({ outcome, reason, ...more, ...seen });
  const empty = ['candidate', 'stable'].filter((slot) => !data?.[slot] || seen[slot].visits === 0);
  if (empty.length) {
    if (planted === 'rollout-promote-on-no-data') return say(OUTCOME.pass, 'no-data');
    return say(OUTCOME.inconclusive, 'no-data', { slots: empty });
  }
  if (Math.min(candidate.visits, stable.visits) < cfg.minSample) return say(OUTCOME.inconclusive, 'below-minimum', { minimum: cfg.minSample });
  const errors = planted === 'rollout-absolute-threshold'
    // Planted: the candidate against a fixed error rate instead of against the stable slot now.
    ? (seen.candidate.error_rate > 0.05 ? cfg.failZ : 0)
    : zScore(candidate.errors, candidate.visits, stable.errors, stable.visits);
  const z = { errors: Number(errors.toFixed(2)) };
  if (errors >= cfg.failZ) return say(OUTCOME.fail, 'errors', { metric: 'technical', z });
  if (errors >= cfg.marginZ) return say(OUTCOME.inconclusive, 'marginal', { metric: 'technical', z });
  z.adoptions = Number(zScore(candidate.adoptions, candidate.visits, stable.adoptions, stable.visits).toFixed(2));
  if (z.adoptions <= -cfg.failZ) return say(OUTCOME.fail, 'adoptions', { metric: 'business', z });
  return say(OUTCOME.pass, 'not-worse', { z });
}

// What follows from an analysis. `extended`: how many times this step has already been given its minutes again.
export function decide(analysis, { extended = 0, limit = 0 } = {}, planted = '') {
  if (analysis.outcome === OUTCOME.pass) return ACTION.promote;
  if (analysis.outcome === OUTCOME.fail) {
    if (analysis.metric === 'technical') return ACTION.eject;
    // Planted: a business metric rolls back and ejects on its own.
    return planted === 'rollout-eject-on-business' ? ACTION.eject : ACTION.hold;
  }
  return extended < limit ? ACTION.wait : ACTION.hold;
}

// One line a person can read, for a comment, a halt or the log.
export function describe(analysis) {
  const { candidate, stable, z = {} } = analysis;
  const pct = (value) => (value === null ? 'no data' : `${(value * 100).toFixed(1)}%`);
  const counts = `candidate ${candidate.visits} visits, stable ${stable.visits}`;
  switch (analysis.reason) {
    case 'no-data': return `no visits were recorded for ${(analysis.slots || []).join(' and ') || 'a slot'} in the window (${counts}); missing data is not a pass`;
    case 'below-minimum': return `too few visits to say (${counts}; each slot needs ${analysis.minimum})`;
    case 'marginal': return `the candidate's error rate is ${pct(candidate.error_rate)} against ${pct(stable.error_rate)} for the stable slot over the same minutes (z ${z.errors}): more than chance would explain easily, less than a verdict`;
    case 'errors': return `the candidate's error rate is ${pct(candidate.error_rate)} against ${pct(stable.error_rate)} for the stable slot over the same minutes (z ${z.errors}; ${counts})`;
    case 'adoptions': return `adoption requests per visit are ${pct(candidate.adoption_rate)} on the candidate against ${pct(stable.adoption_rate)} on the stable slot over the same minutes (z ${z.adoptions}; ${counts}); its error rate is not worse`;
    default: return `the candidate is not worse than the stable slot over the same minutes (errors ${pct(candidate.error_rate)} against ${pct(stable.error_rate)}; adoption ${pct(candidate.adoption_rate)} against ${pct(stable.adoption_rate)}; ${counts})`;
  }
}

// What of an analysis goes into the log: enough to check the verdict by hand.
export const summary = (weight, analysis) => ({
  weight, outcome: analysis.outcome, reason: analysis.reason, ...(analysis.metric ? { metric: analysis.metric } : {}), ...(analysis.z ? { z: analysis.z } : {}),
  candidate: { visits: analysis.candidate.visits, errors: analysis.candidate.errors, adoptions: analysis.candidate.adoptions, synthetic_visits: analysis.candidate.synthetic_visits },
  stable: { visits: analysis.stable.visits, errors: analysis.stable.errors, adoptions: analysis.stable.adoptions },
});
