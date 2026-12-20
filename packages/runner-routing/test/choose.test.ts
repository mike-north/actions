import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseRunners, normalizeRunner } from '../src/choose.js';

test('overflow-active picks hosted or overflow labels', () => {
  const hosted = chooseRunners({
    overflowActive: 'false',
    fallback: '["self-hosted","pod-host"]',
  });
  assert.deepEqual(
    [hosted.light, hosted.heavy],
    ['"ubuntu-slim"', '"ubuntu-latest"'],
  );
  const overflow = chooseRunners({
    overflowActive: ' TRUE ',
    fallback: '["self-hosted"]',
  });
  assert.deepEqual(
    [overflow.light, overflow.heavy],
    ['"ubicloud-standard-2"', '"ubicloud-standard-8"'],
  );
  assert.deepEqual(overflow.source, { light: 'overflow', heavy: 'overflow' });
});

test('labels for another provider only change inputs', () => {
  const r = chooseRunners({
    overflowActive: 'true',
    overflowLight: 'blacksmith-2vcpu-ubuntu-2404',
    overflowHeavy: '["blacksmith-8vcpu-ubuntu-2404"]',
  });
  assert.deepEqual(
    [r.light, r.heavy],
    ['"blacksmith-2vcpu-ubuntu-2404"', '["blacksmith-8vcpu-ubuntu-2404"]'],
  );
});

test('fallback applies only when nothing is configured', () => {
  const r = chooseRunners({ fallback: '["self-hosted","pod-host"]' });
  assert.deepEqual(
    [r.light, r.heavy],
    ['["self-hosted","pod-host"]', '["self-hosted","pod-host"]'],
  );
  assert.deepEqual(r.source, { light: 'fallback', heavy: 'fallback' });
  assert.equal(chooseRunners({}).heavy, '"ubuntu-latest"');
});

test('overrides win per size, even over overflow', () => {
  const r = chooseRunners({
    heavyOverride: '["self-hosted","big"]',
    overflowActive: 'true',
    lightOverride: '  ',
  });
  assert.equal(r.heavy, '["self-hosted","big"]');
  assert.equal(r.light, '"ubicloud-standard-2"');
  assert.equal(r.source.heavy, 'override');
});

test('invalid input fails', () => {
  assert.throws(
    () => chooseRunners({ overflowActive: 'yes' }),
    /overflow-active/,
  );
  assert.throws(
    () => chooseRunners({ lightOverride: '[1]' }),
    /light-override/,
  );
  assert.throws(() => chooseRunners({ lightOverride: '[]' }), /nonempty/);
  assert.throws(() => normalizeRunner('x', '["a"'), /not valid JSON/);
});
