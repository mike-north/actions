import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lint, lintDirectory } from '../src/index.js';
import { expression, unresolved } from '../src/expressions.js';
import { matrices } from '../src/matrix.js';

const fixture = (name: string) => fileURLToPath(new URL(`../../test/fixtures/${name}/`, import.meta.url));
const locations = (items: { file: string; line: number; chain: string[] }[]) => items.map(({ file, line, chain }) => ({ file, line, chain }));
const main = '.github/workflows/main.yml';

test('local calls resolve each matrix input in both visibilities', async () => {
  for (const visibility of ['private', 'public'] as const) {
    const result = await lintDirectory(fixture('calls'), { visibility });
    assert.deepEqual(locations(result.violations), [{ file: '.github/workflows/reuse.yml', line: 9, chain: ['job "call"', './.github/workflows/reuse.yml', 'job "unit"'] }]);
    assert.equal(result.violations[0]!.class, visibility === 'private' ? 'github-hosted' : 'self-hosted');
  }
});

test('dispatch and push contexts, unresolved labels, and deduplication', async () => {
  const privateResult = await lintDirectory(fixture('events'), { visibility: 'private' });
  assert.deepEqual(locations(privateResult.violations), [{ file: main, line: 12, chain: ['job "test"'] }]);
  assert.deepEqual(locations(privateResult.warnings), [{ file: main, line: 14, chain: ['job "labels"'] }]);
  const publicResult = await lintDirectory(fixture('events'), { visibility: 'public' });
  assert.deepEqual(locations(publicResult.violations), [
    { file: main, line: 14, chain: ['job "labels"'] },
    { file: main, line: 12, chain: ['job "test"'] },
  ]);
});

test('invalid calls and jobs report their declaring locations', async () => {
  const result = await lintDirectory(fixture('errors'), { visibility: 'public' });
  assert.deepEqual(locations(result.violations), [
    { file: main, line: 4, chain: ['job "remote"'] },
    { file: main, line: 5, chain: ['job "neither"'] },
    { file: main, line: 8, chain: ['job "both"'] },
    { file: main, line: 11, chain: ['job "missing"'] },
  ]);
});

test('expression language short circuits and fails closed', () => {
  const scope = { inputs: { value: 'ok' }, matrix: { nested: { X: 'yes' } } };
  assert.equal(expression("'a' || vars.x", scope), 'a');
  assert.equal(expression("'a' || contains('x', 'y')", scope), 'a');
  assert.equal(expression("vars.x || 'a'", scope), unresolved);
  assert.equal(expression("INPUTS.value && matrix.nested['x']", scope), 'yes');
  assert.deepEqual(expression("fromJSON('[1,2]')", scope), [1, 2]);
  assert.equal(expression("inputs.value == 'ok'", scope), unresolved);
});

test('matrix include and exclude follow original combinations', () => {
  assert.deepEqual(matrices({ fruit: ['apple', 'pear'], animal: ['cat', 'dog'], exclude: [{ animal: 'dog' }], include: [
    { color: 'green' }, { color: 'pink', animal: 'cat' }, { fruit: 'banana' }, { fruit: 'banana', color: 'yellow' },
  ] }, {}), [
    { fruit: 'apple', animal: 'cat', color: 'pink' }, { fruit: 'pear', animal: 'cat', color: 'pink' },
    { fruit: 'banana' }, { fruit: 'banana', color: 'yellow' },
  ]);
  assert.deepEqual(matrices({ include: [{ a: 1 }, { a: 2 }] }, {}), [{ a: 1 }, { a: 2 }]);
  assert.deepEqual(matrices({ x: '${{ vars.x }}' }, {}), [unresolved]);
});

test('parse and structural errors fail closed', async () => {
  for (const text of ['on: push\non: pull_request\njobs: {}', '- item', 'jobs: {}', 'on: push\njobs: {}']) {
    const result = await lint({ visibility: 'private', entryFiles: [main], readFile: async () => text });
    assert.equal(result.violations.length, 1, text);
    assert.equal(result.violations[0]!.file, main);
  }
});


test('cycles, missing workflow_call, and unresolved calls fail closed', async () => {
  const files: Record<string, string> = {
    [main]: `on: push
jobs:
  cycle:
    uses: ./.github/workflows/cycle.yml
  invalid:
    uses: ./.github/workflows/invalid.yml
  unresolved:
    runs-on: "${"${{ vars.runner }}"}"
`,
    '.github/workflows/cycle.yml': `on: workflow_call
jobs:
  again:
    uses: ./.github/workflows/cycle.yml
`,
    '.github/workflows/invalid.yml': `on: push
jobs:
  test:
    runs-on: ubuntu-latest
`,
  };
  for (const visibility of ['private', 'public'] as const) {
    const result = await lint({ visibility, entryFiles: [main], readFile: async path => files[path] });
    assert.deepEqual(locations(result.violations), [
      { file: '.github/workflows/cycle.yml', line: 4, chain: ['job "cycle"', './.github/workflows/cycle.yml', 'job "again"'] },
      { file: main, line: 6, chain: ['job "invalid"'] },
      { file: main, line: 8, chain: ['job "unresolved"'] },
    ]);
    assert.match(result.violations[2]!.message, /unresolved/);
  }
});

