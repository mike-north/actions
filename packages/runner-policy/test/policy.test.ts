import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classify,
  isClassAllowed,
  resolveVisibility,
  checkRuntime,
} from '../src/index.js';
import type { Visibility } from '../src/index.js';

test('self-hosted labels classify as self-hosted', () => {
  assert.deepEqual(classify('SELF-HOSTED'), {
    class: 'self-hosted',
    unknownLabels: [],
  });
  assert.deepEqual(
    classify(['self-hosted', 'pod-host', 'custom', '${{ matrix.label }}']),
    {
      class: 'self-hosted',
      unknownLabels: ['custom', '${{ matrix.label }}'],
    },
  );
  assert.deepEqual(
    classify(['self-hosted', 'custom'], {
      knownLabels: ['SELF-HOSTED', 'CUSTOM'],
    }),
    { class: 'self-hosted', unknownLabels: [] },
  );
});

test('a configured self-hosted group classifies as self-hosted', () => {
  assert.deepEqual(
    classify({ group: 'Fleet' }, { selfHostedGroups: ['fleet'] }),
    { class: 'self-hosted', unknownLabels: [] },
  );
  assert.deepEqual(
    classify(
      { group: '${{ matrix.group }}', labels: ['self-hosted', 'custom'] },
      { selfHostedGroups: ['${{ matrix.group }}'] },
    ),
    { class: 'self-hosted', unknownLabels: ['custom'] },
  );
  assert.equal(
    classify(
      { group: '${{ matrix.group }}', labels: 'ubuntu-latest' },
      { selfHostedGroups: ['${{ matrix.group }}'] },
    ).class,
    'unknown',
  );
});

test('only recognized hosted labels classify as github-hosted', () => {
  assert.equal(
    classify(['ubuntu-latest', 'Windows-2022', 'macOS-14', 'EXTRA'], {
      hostedLabels: ['extra'],
    }).class,
    'github-hosted',
  );
  assert.equal(classify({ labels: 'ubuntu-latest' }).class, 'github-hosted');
});

test('custom labels, unknown groups, and malformed values are unknown', () => {
  for (const value of [
    'playwright',
    'pod-host',
    '',
    [],
    null,
    1,
    ['ubuntu-latest', 'custom-label'],
    ['ubuntu-latest', 1],
    ['self-hosted', null],
    {},
    { group: 'other', labels: 'ubuntu-latest' },
    { group: 1 },
    { labels: null },
    { labels: 'self-hosted', extra: true },
    'ubuntu-${{ matrix.v }}',
  ]) {
    assert.equal(classify(value).class, 'unknown', JSON.stringify(value));
  }
  assert.equal(
    classify('ubuntu-${{ matrix.v }}', {
      hostedLabels: ['ubuntu-${{ matrix.v }}'],
    }).class,
    'unknown',
  );
});

test('class allowance fails closed', () => {
  for (const visibility of ['public', 'private', 'internal'] as const) {
    for (const runnerClass of [
      'self-hosted',
      'github-hosted',
      'unknown',
    ] as const) {
      assert.equal(
        isClassAllowed(runnerClass, visibility),
        visibility === 'public'
          ? runnerClass === 'github-hosted'
          : runnerClass === 'self-hosted',
      );
    }
  }
});

test('mode must agree with real visibility and falls back only when unverifiable', async () => {
  for (const visibility of ['public', 'private', 'internal'] as const) {
    for (const mode of ['public', 'private'] as const) {
      const result = resolveVisibility(
        { repository: { visibility } },
        undefined,
        { mode },
      );
      if ((visibility === 'public') === (mode === 'public')) {
        assert.deepEqual(await result, { visibility, source: 'event' });
      } else await assert.rejects(result, /contradicts/);
    }
  }
  assert.deepEqual(
    await resolveVisibility(
      {},
      async () => {
        throw new Error('offline');
      },
      { mode: 'private' },
    ),
    { visibility: 'private', source: 'mode' },
  );
  await assert.rejects(
    resolveVisibility({}, undefined, { mode: 'internal' }),
    /mode/,
  );
});

