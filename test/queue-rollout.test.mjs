// The arithmetic and the rules of a rollout judged on telemetry (queue/rollout.mjs), with numbers
// written by hand. The stand-in production generates tidy numbers; these do not come from it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTION, analyse, decide, describe, malformed, parseSteps, settings, summary, unworkable, zScore } from '../queue/rollout.mjs';
import { VERDICT, verdictOf, blames } from '../queue/failure.mjs';
import { NORMAL, Production, TAKES } from '../queue/production-fake.mjs';

const cfg = settings({});
const slot = (visits, errors, adoptions, synthetic = 0) => ({ visits, errors, adoptions, synthetic: { visits: synthetic, errors: 0 } });
const stable = slot(9000, 180, 882);

test('settings: the steps rise, stay below all of the traffic, and every number is a bound', () => {
  assert.deepEqual(cfg.steps, [{ weight: 10, minutes: 10 }, { weight: 50, minutes: 10 }]);
  assert.deepEqual(parseSteps('5:3, 25:5,75:8'), [{ weight: 5, minutes: 3 }, { weight: 25, minutes: 5 }, { weight: 75, minutes: 8 }]);
  for (const bad of ['', '10', '10:0', '100:5', '0:5', '50:5,10:5', '10:5,10:5', '10:5:1', 'ten:5']) assert.throws(() => parseSteps(bad), /ROLLOUT_STEPS/, bad);
  assert.throws(() => settings({ ROLLOUT_MIN_SAMPLE: '0' }), /ROLLOUT_MIN_SAMPLE/);
  assert.throws(() => settings({ ROLLOUT_EXTENDS: '-1' }), /ROLLOUT_EXTENDS/);
  assert.throws(() => settings({ ROLLOUT_MARGIN_Z: '4' }), /ROLLOUT_MARGIN_Z/);
  assert.equal(cfg.hold, 'aside');
  assert.equal(settings({ ROLLOUT_HOLD: 'halt' }).hold, 'halt');
  assert.throws(() => settings({ ROLLOUT_HOLD: 'wait' }), /ROLLOUT_HOLD/);
  assert.deepEqual([cfg.stableCeiling, cfg.minEffect, cfg.businessZ, cfg.maxMinutes], [0.25, 0.005, 3, 120]);
  for (const [name, bad] of [['ROLLOUT_STABLE_CEILING', '2'], ['ROLLOUT_MIN_EFFECT', '-0.1'], ['ROLLOUT_BUSINESS_Z', '0'], ['ROLLOUT_MAX_MINUTES', '0']]) assert.throws(() => settings({ [name]: bad }), new RegExp(name), name);
});

test('z: how far apart two rates are; no visits is no answer, not zero', () => {
  assert.equal(zScore(20, 1000, 180, 9000), 0);
  assert.ok(zScore(200, 1000, 180, 9000) > 20);
  assert.ok(zScore(5, 1000, 180, 9000) < -3);
  assert.equal(zScore(0, 0, 180, 9000), null);
  assert.equal(zScore(0, 1000, 0, 9000), 0);
});

test('the candidate is compared with the stable slot over the same window, and the answer is one of three', () => {
  const good = analyse({ candidate: slot(1000, 20, 98), stable }, cfg);
  assert.deepEqual([verdictOf(good), good.reason, decide(good)], [VERDICT.pass, 'not-worse', ACTION.promote]);
  const worse = analyse({ candidate: slot(1000, 200, 80), stable }, cfg);
  assert.deepEqual([verdictOf(worse), worse.metric, worse.reason, decide(worse)], [VERDICT.fail, 'technical', 'errors', ACTION.eject]);
  const marginal = analyse({ candidate: slot(1000, 30, 97), stable }, cfg);
  assert.deepEqual([verdictOf(marginal), marginal.reason], [VERDICT.unknown, 'marginal']);
  assert.ok(marginal.z.errors >= cfg.marginZ && marginal.z.errors < cfg.failZ);
});

test('not a fixed threshold: an error rate that would look terrible alone passes when the stable slot has it too', () => {
  const both = { candidate: slot(1000, 120, 88), stable: slot(9000, 1080, 792) };
  assert.equal(verdictOf(analyse(both, cfg)), VERDICT.pass);
  assert.equal(verdictOf(analyse(both, cfg, 'rollout-absolute-threshold')), VERDICT.fail);
});