const lintText = (text: string) => lint({ visibility: 'public', entryFiles: [main], readFile: async () => text });

test('array indices that require coercion or are out of range stay unresolved', async () => {
  for (const index of ['0.5', "'0'", '2', '-1']) {
    const result = await lintText(`on: push\njobs:\n  test:\n    runs-on: \${{ fromJSON('["self-hosted"]')[${index}] || 'ubuntu-latest' }}\n`);
    assert.equal(result.violations.length, 1, index);
    assert.equal(result.violations[0]!.class, 'unknown');
  }
});

test('matrix keys match without regard to case and collisions fail closed', async () => {
  const result = await lintText(`on: push
jobs:
  test:
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        OS: [ubuntu-latest]
        include: [{os: self-hosted}]
`);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0]!.runsOn, 'self-hosted');
  assert.deepEqual(matrices({ OS: [1], exclude: [{ os: 1 }], include: [{ Os: 2 }] }, {}), [{ os: 2 }]);
  for (const matrix of [{ OS: [1], os: [2] }, { include: [{ OS: 1, os: 2 }] }, { exclude: [{ OS: 1, os: 2 }] }]) assert.deepEqual(matrices(matrix, {}), [unresolved]);
});

test('prototype names behave as ordinary matrix and input keys', async () => {
  const result = await lintText(`on: push
jobs:
  test:
    runs-on: \${{ matrix.os && matrix.runner || 'ubuntu-latest' }}
    strategy:
      matrix:
        os: [ubuntu-latest]
        include: [{toString: marker, runner: self-hosted}]
`);
  assert.equal(result.violations[0]!.runsOn, 'self-hosted');
  assert.deepEqual(matrices({ os: ['ubuntu-latest'], exclude: [{ toString: 'marker' }] }, {}), [{ os: 'ubuntu-latest' }]);
  const inputs = await lintText(`on:
  workflow_dispatch:
    inputs:
      __unresolved_context__:
        default: ubuntu-latest
jobs:
  constructor:
    runs-on: \${{ inputs.__unresolved_context__ }}
`);
  assert.equal(inputs.violations.length, 0);
});

test('long expression scans are bounded by the evaluation budget', async () => {
  const result = await lintText(`on: push\njobs:\n  test:\n    runs-on: \${{ 'ubuntu-latest'${' '.repeat(1000001)} }}\n`);
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0]!.message, /complex|limit/);
});

test('uncalled reusable workflows validate every job structure', async () => {
  const result = await lintText(`on: workflow_call
jobs:
  neither:
    steps: [{run: echo ok}]
  both:
    runs-on: self-hosted
    uses: ./.github/workflows/other.yml
  invalid: false
`);
  assert.deepEqual(result.violations.map(v => v.chain), [['job "neither"'], ['job "both"'], ['job "invalid"']]);
});

test('matrix limit applies after excludes, with bounded expansion work', () => {
  const values = Array.from({ length: 257 }, (_, i) => i);
  const result = matrices({ n: values, exclude: [{ n: 256 }] }, {});
  assert.equal(result.length, 256);
  assert.deepEqual(result[255], { n: 255 });
  assert.deepEqual(matrices({ n: Array.from({ length: 10001 }, () => 0), exclude: [{ n: 0 }] }, {}), [unresolved]);
});

test('cached parse failures preserve each caller chain and the entry diagnostic', async () => {
  const bad = '.github/workflows/bad.yml';
  const files: Record<string, string> = {
    [main]: `on: push\njobs:\n  first:\n    uses: ./.github/workflows/bad.yml\n  second:\n    uses: ./.github/workflows/bad.yml\n`,
    [bad]: 'on: workflow_call\njobs:\n  unit: [\n',
  };
  const result = await lint({ visibility: 'public', entryFiles: [main, bad], readFile: async path => files[path] });
  assert.deepEqual(result.violations.map(v => [v.file, v.chain]), [
    [bad, ['job "first"', './.github/workflows/bad.yml']],
    [bad, ['job "second"', './.github/workflows/bad.yml']],
    [bad, []],
  ]);
  assert.ok(result.violations.every(v => v.message.includes('Invalid workflow YAML')));
});

test('mixed triggers exercise dispatch true and push input contexts', async () => {
  const result = await lintText(`on:
  push:
  workflow_dispatch:
    inputs:
      flag: {type: boolean}
      runner: {type: choice, options: [ubuntu-latest]}
jobs:
  dispatch:
    runs-on: \${{ inputs.flag && 'self-hosted' || 'ubuntu-latest' }}
  push:
    runs-on: \${{ inputs.runner || 'self-hosted' }}
`);
  assert.deepEqual(result.violations.map(v => [v.chain, v.runsOn]), [
    [['job "dispatch"'], 'self-hosted'],
    [['job "push"'], 'self-hosted'],
  ]);
});

test('matrix include restores a row removed by exclude', async () => {
  const result = await lintText(`on: push
jobs:
  test:
    runs-on: \${{ matrix.runner }}
    strategy:
      matrix:
        runner: [ubuntu-latest, self-hosted]
        exclude: [{runner: self-hosted}]
        include: [{runner: self-hosted}]
`);
  assert.equal(result.violations.length, 1);
  assert.deepEqual([result.violations[0]!.chain, result.violations[0]!.runsOn], [['job "test"'], 'self-hosted']);
});