test('event visibility then private boolean take precedence over the API', async () => {
  let calls = 0;
  const fetcher = async () => {
    calls++;
    throw new Error('must not fetch');
  };
  assert.deepEqual(
    await resolveVisibility(
      { repository: { visibility: 'internal', private: true } },
      fetcher,
      { mode: 'auto' },
    ),
    { visibility: 'internal', source: 'event' },
  );
  assert.deepEqual(
    await resolveVisibility(
      { repository: { visibility: null, private: false } },
      fetcher,
      { mode: '' },
    ),
    { visibility: 'public', source: 'event' },
  );
  assert.deepEqual(
    await resolveVisibility({ repository: { private: true } }, fetcher),
    { visibility: 'private', source: 'event' },
  );
  assert.equal(calls, 0);
});

test('API visibility and private boolean are fallback sources', async () => {
  assert.deepEqual(
    await resolveVisibility({}, async () => ({
      visibility: 'private',
      private: true,
    })),
    { visibility: 'private', source: 'api' },
  );
  assert.deepEqual(
    await resolveVisibility({}, async () => ({ private: false })),
    { visibility: 'public', source: 'api' },
  );
});

test('invalid or contradictory visibility falls back to the API or fails closed', async () => {
  for (const repository of [
    { visibility: 'bad', private: false },
    { visibility: 123, private: true },
    { visibility: 'public', private: true },
    { visibility: 'private', private: false },
    { visibility: 'internal', private: false },
  ]) {
    assert.deepEqual(
      await resolveVisibility({ repository }, async () => ({
        visibility: 'public',
      })),
      { visibility: 'public', source: 'api' },
    );
    await assert.rejects(
      resolveVisibility({}, async () => repository),
      /set the `mode` input/,
    );
  }
});

test('missing, invalid, and failed API results require mode and preserve errors', async () => {
  await assert.rejects(resolveVisibility(null), /set the `mode` input/);
  await assert.rejects(
    resolveVisibility({}, async () => 'junk'),
    /set the `mode` input/,
  );
  const cause = new Error('fetch failed');
  await assert.rejects(
    resolveVisibility({}, async () => {
      throw cause;
    }),
    (error) =>
      error instanceof Error &&
      error.cause === cause &&
      /mode/.test(error.message),
  );
});

test('runtime checks every visibility and environment combination', () => {
  for (const visibility of ['public', 'private', 'internal'] as Visibility[]) {
    for (const environment of [
      'self-hosted',
      'github-hosted',
      undefined,
      '',
      'other',
    ]) {
      const result = checkRuntime(environment, visibility);
      assert.equal(
        result.allowed,
        visibility === 'public'
          ? environment === 'github-hosted'
          : environment === 'self-hosted',
      );
      assert.ok(result.message.includes(visibility));
      assert.ok(result.message.includes(String(environment)));
    }
  }
});

test('overflow labels are allowed in private repos only when opted in, and never in public repos', () => {
  const overflowLabels = ['ubuntu-*', 'ubicloud-*', 'Blacksmith-*'];
  const optedIn = classify(['ubicloud-standard-8'], { overflowLabels });
  assert.deepEqual(optedIn, { class: 'unknown', optIn: true });
  assert.equal(
    isClassAllowed(
      optedIn.class,
      'private',
      'optIn' in optedIn && optedIn.optIn,
    ),
    true,
  );
  assert.equal(isClassAllowed(optedIn.class, 'internal', true), true);
  assert.equal(isClassAllowed(optedIn.class, 'public', true), false);
  const hosted = classify('ubuntu-slim', { overflowLabels });
  assert.deepEqual(hosted, { class: 'github-hosted', optIn: true });
  assert.equal(isClassAllowed(hosted.class, 'public', true), true);
  // Not opted in, partly opted in, groups, or expressions stay disallowed in private repos.
  for (const value of [
    'ubicloud-standard-8',
    ['ubicloud-standard-2', 'custom'],
    { group: 'g', labels: 'ubicloud-x' },
    'ubicloud-${{ x }}',
  ]) {
    const result = classify(
      value,
      value === 'ubicloud-standard-8' ? {} : { overflowLabels },
    );
    assert.equal(
      isClassAllowed(
        result.class,
        'private',
        'optIn' in result && !!result.optIn,
      ),
      false,
      JSON.stringify(value),
    );
  }
  assert.equal(isClassAllowed('github-hosted', 'private'), false);
});
