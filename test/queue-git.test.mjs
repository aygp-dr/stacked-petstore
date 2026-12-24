// What the driver may ask again, and what it must take as an answer. The messages are the ones seen.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Git, unreachable, interrupted } from '../queue/git.mjs';

test('a remote that could not be reached is not an answer', () => {
  for (const said of [
    "fatal: unable to access 'https://github.com/o/r/': Failed to connect to github.com port 443 after 14 ms: Couldn't connect to server",
    "fatal: unable to access 'https://github.com/o/r/': Recv failure: Connection reset by peer",
    "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 503",
  ]) assert.ok(unreachable(said), said);
  assert.ok(interrupted('error: RPC failed; curl 92 HTTP/2 stream 5 was not closed cleanly: CANCEL (err 8)'));
});

test('a refusal is an answer', () => {
  for (const said of [
    'remote: error: GH013: Repository rule violations found for refs/heads/main.',
    ' ! [rejected]        main -> main (stale info)',
    "fatal: couldn't find remote ref refs/tags/production",
    "remote: Permission to o/r.git denied to someone.\nfatal: unable to access 'https://github.com/o/r/': The requested URL returned error: 403",
  ]) assert.ok(!unreachable(said) && !interrupted(said), said);
});

test('a fetch from a remote that is not there is tried four times, then fails; a missing ref is asked once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-git-'));
  const tries = path.join(dir, 'tries');
  // A stand-in for git that counts calls and speaks as the network did.
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho x >> "${tries}"\ncase "$*" in *missing*) echo "fatal: couldn't find remote ref missing" >&2; exit 128;; esac\necho "fatal: unable to access 'https://example.invalid/': Failed to connect to example.invalid port 443 after 1 ms: Couldn't connect to server" >&2\nexit 128\n`, { mode: 0o755 });
  const git = new Git(dir, { ...process.env, PATH: `${bin}:${process.env.PATH}`, QUEUE_NETWORK_PAUSE_MS: '1' });
  const calls = () => fs.readFileSync(tries, 'utf8').split('\n').filter(Boolean).length;
  assert.throws(() => git.run(['fetch', 'origin', 'refs/heads/main']), /Failed to connect/);
  assert.equal(calls(), 4);
  fs.rmSync(tries);
  assert.throws(() => git.run(['fetch', 'origin', 'missing']), /couldn't find remote ref/);
  assert.equal(calls(), 1);
  fs.rmSync(tries);
  assert.throws(() => git.run(['rev-parse', 'HEAD']));   // not a network command: never repeated
  assert.equal(calls(), 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a push to a remote that is not there is tried four times; a refusal and a push cut off part way are tried once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-git-'));
  const tries = path.join(dir, 'tries');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  // The stand-in speaks as the remote named in the ref being pushed: unreachable, refused, or cut off.
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho x >> "${tries}"\ncase "$*" in\n  *refused*) echo " ! [rejected] main -> main (stale info)" >&2; exit 1;;\n  *cutoff*) echo "fatal: the remote end hung up unexpectedly" >&2; exit 128;;\nesac\necho "fatal: unable to access 'https://github.com/o/r/': Failed to connect to github.com port 443 after 14 ms: Couldn't connect to server" >&2\nexit 128\n`, { mode: 0o755 });
  const git = new Git(dir, { ...process.env, PATH: `${bin}:${process.env.PATH}`, QUEUE_NETWORK_PAUSE_MS: '1' });
  const calls = () => fs.readFileSync(tries, 'utf8').split('\n').filter(Boolean).length;
  const main = git.lane.refs.branch;
  assert.equal(git.push([{ ref: main, to: 'a'.repeat(40) }]).ok, false);
  assert.equal(calls(), 4, 'unreachable: four tries');
  fs.rmSync(tries);
  assert.equal(git.push([{ ref: `${git.lane.refs.groupPrefix}refused`, to: 'a'.repeat(40) }]).ok, false);
  assert.equal(calls(), 1, 'a refusal is an answer');
  fs.rmSync(tries);
  const cut = git.push([{ ref: `${git.lane.refs.groupPrefix}cutoff`, to: 'a'.repeat(40) }]);
  assert.equal(cut.ok, false);
  assert.match(cut.text, /hung up/);
  assert.equal(calls(), 1, 'cut off part way: the remote may have acted, so it is not sent again');
  fs.rmSync(dir, { recursive: true, force: true });
});
