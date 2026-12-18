import test from 'node:test';
import assert from 'node:assert/strict';
import { ALLOW_MARKER, PATTERNS, scanText } from '../lib/secrets.mjs';

// Samples are assembled at run time: no file in the repository may match a pattern.
const samples = {
  'aws-access-key-id': 'AKIA' + 'IOSFODNN7' + 'EXAMPLE',
  'github-token': 'gh' + 'p_' + 'a'.repeat(36),
  'github-fine-grained-token': 'github' + '_pat_' + 'b'.repeat(30),
  'slack-token': 'xox' + 'b-' + '1234567890-abcdef',
  'private-key': '-----BEGIN ' + 'RSA PRIVATE KEY-----',
  'assigned-secret': 'pass' + 'word = "' + 'correct-horse-battery' + '"',
};

test('every pattern has a sample, and every sample is found by its own pattern', () => {
  assert.deepEqual(Object.keys(samples).sort(), PATTERNS.map((p) => p.name).sort());
  for (const [name, sample] of Object.entries(samples)) {
    assert.deepEqual(scanText(`x ${sample} y`, 'f'), [`f:1: ${name}`]);
  }
});

test('ordinary text and configuration are not flagged', () => {
  const clean = ['const token = process.env.GITHUB_TOKEN;', 'GH_TOKEN: ${{ github.token }}', 'password: ""', 'sha256:5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03', 'AKIAshort', 'the secret of good tests'];
  assert.deepEqual(scanText(clean.join('\n'), 'f'), []);
});

test('the line number is reported, and an allow marker skips only its own line', () => {
  const key = samples['aws-access-key-id'];
  assert.deepEqual(scanText(`a\nb\n${key}\n${key} // ${ALLOW_MARKER} documented example\n`, 'f'), ['f:3: aws-access-key-id']);
});