test('telemetry that is not there, or cannot be read, is unknown: it never promotes and it never blames', () => {
  for (const data of [null, undefined, {}, { stable }, { candidate: slot(0, 0, 0), stable }, { candidate: slot(1000, 20, 98) }, { candidate: slot(199, 4, 20), stable }]) {
    const seen = analyse(data, cfg);
    assert.equal(verdictOf(seen), VERDICT.unknown, JSON.stringify(data));
    assert.equal(blames(seen), false, JSON.stringify(data));
    for (const extended of [0, 1, 2, 3]) {
      for (const hold of ['aside', 'halt']) assert.ok([ACTION.wait, ACTION.stop].includes(decide(seen, { extended, limit: 2, hold })), `${JSON.stringify(data)} after ${extended}`);
    }
  }
  assert.deepEqual([analyse(null, cfg).reason, analyse({}, cfg).reason, analyse({ stable }, cfg).slots, analyse({ candidate: slot(1000, 20, 98) }, cfg).slots], ['unreadable', 'no-data', ['candidate'], ['stable']]);
  const thin = analyse({ candidate: slot(199, 4, 20), stable }, cfg);
  assert.deepEqual([thin.reason, thin.minimum], ['below-minimum', 200]);
  assert.equal(verdictOf(analyse({ candidate: slot(200, 4, 20), stable }, cfg)), VERDICT.pass);
  // The two mutations the cases must catch: no visits read as "no errors", and no answer read as the worst one.
  assert.equal(verdictOf(analyse({ candidate: slot(0, 0, 0), stable }, cfg, 'rollout-promote-on-no-data')), VERDICT.pass);
  assert.equal(verdictOf(analyse(null, cfg, 'rollout-fail-on-unknown')), VERDICT.fail);
});

test('unknown waits a bounded number of times and then stops for the platform; a provider that cannot be read is not waited on', () => {
  const thin = analyse({ candidate: slot(50, 1, 5), stable }, cfg);
  assert.equal(decide(thin, { extended: 0, limit: 2 }), ACTION.wait);
  assert.equal(decide(thin, { extended: 1, limit: 2 }), ACTION.wait);
  assert.equal(decide(thin, { extended: 2, limit: 2 }), ACTION.stop);
  assert.equal(decide(thin, { extended: 0, limit: 0 }), ACTION.stop);
  assert.equal(decide(analyse(null, cfg), { extended: 0, limit: 2 }), ACTION.stop);
  // An answer of no shape anybody knows is unknown as well.
  for (const odd of [undefined, {}, { verdict: 'a-new-word' }, { ok: false }]) assert.equal(decide(odd, { extended: 5, limit: 2 }), ACTION.stop, JSON.stringify(odd));
});

test('a fail on the business metric alone sets the one change aside; asked to, it halts instead; it is never the error-rate verdict', () => {
  const dull = analyse({ candidate: slot(1000, 20, 49), stable }, cfg);
  assert.deepEqual([verdictOf(dull), dull.metric, dull.reason, blames(dull)], [VERDICT.fail, 'business', 'adoptions', true]);
  assert.equal(decide(dull, { extended: 0, limit: 2 }), ACTION.aside);
  assert.equal(decide(dull, { extended: 0, limit: 2, hold: 'aside' }), ACTION.aside);
  assert.equal(decide(dull, { extended: 0, limit: 2, hold: 'halt' }), ACTION.halt);
  // Better on the business metric is not a finding, and worse on both is the technical verdict.
  assert.equal(verdictOf(analyse({ candidate: slot(1000, 20, 200), stable }, cfg)), VERDICT.pass);
  const both = analyse({ candidate: slot(1000, 200, 20), stable }, cfg);
  assert.deepEqual([both.metric, decide(both, { hold: 'halt' })], ['technical', ACTION.eject]);
});

