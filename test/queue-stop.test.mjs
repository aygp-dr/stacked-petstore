// Who may say "roll it out again", and what a signal does to a run (queue/driver.mjs: isPerson, stops).
// The second is tried with real signals, in a process of its own: a handler that nothing reads is not
// harmless, it keeps the process from ending when it is told to.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isPerson, stops } from '../queue/driver.mjs';

const DRIVER = fileURLToPath(new URL('../queue/driver.mjs', import.meta.url));

test('a person is somebody the forge can name who is not the author and not a bot', () => {
  assert.equal(isPerson('a-person', 'author'), true);
  for (const who of [null, undefined, '', '  ', 'author', 'queue-helper[bot]', 'github-actions[bot]', 'Dependabot[BOT]', 7, {}]) assert.equal(isPerson(who, 'author'), false, String(who));
});

test('a handler is installed only for a run that rolls out, which is the only run that reads its flag', () => {
  const listeners = [];
  const target = { on: (signal, handler) => listeners.push([signal, handler]) };
  assert.deepEqual(stops({ rollsOut: () => false, cancel() {} }, target), []);
  assert.equal(listeners.length, 0);
  let told = '';
  assert.deepEqual(stops({ rollsOut: () => true, cancel: (why) => { told = why; } }, target), ['SIGTERM', 'SIGINT']);
  assert.deepEqual(listeners.map(([signal]) => signal), ['SIGTERM', 'SIGINT']);
  listeners[0][1]();
  assert.equal(told, 'SIGTERM');
});

// A process that calls stops() for a run of the given kind and then waits, as a drain waits on the forge.
const waits = (rolls) => new Promise((resolve) => {
  const script = `
    const { stops } = await import(${JSON.stringify(DRIVER)});
    stops({ rollsOut: () => ${rolls}, cancel: (why) => console.log('told ' + why) });
    console.log('ready');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  const ended = new Promise((done) => child.on('exit', (code, signal) => done({ code, signal })));
  child.stdout.on('data', (chunk) => { out += chunk; if (out.includes('ready')) resolve({ child, ended, said: () => out }); });
});
const within = (promise, ms) => Promise.race([promise, new Promise((done) => setTimeout(() => done(null), ms))]);

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`a run that does not roll out ends on ${signal}, as it always did`, async () => {
    const { child, ended } = await waits(false);
    child.kill(signal);
    const end = await within(ended, 5000);
    if (!end) child.kill('SIGKILL');
    assert.deepEqual(end, { code: null, signal });
  });

  test(`a run that rolls out is told of ${signal} and ends in its own time`, async () => {
    const { child, ended, said } = await waits(true);
    child.kill(signal);
    for (let tries = 0; tries < 50 && !said().includes('told'); tries++) await new Promise((done) => setTimeout(done, 100));
    assert.ok(said().includes(`told ${signal}`), said());
    assert.equal(await within(ended, 300), null, 'it is still running: the driver ends it at its next look');
    child.kill('SIGKILL');
    await ended;
  });
}
