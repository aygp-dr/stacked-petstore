import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decide, floor, matches, TIERS } from '../lib/risk.mjs';

const config = JSON.parse(fs.readFileSync(new URL('../risk.json', import.meta.url), 'utf8'));
const directory = new URL('../fixtures/risk/', import.meta.url);
const file = (path, status = 'modified', additions = 1, deletions = 0) => ({ path, status, additions, deletions });

test('path patterns match what they say', () => {
  assert.ok(matches('README.md', config.low) && matches('docs/a/b.md', config.low) && matches('a/b/NOTES.md', config.low));
  assert.ok(!matches('site/app.js', config.low));
  assert.ok(matches('.github/workflows/ci.yml', config.high) && matches('gates/risk.mjs', config.high) && matches('REVIEW.md', config.high));
  assert.ok(!matches('lib/pets.mjs', config.high) && !matches('gate.mjs.bak', config.high));
  assert.ok(matches('queue/driver.mjs', config.high) && matches('stamp.mjs', config.high) && matches('docs/queue-model.md', config.high));
  assert.ok(matches('docs/queue-model.md', config.low), 'a rule file that is also documentation must still come out high');
  assert.equal(TIERS[floor([file('docs/queue-model.md')], config).tier], 'high');
});

test('veto before score: a kind of change that is high whatever its size', () => {
  const tier = (files, settings = config) => TIERS[floor(files, settings).tier];
  // Both directions: one line of a flag is high, one line of an ordinary file is not.
  assert.equal(tier([file('data/flags.json', 'modified', 1, 1)]), 'high');
  assert.equal(tier([file('site/app.js', 'modified', 1, 1)]), 'medium');
  assert.equal(tier([file('data/pets.json', 'modified', 1, 1)]), 'medium', 'the data beside the flags is not a flag');
  // It is the class that rates it: without the class the same diff is an ordinary change.
  assert.equal(tier([file('data/flags.json', 'modified', 1, 1)], { ...config, veto: [] }), 'medium');
  // The reason says what kind of change it is, not that it is part of the pipeline.
  const { reasons } = floor([file('data/flags.json', 'modified', 1, 1)], config);
  assert.ok(reasons.some((reason) => reason.startsWith('turns a feature on or off')) && !reasons.some((reason) => reason.includes('pipeline')), reasons.join('; '));
  // A veto is a floor: documentation beside it does not lower it, and a label cannot.
  assert.equal(tier([file('data/flags.json'), file('README.md')]), 'high');
  assert.equal(decide({ files: [file('data/flags.json')], commits: [], reviews: [], labels: ['risk:low'], author: 'a', head: 'h' }, config).tier, 'high');
  // The classes that were already high by path, pinned at one line each: a limit, a promise, the pipeline, the queue.
  for (const path of ['budget.json', 'contract.json', '.github/workflows/10-code.yml', 'queue/driver.mjs']) assert.equal(tier([file(path, 'modified', 1, 1)]), 'high', path);
  // Every class in risk.json names its paths and says what it is.
  for (const veto of config.veto) assert.ok(veto.class && veto.says && Array.isArray(veto.paths) && veto.paths.length, JSON.stringify(veto));
});

for (const name of fs.readdirSync(directory).filter((f) => f.endsWith('.json')).sort()) {
  test(`recorded pull request: ${name.replace('.json', '')}`, () => {
    const { expect, ...input } = JSON.parse(fs.readFileSync(new URL(name, directory), 'utf8'));
    const result = decide(input, config);
    assert.deepEqual({ tier: result.tier, required: result.required, pass: result.pass }, expect);
  });
}

// Properties, over seeded random pull requests: nothing may ever lower a tier or let fewer people through.
let state = 42;
const random = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 4294967296; };
const pick = (list) => list[Math.floor(random() * list.length)];
const paths = ['README.md', 'docs/model.md', 'site/app.js', 'site/style.css', 'data/pets.json', 'data/flags.json', 'lib/pets.mjs', 'test/pets.test.mjs', 'e2e/store.spec.mjs',
  '.github/workflows/ci.yml', 'gate.mjs', 'gates/budget.mjs', 'budget.json', 'package.json', 'REVIEW.md', 'build.mjs'];
const randomFiles = () => Array.from({ length: 1 + Math.floor(random() * 5) }, () => file(pick(paths), pick(['modified', 'added', 'removed']), Math.floor(random() * 120), Math.floor(random() * 60)));

test('adding a file to a change never lowers its tier', () => {
  for (let i = 0; i < 500; i++) {
    const files = randomFiles();
    assert.ok(floor([...files, file(pick(paths))], config).tier >= floor(files, config).tier);
  }
});

test('a label can raise a tier and can never lower it below the floor', () => {
  for (let i = 0; i < 500; i++) {
    const files = randomFiles();
    const base = decide({ files, commits: [], reviews: [], labels: [], author: 'a', head: 'h' }, config);
    for (const label of TIERS) {
      const labelled = decide({ files, commits: [], reviews: [], labels: [`risk:${label}`], author: 'a', head: 'h' }, config);
      assert.ok(labelled.required >= base.required);
      assert.equal(labelled.floor, base.floor);
    }
  }
});

test('raising the floor in risk.json never lets fewer people through, and stops zero-person merges', () => {
  for (let i = 0; i < 500; i++) {
    const files = randomFiles();
    const raised = floor(files, { ...config, raise: 1 });
    assert.ok(raised.tier >= floor(files, config).tier);
    assert.ok(raised.tier >= 1);
  }
});

test('an approval that does not count never turns a failing change into a passing one', () => {
  const input = { files: [file('site/app.js')], commits: [{ message: 'typed' }], labels: [], author: 'a', head: 'h' };
  const bad = [
    { user: 'r', bot: false, state: 'APPROVED', commit_id: 'older', submitted_at: '1' },
    { user: 'x[bot]', bot: true, state: 'APPROVED', commit_id: 'h', submitted_at: '1' },
    { user: 'a', bot: false, state: 'APPROVED', commit_id: 'h', submitted_at: '1' },
    { user: 'r', bot: false, state: 'DISMISSED', commit_id: 'h', submitted_at: '1' },
  ];
  for (const review of bad) assert.equal(decide({ ...input, reviews: [review] }, config).pass, false);
  assert.equal(decide({ ...input, reviews: bad }, config).pass, false);
});

test('--raise on the command line only ever raises, and refuses anything else', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('..', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, ['gates/risk.mjs', '--fixture', 'fixtures/risk/docs-by-a-person.json', ...args], { cwd: root, encoding: 'utf8' });
  assert.match(run().stdout, /^risk: low/);
  assert.equal(run().status, 0);
  assert.match(run('--raise', '1').stdout, /^risk: medium/);
  assert.equal(run('--raise', '1').status, 1);
  assert.match(run('--raise', '5').stdout, /^risk: high/);
  for (const bad of ['-1', '0.5', 'x']) assert.equal(run('--raise', bad).status, 2);
});