test('verification traffic is reported apart and is not in the rates; counted in, it changes the verdict', () => {
  const data = { candidate: slot(900, 18, 88, 400), stable: slot(8100, 162, 794) };
  const apart = analyse(data, cfg);
  assert.deepEqual([verdictOf(apart), apart.candidate.visits, apart.candidate.synthetic_visits], [VERDICT.pass, 900, 400]);
  const counted = analyse(data, cfg, 'rollout-count-probes');
  assert.deepEqual([verdictOf(counted), counted.metric, counted.candidate.visits], [VERDICT.fail, 'business', 1300]);
});

test('what is said and what is logged can be checked by hand', () => {
  const worse = analyse({ candidate: slot(1000, 200, 80), stable }, cfg);
  assert.match(describe(worse), /20\.0% against 2\.0% for the stable slot over the same minutes/);
  assert.match(describe(analyse({ stable }, cfg)), /no visits were recorded for candidate.*missing data is not a pass/);
  assert.match(describe(analyse(null, cfg)), /could not be read/);
  assert.deepEqual(summary(10, worse), { weight: 10, verdict: 'fail', reason: 'errors', metric: 'technical', z: worse.z, candidate: { visits: 1000, errors: 200, adoptions: 80, synthetic_visits: 0 }, stable: { visits: 9000, errors: 180, adoptions: 882 } });
});

// ---- an answer is read before it is believed

const healthy = { visits: 1000, errors: 20, adoptions: 100 };
const base = { visits: 9000, errors: 180, adoptions: 900 };
// Every input an independent read of the analysis tried, and what each must come to. Before, a missing
// count was zero: rows 2 to 6 blamed a healthy candidate or passed a failing one, and row 7 threw.
const ROWS = [
  ['baseline healthy', { candidate: healthy, stable: base }, 'pass', 'not-worse'],
  ['candidate has no errors field', { candidate: { visits: 1000, adoptions: 100 }, stable: base }, 'unknown', 'malformed'],
  ['candidate errors field null', { candidate: { visits: 1000, errors: null, adoptions: 100 }, stable: base }, 'unknown', 'malformed'],
  ['stable has no errors field (candidate healthy)', { candidate: healthy, stable: { visits: 9000, adoptions: 900 } }, 'unknown', 'malformed'],
  ['candidate has no adoptions field (candidate healthy)', { candidate: { visits: 1000, errors: 20 }, stable: base }, 'unknown', 'malformed'],
  ['stable has no adoptions field, candidate adopts nothing', { candidate: { visits: 1000, errors: 20, adoptions: 0 }, stable: { visits: 9000, errors: 180 } }, 'unknown', 'malformed'],
  ['candidate visits NaN', { candidate: { visits: NaN, errors: 20, adoptions: 100 }, stable: base }, 'unknown', 'malformed'],
  ['candidate errors NaN', { candidate: { visits: 1000, errors: NaN, adoptions: 100 }, stable: base }, 'unknown', 'malformed'],
  ['candidate errors exceed visits', { candidate: { visits: 1000, errors: 5000, adoptions: 100 }, stable: base }, 'unknown', 'malformed'],
  ['candidate errors negative', { candidate: { visits: 1000, errors: -500, adoptions: 100 }, stable: base }, 'unknown', 'malformed'],
  ['candidate visits negative', { candidate: { visits: -1000, errors: 20, adoptions: 100 }, stable: base }, 'unknown', 'malformed'],
  ['stable errors negative (candidate healthy)', { candidate: healthy, stable: { visits: 9000, errors: -180, adoptions: 900 } }, 'unknown', 'malformed'],
  ['counts as strings', { candidate: { visits: '1000', errors: '200', adoptions: '100' }, stable: { visits: '9000', errors: '180', adoptions: '900' } }, 'unknown', 'malformed'],
  ['candidate adoptions NaN', { candidate: { visits: 1000, errors: 20, adoptions: NaN }, stable: base }, 'unknown', 'malformed'],
  ['candidate visits Infinity', { candidate: { visits: Infinity, errors: 20, adoptions: 100 }, stable: base }, 'unknown', 'malformed'],
  ['a count with a fraction', { candidate: { visits: 1000.5, errors: 20, adoptions: 100 }, stable: base }, 'unknown', 'malformed'],
  ['more adoptions than visits', { candidate: { visits: 1000, errors: 20, adoptions: 2000 }, stable: base }, 'unknown', 'malformed'],
  ['verification counts that are not counts', { candidate: { ...healthy, synthetic: { visits: 'many', errors: 0 } }, stable: base }, 'unknown', 'malformed'],
  ['a slot that is a number', { candidate: 7, stable: base }, 'unknown', 'malformed'],
  ['data is an array', [], 'unknown', 'malformed'],
  ['data is a string', 'oops', 'unknown', 'malformed'],
  ['candidate 100% errors, stable 100% errors', { candidate: { visits: 1000, errors: 1000, adoptions: 0 }, stable: { visits: 9000, errors: 9000, adoptions: 0 } }, 'unknown', 'stable-unhealthy'],
  ['candidate 60% errors, stable 100% errors (stable broken)', { candidate: { visits: 1000, errors: 600, adoptions: 40 }, stable: { visits: 9000, errors: 9000, adoptions: 0 } }, 'unknown', 'stable-unhealthy'],
  ['stable just under the ceiling, candidate the same', { candidate: { visits: 1000, errors: 240, adoptions: 70 }, stable: { visits: 9000, errors: 2160, adoptions: 630 } }, 'pass', 'not-worse'],
  // With enough visits any difference is "significant". Three tenths of a point is under the minimum effect.
  ['tiny effect, big sample: 2.0% against 2.3% at 200k each', { candidate: { visits: 200000, errors: 4600, adoptions: 20000 }, stable: { visits: 200000, errors: 4000, adoptions: 20000 } }, 'pass', 'not-worse'],
  ['the same sample, a full point apart', { candidate: { visits: 200000, errors: 6000, adoptions: 20000 }, stable: { visits: 200000, errors: 4000, adoptions: 20000 } }, 'fail', 'errors'],
  // The business metric has a threshold of its own and no band below it: short of the threshold it is not a finding.
  ['adoption lower, short of its threshold (z about -2.4)', { candidate: { visits: 1000, errors: 20, adoptions: 76 }, stable: base }, 'pass', 'not-worse'],
  ['persistently marginal errors (3.0% against 2.0%)', { candidate: { visits: 1000, errors: 30, adoptions: 100 }, stable: base }, 'unknown', 'marginal'],
];

