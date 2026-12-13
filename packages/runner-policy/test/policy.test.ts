import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify, isClassAllowed, resolveVisibility, checkRuntime } from '../src/index.js';
import type { Visibility } from '../src/index.js';

test('self-hosted labels classify as self-hosted', () => {
  assert.deepEqual(classify('SELF-HOSTED'), { class: 'self-hosted', unknownLabels: [] });
  assert.deepEqual(classify(['self-hosted', 'pod-host', 'custom', '${{ matrix.label }}']), {
    class: 'self-hosted', unknownLabels: ['custom', '${{ matrix.label }}'],
  });
  assert.deepEqual(classify(['self-hosted', 'custom'], { knownLabels: ['SELF-HOSTED', 'CUSTOM'] }), { class: 'self-hosted', unknownLabels: [] });
});

test('a configured self-hosted group classifies as self-hosted', () => {
  assert.deepEqual(classify({ group: 'Fleet' }, { selfHostedGroups: ['fleet'] }), { class: 'self-hosted', unknownLabels: [] });
});

test('only recognized hosted labels classify as github-hosted', () => {
  assert.equal(classify(['ubuntu-latest', 'Windows-2022', 'macOS-14', 'EXTRA'], { hostedLabels: ['extra'] }).class, 'github-hosted');
  assert.equal(classify({ labels: 'ubuntu-latest' }).class, 'github-hosted');
});

test('custom labels, unknown groups, and malformed values are unknown', () => {
  for (const value of ['playwright', 'pod-host', '', [], null, 1, ['ubuntu-latest', 1], ['self-hosted', null], {}, { group: 'other', labels: 'ubuntu-latest' }, { group: 1 }, { labels: null }, { labels: 'self-hosted', extra: true }, 'ubuntu-${{ matrix.v }}']) {
    assert.equal(classify(value).class, 'unknown', JSON.stringify(value));
  }
  assert.equal(classify('ubuntu-${{ matrix.v }}', { hostedLabels: ['ubuntu-${{ matrix.v }}'] }).class, 'unknown');
});

test('class allowance fails closed', () => {
  for (const visibility of ['public', 'private', 'internal'] as const) {
    for (const runnerClass of ['self-hosted', 'github-hosted', 'unknown'] as const) {
      assert.equal(isClassAllowed(runnerClass, visibility), visibility === 'public' ? runnerClass === 'github-hosted' : runnerClass === 'self-hosted');
    }
  }
});

test('mode overrides event and skips the fetcher', async () => {
  const fetcher = () => { throw new Error('must not fetch'); };
  assert.deepEqual(await resolveVisibility({ repository: { visibility: 'private' } }, fetcher, { mode: 'public' }), { visibility: 'public', source: 'mode' });
  await assert.rejects(resolveVisibility({}, fetcher, { mode: 'internal' }), /mode/);
});

test('event visibility then private boolean take precedence over the API', async () => {
  const fetcher = () => { throw new Error('must not fetch'); };
  assert.deepEqual(await resolveVisibility({ repository: { visibility: 'internal', private: false } }, fetcher, { mode: 'auto' }), { visibility: 'internal', source: 'event' });
  assert.deepEqual(await resolveVisibility({ repository: { visibility: 'bad', private: false } }, fetcher, { mode: '' }), { visibility: 'public', source: 'event' });
  assert.deepEqual(await resolveVisibility({ repository: { private: true } }, fetcher), { visibility: 'private', source: 'event' });
});

test('API visibility and private boolean are fallback sources', async () => {
  assert.deepEqual(await resolveVisibility({}, async () => ({ visibility: 'private', private: false })), { visibility: 'private', source: 'api' });
  assert.deepEqual(await resolveVisibility({}, async () => ({ private: false })), { visibility: 'public', source: 'api' });
});

test('missing, invalid, and failed API results require mode and preserve errors', async () => {
  await assert.rejects(resolveVisibility(null), /set the `mode` input/);
  await assert.rejects(resolveVisibility({}, async () => 'junk'), /set the `mode` input/);
  const cause = new Error('fetch failed');
  await assert.rejects(resolveVisibility({}, async () => { throw cause; }), error => error instanceof Error && error.cause === cause && /mode/.test(error.message));
});

test('runtime checks every visibility and environment combination', () => {
  for (const visibility of ['public', 'private', 'internal'] as Visibility[]) {
    for (const environment of ['self-hosted', 'github-hosted', undefined, '', 'other']) {
      const result = checkRuntime(environment, visibility);
      assert.equal(result.allowed, visibility === 'public' ? environment === 'github-hosted' : environment === 'self-hosted');
      assert.ok(result.message.includes(visibility));
      assert.ok(result.message.includes(String(environment)));
    }
  }
});