test('every row of the table: an absent or impossible count is unknown on either slot, never zero, never a verdict', () => {
  for (const [name, data, verdict, reason] of ROWS) {
    const seen = analyse(data, cfg);
    assert.deepEqual([verdictOf(seen), seen.reason], [verdict, reason], name);
    if (verdict === 'unknown') {
      assert.equal(blames(seen), false, name);
      for (const hold of ['aside', 'halt']) assert.ok([ACTION.wait, ACTION.stop].includes(decide(seen, { extended: 0, limit: 2, hold })), name);
      assert.equal(decide(seen, { extended: 2, limit: 2 }), ACTION.stop, name);
    }
    assert.equal(typeof describe(seen), 'string', name);
  }
  // The mutation the driver's case must catch: the same rows, with a missing count read as zero.
  assert.equal(verdictOf(analyse(ROWS[3][1], cfg, 'rollout-trust-counts')), VERDICT.fail);
  assert.equal(verdictOf(analyse({ candidate: { visits: 1000, adoptions: 100 }, stable: base }, cfg, 'rollout-trust-counts')), VERDICT.pass);
  assert.equal(verdictOf(analyse(ROWS[21][1], cfg, 'rollout-no-floor')), VERDICT.pass);
  assert.equal(malformed(undefined), '');
  assert.match(malformed({ visits: 10, errors: 1 }), /has no adoptions/);
});

test('property: whatever it is handed, the analysis answers pass, fail or unknown and never throws; and it gives a verdict only on counts it could read', () => {
  let seed = 20261224;
  const random = () => { seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
  const pick = (list) => list[Math.floor(random() * list.length)];
  const JUNK = [undefined, null, NaN, Infinity, -Infinity, -1, 0, 1, 1.5, 199, 200, 1000, 90000, '5', '', 'x', true, false, {}, [], [1, 2], () => 1, Symbol.iterator, 10n];
  const number = () => (random() < 0.7 ? Math.floor(random() * 20000) : pick(JUNK));
  const slot = () => {
    if (random() < 0.15) return pick(JUNK);
    const made = {};
    for (const field of ['visits', 'errors', 'adoptions']) if (random() < 0.9) made[field] = number();
    if (random() < 0.3) made.synthetic = random() < 0.5 ? { visits: number(), errors: number() } : pick(JUNK);
    return made;
  };
  const answer = () => {
    if (random() < 0.1) return pick(JUNK);
    const made = {};
    if (random() < 0.9) made.candidate = slot();
    if (random() < 0.9) made.stable = slot();
    return made;
  };
  const counts = { pass: 0, fail: 0, unknown: 0 };
  for (let i = 0; i < 4000; i++) {
    const data = answer();
    let seen;
    assert.doesNotThrow(() => { seen = analyse(data, cfg); }, `input ${i}`);
    const verdict = verdictOf(seen);
    assert.ok(['pass', 'fail', 'unknown'].includes(verdict), `input ${i}: ${verdict}`);
    assert.ok(typeof seen.reason === 'string' && Object.values(ACTION).includes(decide(seen, { extended: 0, limit: 2 })), `input ${i}`);
    assert.doesNotThrow(() => { describe(seen); summary(10, seen); }, `input ${i}`);
    counts[verdict]++;
    if (verdict !== 'unknown') {
      // A verdict stands on two slots whose counts are whole, in range, and enough.
      for (const which of ['candidate', 'stable']) {
        assert.equal(malformed(data[which]), '', `input ${i}: a ${verdict} on a ${which} slot that cannot be read`);
        assert.ok(data[which].visits >= cfg.minSample && data[which].errors <= data[which].visits, `input ${i}`);
      }
      assert.ok(data.stable.errors / data.stable.visits <= cfg.stableCeiling, `input ${i}: a ${verdict} against a stable slot over the ceiling`);
    }
  }
  // The generator reaches all three, or the property says less than it seems to.
  assert.ok(counts.pass > 0 && counts.fail > 0 && counts.unknown > 0, JSON.stringify(counts));
});

// ---- the stand-in production (queue/production-fake.mjs)

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const made = (traits = {}, seed = 1) => { const production = new Production({ seed, traits: (sha) => traits[sha] || {} }); production.serving = A; return production; };
const ids = (production) => production.schema.map((migration) => migration.id);

test('stand-in: the same seed gives the same visits; traffic is split by the weight; the window starts where it is told', () => {
  const run = (seed) => { const p = made({}, seed); p.place(B); p.weight = 10; p.bake(10); return p.telemetry(0); };
  assert.deepEqual(run(7), run(7));
  const data = run(7);
  assert.deepEqual([data.candidate.visits, data.stable.visits], [NORMAL.visits, 9 * NORMAL.visits]);
  assert.ok(Math.abs(data.candidate.errors - 20) <= 10 && Math.abs(data.stable.errors - 180) <= 10, JSON.stringify(data));
  const p = made();
  p.place(B); p.weight = 50; p.bake(4);
  const marker = p.markers.at(-1);
  assert.deepEqual([marker.slot, marker.sha, marker.at], ['candidate', B, TAKES.deploy]);
  assert.equal(p.telemetry(marker.at + 3).candidate.visits, 2 * 500);
  assert.equal(p.answer(), `mixed:${A}+${B}@50`);
});

test('stand-in: a slot with nothing recorded is absent; labelled probes are apart from visitors; an answer can be made wrong in one field', () => {
  const p = made();
  p.place(B, 'run-7'); p.weight = 10; p.bake(5);
  assert.deepEqual(p.probe(), { labelled: true, requests: NORMAL.probes, serves: B, by: 'run-7' });
  assert.deepEqual([p.telemetry(0).candidate.visits, p.telemetry(0).candidate.synthetic.visits], [500, NORMAL.probes]);
  p.rig.missing = 'candidate';
  assert.equal(p.telemetry(0).candidate, undefined);
  p.rig = { dropLabel: true };
  p.probe();
  assert.deepEqual([p.telemetry(0).candidate.visits, p.telemetry(0).candidate.synthetic.visits], [500 + NORMAL.probes, NORMAL.probes]);
  p.rig = { corrupt: { slot: 'candidate', field: 'visits', value: NaN } };
  assert.ok(Number.isNaN(p.telemetry(0).candidate.visits));
  p.rig = { corrupt: { slot: 'stable', field: 'errors' } };
  assert.equal('errors' in p.telemetry(0).stable, false);
  // Who answers a verification: the candidate, nobody, or the stable slot.
  p.rig = { probe: 'gone' };
  assert.deepEqual([p.probe().serves, p.probe().by], [null, null]);
  p.rig = { probe: 'stable' };
  assert.deepEqual([p.probe().serves, p.probe().by], [A, 'stable']);
});

test('stand-in: migrations are read from the tree, forward and back; a down is run, rows stay, and one with no down is left applied', () => {
  const traits = { [B]: { migrations: [{ id: 'm1', kind: 'expand' }, { id: 'm2', kind: 'contract' }] }, [C]: { migrations: [{ id: 'm1', kind: 'expand' }] } };
  // Back, the quick way: what the placement applied and has a down is taken out. The rest stays.
  let p = made(traits);
  assert.deepEqual(p.place(B).migrations.map((m) => [m.id, m.reversible]), [['m1', true], ['m2', false]]);
  assert.match(p.broken, /m2, which has no down/, 'a build written before a migration with no down cannot serve once it is applied');
  p.weight = 10; p.bake(3);
  const rows = p.rows;
  assert.ok(rows > 0);
  assert.deepEqual([p.abandon(), ids(p), p.rows, p.answer(), p.candidate], [{ down: ['m1'], took: TAKES.shift, done: true }, ['m2'], rows, A, null]);
  assert.deepEqual(p.abandon(), { down: [], took: 0, done: false }, 'asked again with no candidate there, it does nothing');
  assert.match(p.broken, /m2/);
  // Forward: deploying a build that declares a migration applies it, and one that still declares it keeps it.
  p = made(traits);
  assert.deepEqual([p.deploy(C), ids(p), p.broken], [{ took: TAKES.deploy, down: [], up: ['m1'] }, ['m1'], '']);
  assert.deepEqual([p.deploy(C), ids(p)], [{ took: TAKES.deploy, down: [], up: [] }, ['m1']]);
  // Back, by a deployment: a build that does not declare it has it taken out, where there is a down.
  assert.deepEqual([p.deploy(A), ids(p), p.broken], [{ took: TAKES.deploy, down: ['m1'], up: [] }, [], '']);
  // After a promotion the quick way is gone, and so is the old build from its slot.
  p = made(traits);
  p.place(C); p.promote();
  assert.deepEqual([p.answer(), p.retired, p.slots().schema, p.slots().placed], [C, [A], [{ id: 'm1', kind: 'expand', reversible: true }], []]);
  assert.ok(TAKES.deploy > TAKES.shift);
});

test('settings: an empty string is not given, and takes the default like any other; what cannot be carried out is named', () => {
  const blank = settings({ ROLLOUT_FAIL_Z: '', ROLLOUT_MARGIN_Z: '', ROLLOUT_BUSINESS_Z: '', ROLLOUT_STEPS: '', ROLLOUT_HOLD: '', ROLLOUT_WARMUP_MINUTES: '', ROLLOUT_MAX_MINUTES: '' });
  assert.deepEqual(blank, cfg);
  assert.equal(unworkable(cfg), '');
  assert.match(unworkable(settings({ ROLLOUT_STEPS: '10:200' })), /ROLLOUT_MAX_MINUTES \(120\) is shorter than a step/);
  assert.match(unworkable(settings({ ROLLOUT_STEPS: '10:30,50:10', ROLLOUT_MAX_MINUTES: '20' })), /ROLLOUT_MAX_MINUTES/);
  assert.match(unworkable(settings({ ROLLOUT_STEPS: '10:5,50:10', ROLLOUT_WARMUP_MINUTES: '5' })), /ROLLOUT_WARMUP_MINUTES \(5\)/);
  assert.equal(unworkable(settings({ ROLLOUT_STEPS: '10:5,50:10', ROLLOUT_WARMUP_MINUTES: '4' })), '');
  assert.equal(unworkable(settings({ ROLLOUT_STEPS: '10:120', ROLLOUT_MAX_MINUTES: '120' })), '');
});

test('a count too large to be exact is not a count: unknown, on either slot, and never a pass', () => {
  for (const big of [1e308, 2 ** 53, Number.MAX_SAFE_INTEGER + 2]) {
    const every = analyse({ candidate: { visits: big, errors: big, adoptions: 0, synthetic: { visits: 0, errors: 0 } }, stable }, cfg);
    assert.deepEqual([verdictOf(every), every.reason, every.slot], [VERDICT.unknown, 'malformed', 'candidate'], String(big));
    const other = analyse({ candidate: slot(1000, 20, 98), stable: { ...stable, visits: big } }, cfg);
    assert.deepEqual([verdictOf(other), other.reason, other.slot], [VERDICT.unknown, 'malformed', 'stable'], String(big));
  }
  assert.equal(malformed({ visits: Number.MAX_SAFE_INTEGER, errors: 0, adoptions: 0 }), '');
});

test('whatever is thrown inside it, the analysis answers unknown: an error, a string, null, nothing', () => {
  for (const thrown of [new Error('boom'), 'a string', null, undefined, 0, { message: 7 }]) {
    // The settings are read inside the analysis, so a setting that throws when read is a throw from inside it.
    const hostile = new Proxy(cfg, { get() { throw thrown; } });
    let answer;
    assert.doesNotThrow(() => { answer = analyse({ candidate: slot(1000, 20, 98), stable }, hostile); }, String(thrown));
    assert.deepEqual([verdictOf(answer), answer.reason, blames(answer)], [VERDICT.unknown, 'malformed', false], String(thrown));
    assert.equal(typeof answer.why, 'string');
  }
});

test('a step is judged on what is new since the last look: counts that have not grown, on either slot, are unknown and never a pass', () => {
  const data = { candidate: slot(1000, 20, 98, 10), stable };
  assert.equal(verdictOf(analyse(data, cfg, '', {})), VERDICT.pass);
  assert.equal(verdictOf(analyse(data, cfg, '', { before: { candidate: 900, stable: 8100 } })), VERDICT.pass);
  for (const before of [{ candidate: 1000, stable: 8100 }, { candidate: 900, stable: 9000 }, { candidate: 1000, stable: 9000 }, { candidate: 2000, stable: 9000 }]) {
    const answer = analyse(data, cfg, '', { before });
    assert.deepEqual([verdictOf(answer), answer.reason, blames(answer)], [VERDICT.unknown, 'no-new-data', false], JSON.stringify(before));
    assert.match(describe(answer), /have not grown since the last look/);
    assert.equal(decide(answer, { extended: 0, limit: 2 }), ACTION.wait);
    assert.equal(decide(answer, { extended: 2, limit: 2 }), ACTION.stop);
  }
  // A candidate that would fail is not failed on old counts either: nothing new was said about it.
  const worse = analyse({ candidate: slot(1000, 200, 98, 10), stable }, cfg, '', { before: { candidate: 1000, stable: 9000 } });
  assert.deepEqual([verdictOf(worse), worse.reason], [VERDICT.unknown, 'no-new-data']);
  assert.equal(verdictOf(analyse(data, cfg, 'rollout-judge-stale', { before: { candidate: 1000, stable: 9000 } })), VERDICT.pass);
});

test('verification was sent and none of it is counted apart: unknown, whatever the rates say, and never a verdict', () => {
  const dull = { candidate: slot(1300, 26, 90, 0), stable };
  assert.deepEqual([verdictOf(analyse(dull, cfg)), analyse(dull, cfg).metric], [VERDICT.fail, 'business']);
  const answer = analyse(dull, cfg, '', { probed: true });
  assert.deepEqual([verdictOf(answer), answer.reason, blames(answer)], [VERDICT.unknown, 'probes-uncounted', false]);
  assert.match(describe(answer), /the label was lost/);
  // No count of labelled traffic at all is the same: the provider does not report it apart.
  const bare = { candidate: { visits: 1000, errors: 20, adoptions: 98 }, stable };
  assert.equal(analyse(bare, cfg, '', { probed: true }).reason, 'probes-uncounted');
  assert.equal(verdictOf(analyse({ candidate: slot(1000, 20, 98, 10), stable }, cfg, '', { probed: true })), VERDICT.pass);
  assert.equal(verdictOf(analyse(dull, cfg, 'rollout-trust-unlabelled', { probed: true })), VERDICT.fail);
});
