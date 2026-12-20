import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lint, lintDirectory } from '../src/index.js';
import { expression, resolve, unresolved } from '../src/expressions.js';
import { matrices } from '../src/matrix.js';

const fixture = (name: string) =>
  fileURLToPath(new URL(`../../test/fixtures/${name}/`, import.meta.url));
const locations = (items: { file: string; line: number; chain: string[] }[]) =>
  items.map(({ file, line, chain }) => ({ file, line, chain }));
const main = '.github/workflows/main.yml';

test('local calls resolve each matrix input in both visibilities', async () => {
  for (const visibility of ['private', 'public'] as const) {
    const result = await lintDirectory(fixture('calls'), { visibility });
    assert.deepEqual(locations(result.violations), [
      {
        file: '.github/workflows/reuse.yml',
        line: 9,
        chain: ['job "call"', './.github/workflows/reuse.yml', 'job "unit"'],
      },
    ]);
    assert.equal(
      result.violations[0]!.class,
      visibility === 'private' ? 'github-hosted' : 'self-hosted',
    );
  }
});

test('dispatch and push contexts, unresolved labels, and deduplication', async () => {
  const privateResult = await lintDirectory(fixture('events'), {
    visibility: 'private',
  });
  assert.deepEqual(locations(privateResult.violations), [
    { file: main, line: 12, chain: ['job "test"'] },
  ]);
  assert.deepEqual(locations(privateResult.warnings), [
    { file: main, line: 14, chain: ['job "labels"'] },
  ]);
  const publicResult = await lintDirectory(fixture('events'), {
    visibility: 'public',
  });
  assert.deepEqual(locations(publicResult.violations), [
    { file: main, line: 12, chain: ['job "test"'] },
    { file: main, line: 14, chain: ['job "labels"'] },
  ]);
});

test('invalid calls and jobs report their declaring locations', async () => {
  const result = await lintDirectory(fixture('errors'), {
    visibility: 'public',
  });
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
  assert.equal(expression("inputs.value == 'ok'", scope), true);
  assert.equal(expression("format('{0}', 'ubuntu-latest')", scope), unresolved);
  for (const op of ['!=', '<', '>', '<=', '>=']) {
    assert.equal(expression(`'ok' || (1 ${op} 2 && 'bad')`, scope), 'ok', op);
  }
  assert.equal(expression("'ok' || !true", scope), 'ok');
  assert.equal(expression('!true', scope), false);
});

test('operators resolve certain values and preserve uncertainty', () => {
  const base = { inputs: {}, matrix: {} };
  const scope = {
    inputs: {
      prefix: resolve('corp-${{ vars.x }}', base),
      empty: resolve('${{ vars.x }}suffix', base),
      inf: resolve('Inf${{ vars.x }}', base),
      nan: NaN,
      array: [],
      object: {},
    },
    matrix: {},
  };
  const cases: [string, unknown][] = [
    ['!false', true],
    ['!0', true],
    ['!-0', true],
    ["!''", true],
    ['!null', true],
    ['!inputs.nan', true],
    ['!inputs.array', false],
    ['!inputs.object', false],
    ['!inputs.prefix', false],
    ['!inputs.empty', unresolved],
    ['!vars.x', unresolved],
    ['!!true', true],
    ["'ABC' == 'abc'", true],
    ["'K' == 'k'", false],
    ['null == false', true],
    ['true == 1', true],
    ["'' == 0", true],
    ["'-12.5' == -12.5", true],
    ["'abc' == 1", false],
    ["'Infinity' == 1", false],
    ["'NaN' == 1", false],
    ["' 1' == 1", true],
    ["'1e2' == 100", true],
    ['inputs.prefix == 0', false],
    ['inputs.inf == 0', unresolved],
    ['inputs.empty == 0', unresolved],
    ['inputs.array == inputs.array', true],
    ['1 != 2', true],
    ['1 != 1', false],
    ['vars.x != 1', unresolved],
    ["'abc' != 1", true],
    ['1 < 2', true],
    ['2 > 1', true],
    ['2 <= 2', true],
    ['2 >= 3', false],
    ["'2' > 1", true],
    ['false <= null', true],
    ["'abc' >= 0", false],
    ["'1' < '2'", true],
    ['inputs.array < 1', false],
    ["'Infinity' < 1", false],
    ["!false && 'self-hosted' || 'ubuntu-latest'", 'self-hosted'],
    ["false && 'x' || 'y'", 'y'],
    ["true || 'x'", true],
    ['!1 < 1 == true && true || false', true],
    ['vars.x && false', unresolved],
    ['vars.x || true', unresolved],
  ];
  for (const [source, expected] of cases)
    assert.equal(expression(source, scope), expected, source);
});

test('partial strings retain known truthiness and equality constraints', () => {
  const base = { inputs: {}, matrix: {} };
  const prefix = resolve('Corp-${{ vars.X }}', base);
  const empty = resolve('${{ vars.X }}suffix', base);
  const other = resolve('other-${{ vars.X }}', base);
  const compatible = resolve('corp-long-${{ vars.X }}', base);
  const scope = { inputs: { prefix, empty, other, compatible }, matrix: {} };
  assert.equal(expression("inputs.prefix || 'fallback'", scope), prefix);
  assert.equal(expression("inputs.prefix && 'selected'", scope), 'selected');
  for (const op of ['||', '&&'])
    assert.equal(
      expression(`inputs.empty ${op} 'selected'`, scope),
      unresolved,
    );
  for (const expr of [
    "inputs.prefix == 'ubuntu-latest'",
    "'cor' == inputs.prefix",
    'inputs.prefix == inputs.other',
  ])
    assert.equal(expression(expr, scope), false, expr);
  for (const expr of [
    "inputs.prefix == 'CORP-runner'",
    "'corp-runner' == inputs.prefix",
    'inputs.prefix == inputs.compatible',
    "inputs.empty == 'anything'",
    'fromJSON(inputs.prefix)',
    'fromJSON(inputs.empty)',
  ])
    assert.equal(expression(expr, scope), unresolved, expr);
});

test('matrix include and exclude follow original combinations', () => {
  assert.deepEqual(
    matrices(
      {
        fruit: ['apple', 'pear'],
        animal: ['cat', 'dog'],
        include: [
          { color: 'green' },
          { color: 'pink', animal: 'cat' },
          { fruit: 'apple', shape: 'circle' },
          { fruit: 'banana' },
          { fruit: 'banana', animal: 'cat' },
        ],
      },
      {},
    ),
    [
      { fruit: 'apple', animal: 'cat', color: 'pink', shape: 'circle' },
      { fruit: 'apple', animal: 'dog', color: 'green', shape: 'circle' },
      { fruit: 'pear', animal: 'cat', color: 'pink' },
      { fruit: 'pear', animal: 'dog', color: 'green' },
      { fruit: 'banana' },
      { fruit: 'banana', animal: 'cat' },
    ],
  );
  assert.deepEqual(
    matrices(
      {
        fruit: ['apple', 'pear'],
        animal: ['cat', 'dog'],
        exclude: [{ animal: 'dog' }],
        include: [
          { color: 'green' },
          { color: 'pink', animal: 'cat' },
          { fruit: 'banana' },
          { fruit: 'banana', color: 'yellow' },
        ],
      },
      {},
    ),
    [
      { fruit: 'apple', animal: 'cat', color: 'pink' },
      { fruit: 'pear', animal: 'cat', color: 'pink' },
      { fruit: 'banana' },
      { fruit: 'banana', color: 'yellow' },
    ],
  );
  assert.deepEqual(matrices({ include: [{ a: 1 }, { a: 2 }] }, {}), [
    { a: 1 },
    { a: 2 },
  ]);
  assert.deepEqual(matrices({ x: '\${{ vars.x }}' }, {}), [{ x: unresolved }]);
});

test('the first matrix include can select a forbidden runner', async () => {
  const result = await lintText(`on: push
jobs:
  ci:
    runs-on: \${{ matrix.color }}
    strategy:
      matrix:
        animal: [cat, dog]
        include:
          - {color: self-hosted}
          - {animal: cat, color: ubuntu-latest}
`);
  assert.deepEqual(locations(result.violations), [
    { file: main, line: 4, chain: ['job "ci"'] },
  ]);
  assert.equal(result.violations[0]?.class, 'self-hosted');
});

test('non-ASCII JSON and matrix definitions fail closed while known keys use ordinal matching', async () => {
  const result = await lintText(`on: push
jobs:
  ci:
    runs-on: \${{ fromJSON('{"K":"ubuntu-latest"}').k || 'self-hosted' }}
`);
  assert.deepEqual(locations(result.violations), [
    { file: main, line: 4, chain: ['job "ci"'] },
  ]);
  assert.equal(result.violations[0]?.class, 'unknown');
  assert.equal(
    expression("inputs['K']", { inputs: { k: 1 }, matrix: {} }),
    null,
  );
  assert.deepEqual(
    matrices({ config: [{ K: 1 }], exclude: [{ config: { k: 1 } }] }, {}),
    [unresolved],
  );
});

test(
  'wide mappings hit the YAML structure limit promptly',
  { timeout: 10000 },
  async () => {
    const entries = Array.from(
      { length: 100000 },
      (_, i) => `      K${i}: x\n`,
    ).join('');
    const result = await lintText(
      `on: push\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    env:\n${entries}    steps: [{run: echo ok}]\n`,
    );
    assert.match(result.violations[0]!.message, /structure limit/);
    const duplicate = await lintText(
      'on: push\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    runs-on: self-hosted\n',
    );
    assert.match(duplicate.violations[0]!.message, /Duplicate/);
    const aliasedCollision = await lintText(
      'on: push\nshared: &job {runs-on: ubuntu-latest, RUNS-ON: self-hosted}\njobs:\n  test: *job\n',
    );
    assert.equal(aliasedCollision.violations[0]?.line, 2);
    assert.match(aliasedCollision.violations[0]!.message, /collision/);
  },
);

test('short-circuited operands do not consume evaluation budget', async () => {
  let charged = 0;
  const scope = { inputs: { data: `"${'a'.repeat(60000)}"` }, matrix: {} };
  assert.equal(
    expression("'ubuntu-latest' || fromJSON(inputs.data)", scope, (n) => {
      charged += n;
    }),
    'ubuntu-latest',
  );
  assert.equal(charged, 0);
  assert.equal(
    expression('false && fromJSON(inputs.data)', scope, (n) => {
      charged += n;
    }),
    false,
  );
  assert.equal(charged, 0);
  assert.equal(expression("'ok' || fromJSON(", scope), unresolved);
  const jobs = Array.from(
    { length: 20 },
    (_, i) =>
      `  j${i}:\n    runs-on: \${{ 'ubuntu-latest' || fromJSON(inputs.data) }}`,
  ).join('\n');
  const result = await lintText(
    `on:\n  workflow_dispatch:\n    inputs:\n      data: {type: string, default: '"${'a'.repeat(60000)}"'}\njobs:\n${jobs}\n`,
  );
  assert.equal(result.violations.length, 0);
  assert.equal(result.jobs.length, 20);
});

test('dispatch overflow reports a limit and retains the push context', async () => {
  const inputs = Array.from(
    { length: 9 },
    (_, i) => `      flag${i}: {type: boolean}`,
  ).join('\n');
  const references = Array.from(
    { length: 9 },
    (_, i) => `inputs.flag${i}`,
  ).join(' || ');
  const result = await lintText(
    `on:\n  push:\n  workflow_dispatch:\n    inputs:\n${inputs}\njobs:\n  ci:\n    runs-on: \${{ ${references} || 'self-hosted' }}\n`,
  );
  assert.ok(
    result.violations.some((v) => /dispatch expansion limit/.test(v.message)),
  );
  assert.deepEqual(
    locations(
      result.violations.filter((v) =>
        /dispatch expansion limit/.test(v.message),
      ),
    ),
    [{ file: main, line: 15, chain: ['job "ci"'] }],
  );
  assert.ok(
    result.violations.some(
      (v) => v.runsOn === 'self-hosted' && v.chain[0] === 'job "ci"',
    ),
  );
});

test('dispatch choices are expanded independently for each entry job', async () => {
  const names = ['build', 'test', 'package'];
  const choices =
    'ubuntu-latest, ubuntu-24.04, ubuntu-22.04, windows-latest, windows-2022, macos-latest, macos-15';
  const inputs = names
    .map(
      (name) => `      ${name}_runner: {type: choice, options: [${choices}]}`,
    )
    .join('\n');
  const jobs = names
    .map((name) => `  ${name}:\n    runs-on: \${{ inputs.${name}_runner }}`)
    .join('\n');
  const result = await lintText(
    `on:\n  workflow_dispatch:\n    inputs:\n${inputs}\njobs:\n${jobs}\n`,
  );
  assert.equal(result.violations.length, 0);
  for (const name of names)
    assert.equal(
      result.jobs.filter((job) => job.chain[0] === `job "${name}"`).length,
      7,
    );
});

test('dispatch retains input correlations within a job matrix and reusable call', async () => {
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async (file) =>
      ({
        [main]: `on:
  workflow_dispatch:
    inputs:
      runner: {type: choice, options: [ubuntu-latest, windows-latest]}
      enabled: {type: boolean}
jobs:
  call:
    strategy:
      matrix:
        runner: ["\${{ inputs.runner }}"]
    uses: ./.github/workflows/reuse.yml
    with:
      runner: \${{ inputs.enabled && matrix.runner || 'self-hosted' }}
`,
        '.github/workflows/reuse.yml': `on:
  workflow_call:
    inputs:
      runner: {type: string}
jobs:
  test:
    runs-on: \${{ inputs.runner }}
`,
      })[file],
  });
  assert.deepEqual(
    new Set(result.jobs.map((job) => job.runsOn)),
    new Set(['ubuntu-latest', 'windows-latest', 'self-hosted']),
  );
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0]?.runsOn, 'self-hosted');
});

test('dispatch expands only referenced inputs and deduplicates choices', async () => {
  const inputs = Array.from(
    { length: 9 },
    (_, i) => `      flag${i}: {type: boolean}`,
  ).join('\n');
  const unused = await lintText(
    `on:\n  workflow_dispatch:\n    inputs:\n${inputs}\njobs:\n  ci:\n    runs-on: ubuntu-latest\n`,
  );
  assert.equal(unused.violations.length, 0);
  const choices = Array.from({ length: 300 }, () => 'ubuntu-latest').join(', ');
  const deduped = await lintText(
    `on:\n  workflow_dispatch:\n    inputs:\n      runner: {type: choice, options: [${choices}]}\njobs:\n  ci:\n    runs-on: \${{ inputs.RUNNER }}\n`,
  );
  assert.equal(deduped.violations.length, 0);
  const missed = await lintText(
    `on:\n  workflow_dispatch:\n    inputs:\n      runner: {type: boolean}\njobs:\n  ci:\n    runs-on: \${{ inputs[fromJSON('"\\u0072unner"')] && 'self-hosted' || 'ubuntu-latest' }}\n`,
  );
  assert.equal(missed.violations[0]?.class, 'self-hosted');
});

test('known missing and scalar properties permit fallback while unresolved properties do not', async () => {
  const scope = {
    inputs: {
      missing: null,
      string: 'a',
      number: 1,
      boolean: false,
      unknown: unresolved,
    },
    matrix: {},
  };
  for (const base of ['missing', 'string', 'number', 'boolean'])
    assert.equal(
      expression(`inputs.${base}.runner || 'ubuntu-latest'`, scope),
      'ubuntu-latest',
    );
  assert.equal(
    expression("inputs.unknown.runner || 'ubuntu-latest'", scope),
    unresolved,
  );
  assert.equal(
    expression("inputs.missing[vars.key] || 'ubuntu-latest'", scope),
    unresolved,
  );
  const result = await lintText(
    `on: push\njobs:\n  test:\n    strategy:\n      matrix:\n        include:\n          - suite: unit\n          - suite: integration\n            config: {runner: ubuntu-24.04}\n    runs-on: \${{ matrix.config.runner || 'ubuntu-latest' }}\n`,
  );
  assert.equal(result.violations.length, 0);
  assert.deepEqual(
    result.jobs.map((job) => job.runsOn),
    ['ubuntu-latest', 'ubuntu-24.04'],
  );
});

test('unresolved matrix runner leaves retain self-hosted precedence', async () => {
  for (const runner of [
    '{group: "\${{ vars.group }}", labels: [self-hosted]}',
    '[self-hosted, "\${{ vars.label }}"]',
  ]) {
    const workflow = `on: push\njobs:\n  build:\n    strategy:\n      matrix:\n        runner: [${runner}]\n    runs-on: \${{ matrix.runner }}\n`;
    const result = await lint({
      visibility: 'private',
      entryFiles: [main],
      readFile: async () => workflow,
    });
    assert.equal(result.violations.length, 0);
    assert.equal(result.jobs[0]?.class, 'self-hosted');
    assert.match(JSON.stringify(result.jobs[0]?.runsOn), /\$\{\{/);
  }
  const unknown = await lintText(
    `on: push\njobs:\n  build:\n    strategy:\n      matrix:\n        runner: [['\${{ vars.label }}']]\n    runs-on: \${{ matrix.runner }}\n`,
  );
  assert.equal(unknown.violations[0]?.class, 'unknown');
});

test('parse and structural errors fail closed', async () => {
  for (const text of [
    'on: push\non: pull_request\njobs: {}',
    '- item',
    'jobs: {}',
    'on: push\njobs: {}',
  ]) {
    const result = await lint({
      visibility: 'private',
      entryFiles: [main],
      readFile: async () => text,
    });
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
    runs-on: "${'\${{ vars.runner }}'}"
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
    const result = await lint({
      visibility,
      entryFiles: [main],
      readFile: async (path) => files[path],
    });
    assert.deepEqual(locations(result.violations), [
      {
        file: '.github/workflows/cycle.yml',
        line: 4,
        chain: ['job "cycle"', './.github/workflows/cycle.yml', 'job "again"'],
      },
      { file: main, line: 6, chain: ['job "invalid"'] },
      { file: main, line: 8, chain: ['job "unresolved"'] },
    ]);
    assert.match(result.violations[2]!.message, /unresolved/);
  }
});

const lintText = (text: string) =>
  lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => text,
  });

test('aliased jobs report their referenced runner or uses field', async () => {
  const result = await lintText(
    `on: push\njobs:\n  first: &build\n    runs-on: self-hosted\n    steps: [{run: echo test}]\n  second: *build\n  call: &call\n    uses: example/repo/.github/workflows/build.yml@main\n  another: *call\n`,
  );
  assert.deepEqual(locations(result.violations), [
    { file: main, line: 4, chain: ['job "first"'] },
    { file: main, line: 4, chain: ['job "second"'] },
    { file: main, line: 8, chain: ['job "call"'] },
    { file: main, line: 8, chain: ['job "another"'] },
  ]);
});

test('unresolved matrix axes only affect runners that use or match them', async () => {
  const base = `on: push\njobs:\n  test:\n    strategy:\n      matrix:\n        os: [ubuntu-latest]\n        suite: ["\${{ vars.TEST_SUITE }}"]\n`;
  const independent = await lintText(`${base}    runs-on: \${{ matrix.os }}\n`);
  assert.equal(independent.violations.length, 0);
  assert.equal(independent.jobs[0]?.runsOn, 'ubuntu-latest');
  const dependent = await lintText(
    `${base}    runs-on: \${{ matrix.suite }}\n`,
  );
  assert.equal(dependent.violations[0]?.class, 'unknown');
  for (const kind of ['include', 'exclude']) {
    const matching = await lintText(
      `${base}        ${kind}: [{suite: stable}]\n    runs-on: \${{ matrix.os }}\n`,
    );
    if (kind === 'include')
      assert.equal(matching.violations[0]?.class, 'unknown', kind);
    else assert.equal(matching.violations.length, 0, kind);
  }
  const shortCircuit = await lintText(
    `${base}    runs-on: \${{ matrix.os || (matrix.suite != 'stable' && 'self-hosted') }}\n`,
  );
  assert.equal(shortCircuit.violations.length, 0);
});

test('whole unresolved axes preserve known runner combinations', async () => {
  const base = `on: push\njobs:\n  test:\n    strategy:\n      matrix:\n        os: [ubuntu-latest, windows-latest]\n        suite: \${{ fromJSON(vars.CI_SUITES) }}\n`;
  for (const visibility of ['public', 'private'] as const) {
    const result = await lint({
      visibility,
      entryFiles: [main],
      readFile: async () => `${base}    runs-on: \${{ matrix.os }}\n`,
    });
    assert.deepEqual(
      result.jobs.map((job) => job.runsOn),
      ['ubuntu-latest', 'windows-latest'],
    );
    assert.deepEqual(
      result.violations.map((v) => v.runsOn),
      visibility === 'private' ? ['ubuntu-latest', 'windows-latest'] : [],
    );
  }
  const dependent = await lintText(
    `${base}    runs-on: \${{ matrix.suite }}\n`,
  );
  assert.equal(dependent.violations[0]?.class, 'unknown');
  for (const kind of ['include', 'exclude']) {
    const matching = await lintText(
      `${base}        ${kind}: [{suite: unit}]\n    runs-on: \${{ matrix.os }}\n`,
    );
    if (kind === 'include')
      assert.equal(matching.violations[0]?.class, 'unknown', kind);
    else assert.equal(matching.violations.length, 0, kind);
  }
});

test('equality resolves primitive types and numeric coercion', async () => {
  const scope = { inputs: {}, matrix: {} };
  for (const [source, expected] of [
    ["'Ubuntu' == 'ubuntu'", true],
    ["'a' == 'b'", false],
    ['true == true', true],
    ['true == false', false],
    ['1 == 1.0', true],
    ['1 == 2', false],
    ['null == null', true],
    ["'1' == 1", true],
    ['false == 0', true],
    ['null == false', true],
    ['vars.x == vars.y', unresolved],
    ["fromJSON('[]') == fromJSON('[]')", false],
  ] as const)
    assert.equal(expression(source, scope), expected, source);
  const result = await lintText(
    `on: push\njobs:\n  test:\n    strategy:\n      matrix:\n        experimental: [true]\n    runs-on: \${{ matrix.experimental == true && 'ubuntu-latest' || 'self-hosted' }}\n`,
  );
  assert.equal(result.violations.length, 0);
  assert.equal(result.jobs[0]?.runsOn, 'ubuntu-latest');
});

test('ordinary workflow scalars and aliases are accepted', async () => {
  const result = await lintDirectory(fixture('ordinary'), {
    visibility: 'public',
  });
  assert.equal(result.violations.length, 0);
  const decimal = await lintText(
    `on: push\njobs:\n  test:\n    runs-on: ubuntu-\${{ matrix.version }}\n    strategy:\n      matrix:\n        version: [22.04, 24.04]\n        exclude: [{version: 24.04}]\n`,
  );
  assert.deepEqual(
    decimal.jobs.map((job) => job.runsOn),
    ['ubuntu-22.04'],
  );
  for (const number of [
    '012',
    '9007199254740993',
    '0x10',
    '0o10',
    '1e2',
    '.inf',
    '.nan',
    '1.0000000000000001',
  ]) {
    const staticJob = await lintText(
      `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        value: [${number}]\n`,
    );
    assert.equal(staticJob.violations.length, 0, number);
    const used = await lintText(
      `on: push\njobs:\n  test:\n    runs-on: \${{ matrix.value && 'ubuntu-latest' || 'self-hosted' }}\n    strategy:\n      matrix:\n        value: [${number}]\n`,
    );
    assert.equal(used.violations[0]?.class, 'unknown', number);
    const matching = await lintText(
      `on: push\njobs:\n  test:\n    runs-on: \${{ matrix.runner }}\n    strategy:\n      matrix:\n        value: [${number}]\n        runner: [ubuntu-latest]\n        include: [{value: 1, runner: self-hosted}]\n`,
    );
    assert.ok(
      matching.violations.some(
        (f) => f.reason === 'runner' && f.runsOn === 'self-hosted',
      ),
      number,
    );
  }
});

test('dispatch numbers include the submitted string representation', async () => {
  const result = await lintText(
    `on:\n  workflow_dispatch:\n    inputs:\n      retry_count:\n        type: number\n        default: 0\njobs:\n  test:\n    runs-on: \${{ inputs.retry_count && 'self-hosted' || 'ubuntu-latest' }}\n`,
  );
  assert.deepEqual(
    result.violations.map((v) => [v.line, v.runsOn]),
    [[9, 'self-hosted']],
  );
  const absent = await lintText(
    `on:\n  workflow_dispatch:\n    inputs:\n      retry_count: {type: number}\njobs:\n  test:\n    runs-on: \${{ fromJSON('["self-hosted"]')[inputs.retry_count] || 'ubuntu-latest' }}\n`,
  );
  assert.ok(absent.jobs.some((job) => job.runsOn === 'self-hosted'));
});

test('array index coercion selects known runners and missing indices select the fallback', async () => {
  for (const [index, expected] of [
    ['0.5', 'self-hosted'],
    ["'0'", 'self-hosted'],
    ['2', 'ubuntu-latest'],
    ['-1', 'ubuntu-latest'],
  ]) {
    const result = await lintText(
      `on: push\njobs:\n  test:\n    runs-on: \${{ fromJSON('["self-hosted"]')[${index}] || 'ubuntu-latest' }}\n`,
    );
    assert.equal(result.jobs[0]?.runsOn, expected, index);
    assert.deepEqual(
      result.violations.map((v) => v.reason),
      expected === 'self-hosted' ? ['runner'] : [],
      index,
    );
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
  assert.deepEqual(
    matrices({ OS: [1], exclude: [{ os: 1 }], include: [{ Os: 2 }] }, {}),
    [{ os: 2 }],
  );
  for (const matrix of [
    { OS: [1], os: [2] },
    { include: [{ OS: 1, os: 2 }] },
    { exclude: [{ OS: 1, os: 2 }] },
  ])
    assert.deepEqual(matrices(matrix, {}), [unresolved]);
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
  assert.deepEqual(
    matrices({ os: ['ubuntu-latest'], exclude: [{ toString: 'marker' }] }, {}),
    [{ os: 'ubuntu-latest' }],
  );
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
  const result = await lintText(
    `on: push\njobs:\n  test:\n    runs-on: \${{ 'ubuntu-latest'${' '.repeat(1000001)} }}\n`,
  );
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0]!.message, /complex|limit/);
  assert.deepEqual(locations(result.violations), [
    { file: main, line: 4, chain: ['job "test"'] },
  ]);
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
  assert.deepEqual(
    result.violations.map((v) => v.chain),
    [['job "neither"'], ['job "both"'], ['job "invalid"']],
  );
});

test('matrix limit applies after excludes, with bounded expansion work', () => {
  const values = Array.from({ length: 257 }, (_, i) => i);
  const result = matrices({ n: values, exclude: [{ n: 256 }] }, {});
  assert.equal(result.length, 256);
  assert.deepEqual(result[255], { n: 255 });
  assert.throws(
    () =>
      matrices(
        { n: Array.from({ length: 10001 }, () => 0), exclude: [{ n: 0 }] },
        {},
      ),
    /limit/,
  );
});

test('cached parse failures preserve each caller chain and the entry diagnostic', async () => {
  const bad = '.github/workflows/bad.yml';
  const files: Record<string, string> = {
    [main]: `on: push\njobs:\n  first:\n    uses: ./.github/workflows/bad.yml\n  second:\n    uses: ./.github/workflows/bad.yml\n`,
    [bad]: 'on: workflow_call\njobs:\n  unit: [\n',
  };
  const result = await lint({
    visibility: 'public',
    entryFiles: [main, bad],
    readFile: async (path) => files[path],
  });
  assert.deepEqual(
    result.violations.map((v) => [v.file, v.chain]),
    [
      [bad, ['job "first"', './.github/workflows/bad.yml']],
      [bad, ['job "second"', './.github/workflows/bad.yml']],
      [bad, []],
    ],
  );
  assert.ok(
    result.violations.every((v) => v.message.includes('Invalid workflow YAML')),
  );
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
  assert.deepEqual(
    result.violations.map((v) => [v.chain, v.runsOn]),
    [
      [['job "dispatch"'], 'self-hosted'],
      [['job "push"'], 'self-hosted'],
    ],
  );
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
  assert.deepEqual(
    [result.violations[0]!.chain, result.violations[0]!.runsOn],
    [['job "test"'], 'self-hosted'],
  );
});

test('JSON key collisions and unsafe numbers cannot select an allowed runner', async () => {
  for (const json of [
    '{"Runner":"ubuntu-latest","runner":"self-hosted"}',
    '{"nested":{"X":1,"x":2},"runner":"ubuntu-latest"}',
    '{"runner":"ubuntu-latest","runner":"self-hosted"}',
    '{"n":9007199254740993,"runner":"ubuntu-latest"}',
    '{"n":1.0000000000000001,"runner":"ubuntu-latest"}',
  ]) {
    const result = await lintText(
      `on: push\njobs:\n  test:\n    runs-on: \${{ fromJSON('${json}').runner }}\n`,
    );
    assert.equal(result.violations[0]?.class, 'unknown', json);
  }
});

test('dispatch choices normalize scalar values before selecting runners', async () => {
  const workflow = `on:
  workflow_dispatch:
    inputs:
      profile: {type: choice, options: [0, 1]}
jobs:
  test:
    runs-on: \${{ fromJSON('{"0":"self-hosted","1":"ubuntu-latest","default":"ubuntu-latest"}')[inputs.profile || 'default'] }}
`;
  for (const [visibility, runner] of [
    ['public', 'self-hosted'],
    ['private', 'ubuntu-latest'],
  ] as const) {
    const result = await lint({
      visibility,
      entryFiles: [main],
      readFile: async () => workflow,
    });
    assert.deepEqual(
      result.violations.map((v) => [v.line, v.runsOn]),
      [[7, runner]],
    );
  }
  const invalid = await lintText(
    `on:\n  workflow_dispatch:\n    inputs:\n      profile: {type: choice, options: [null]}\njobs:\n  test:\n    runs-on: \${{ inputs.profile || 'ubuntu-latest' }}\n`,
  );
  assert.equal(invalid.violations[0]?.class, 'unknown');
});

test('string input defaults and provided values are normalized', async () => {
  const callee = '.github/workflows/reuse.yml';
  for (const value of ['0', 'false']) {
    const dispatch = await lintText(
      `on:\n  workflow_dispatch:\n    inputs:\n      flag: {type: string, default: ${value}}\njobs:\n  test:\n    runs-on: \${{ inputs.flag && 'self-hosted' || 'ubuntu-latest' }}\n`,
    );
    assert.equal(dispatch.violations[0]?.runsOn, 'self-hosted');
    for (const provided of [false, true]) {
      const files: Record<string, string> = {
        [main]: `on: push\njobs:\n  call:\n    uses: ./.github/workflows/reuse.yml\n${provided ? `    with: {FLAG: ${value}}\n` : ''}`,
        [callee]: `on:\n  workflow_call:\n    inputs:\n      flag: {type: string, default: ${value}}\njobs:\n  test:\n    runs-on: \${{ inputs.flag && 'self-hosted' || 'ubuntu-latest' }}\n`,
      };
      const result = await lint({
        visibility: 'public',
        entryFiles: [main],
        readFile: async (path) => files[path],
      });
      assert.equal(result.violations[0]?.runsOn, 'self-hosted');
    }
  }
});

test('input values must match their declared runtime type on every path', async () => {
  const callee = '.github/workflows/reuse.yml';
  const values = [
    ['text', 'string'],
    ["'0'", 'string'],
    ['0', 'number'],
    ['false', 'boolean'],
    ['null', 'invalid'],
    ['', 'invalid'],
    ['{x: 1}', 'invalid'],
    ['[1]', 'invalid'],
    ['"${{ 0 }}"', 'number'],
    ['"${{ false }}"', 'boolean'],
  ] as const;
  for (const kind of [
    'dispatch default',
    'choice option',
    'call default',
    'with',
  ] as const) {
    for (const type of [
      'string',
      'number',
      'boolean',
      'choice',
      'environment',
      'missing',
      'other',
    ] as const) {
      for (const [value, valueType] of values) {
        if (kind === 'choice option' && type !== 'choice') continue;
        const dispatch =
          kind === 'dispatch default' || kind === 'choice option';
        const declared = type === 'missing' ? '' : `type: ${type}, `;
        const field =
          kind === 'choice option'
            ? `options: [${value || 'null'}]`
            : `default: ${value}`;
        const definition = `{${declared}${kind === 'with' ? 'required: false' : field}}`;
        const expression =
          "${{ inputs.flag && 'ubuntu-latest' || 'self-hosted' }}";
        const files: Record<string, string> = dispatch
          ? {
              [main]: `on:\n  workflow_dispatch:\n    inputs:\n      flag: ${definition}\njobs:\n  test:\n    runs-on: ${expression}\n`,
            }
          : {
              [main]: `on: push\njobs:\n  call:\n    uses: ./.github/workflows/reuse.yml\n${kind === 'with' ? `    with: {flag: ${value}}\n` : ''}`,
              [callee]: `on:\n  workflow_call:\n    inputs:\n      flag: ${definition}\njobs:\n  test:\n    runs-on: ${expression}\n`,
            };
        const result = await lint({
          visibility: 'public',
          entryFiles: [main],
          readFile: async (path) => files[path],
        });
        const actualType = dispatch && type === 'missing' ? 'string' : type;
        const validType = [
          'string',
          'number',
          'boolean',
          ...(dispatch ? ['choice', 'environment'] : []),
        ].includes(actualType);
        const valid =
          validType &&
          (actualType === valueType ||
            (['string', 'choice', 'environment'].includes(actualType) &&
              ['string', 'number', 'boolean'].includes(valueType)));
        if (kind === 'with' && valueType === 'invalid') {
          assert.ok(
            result.violations.some((f) => f.reason === 'invalid'),
            `${kind} / ${type} / ${value}`,
          );
          continue;
        }
        assert.equal(
          result.jobs.some((job) => job.class === 'unknown'),
          !valid,
          `${kind} / ${type} / ${value}`,
        );
        if (valid) {
          const truthy =
            valueType === 'string' ||
            ['string', 'choice', 'environment'].includes(actualType);
          assert.ok(
            result.jobs.some(
              (job) =>
                job.runsOn === (truthy ? 'ubuntu-latest' : 'self-hosted'),
            ),
            `${kind} / ${type} / ${value}`,
          );
        }
      }
    }
  }
});

test('absent defaults keep their declared type defaults', async () => {
  const callee = '.github/workflows/reuse.yml';
  for (const type of ['string', 'number', 'boolean'] as const) {
    const files: Record<string, string> = {
      [main]: `on: push\njobs:\n  call:\n    uses: ./.github/workflows/reuse.yml\n`,
      [callee]: `on:\n  workflow_call:\n    inputs:\n      flag: {type: ${type}}\njobs:\n  test:\n    runs-on: \${{ inputs.flag && 'ubuntu-latest' || 'self-hosted' }}\n`,
    };
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async (path) => files[path],
    });
    assert.equal(result.violations[0]?.runsOn, 'self-hosted', type);
  }
});

test('quoted numeric dispatch default fails closed at the runner field', async () => {
  const workflow = `on:
  workflow_dispatch:
    inputs:
      retries:
        type: number
        default: '0'
jobs:
  test:
    runs-on: \${{ inputs.retries && 'ubuntu-latest' || 'self-hosted' }}
    steps:
      - run: echo testing
`;
  for (const visibility of ['public', 'private'] as const) {
    const result = await lint({
      visibility,
      entryFiles: [main],
      readFile: async () => workflow,
    });
    assert.deepEqual(locations(result.violations), [
      { file: main, line: 9, chain: ['job "test"'] },
    ]);
    assert.equal(result.violations[0]?.class, 'unknown');
  }
});

test('undeclared reusable inputs cannot select a runner', async () => {
  const callee = '.github/workflows/reuse.yml';
  const files: Record<string, string> = {
    [main]: `on: push\njobs:\n  call:\n    uses: ./.github/workflows/reuse.yml\n    with: {runner: ubuntu-latest}\n`,
    [callee]: `on: workflow_call\njobs:\n  test:\n    runs-on: \${{ inputs.runner }}\n`,
  };
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async (path) => files[path],
  });
  assert.equal(result.violations[0]?.class, 'unknown');
});

test('integer interpolation and round-trip JSON decimals resolve conservatively', async () => {
  const result = await lintText(
    `on: push\njobs:\n  test:\n    strategy:\n      matrix:\n        version: [22, 24]\n    runs-on: ubuntu-\${{ matrix.version }}.04\n`,
  );
  assert.deepEqual(
    result.jobs.map((v) => v.runsOn),
    ['ubuntu-22.04', 'ubuntu-24.04'],
  );
  assert.equal(result.violations.length, 0);
  const scope = { inputs: {}, matrix: { version: 22 } };
  assert.equal(resolve('\${{ matrix.version }}', scope), 22);
  assert.equal(resolve('v\${{ 0.5 }}', scope), 'v0.5');
  assert.equal(resolve('v\${{ matrix.version }}', scope), 'v22');
  for (const number of ['0.5', '0.1', '5e-1', '1.00']) {
    const json = await lintText(
      `on: push\njobs:\n  test:\n    runs-on: \${{ fromJSON('{"runner":"ubuntu-latest","timeout":${number}}').runner }}\n`,
    );
    assert.equal(json.violations.length, 0, number);
  }
  for (const number of ['1.0000000000000001', '1e-400', '1e400']) {
    assert.equal(
      expression(`fromJSON('${number}')`, scope),
      unresolved,
      number,
    );
  }
});

test('delimiter scanning respects quotes and stops on an unfinished expression', async () => {
  const safe = await lintText(
    "on: push\njobs:\n  test:\n    runs-on: \${{ 'ubuntu-latest' || '}}' }}\n",
  );
  assert.equal(safe.violations.length, 0);
  const unfinished = await lintText(
    `on: push\njobs:\n  test:\n    runs-on: '${'\${{'.repeat(333000)}'\n`,
  );
  assert.equal(unfinished.violations[0]?.class, 'unknown');
});

test('nested matrix mappings compare structurally for include and exclude', async () => {
  const result = await lintText(`on: push
jobs:
  test:
    runs-on: \${{ matrix.enabled && matrix.runner || 'ubuntu-latest' }}
    strategy:
      matrix:
        enabled: [true]
        config: [{x: 1, y: {A: 2, b: 3}}]
        include: [{config: {y: {B: 3, a: 2}, X: 1}, runner: self-hosted}]
`);
  assert.equal(result.violations[0]?.runsOn, 'self-hosted');
  assert.deepEqual(
    matrices(
      {
        config: [{ x: 1, y: 2 }],
        exclude: [{ config: { Y: 2, X: 1 } }],
        include: [{ config: { x: 3 } }],
      },
      {},
    ),
    [{ config: { x: 3 } }],
  );
});

test('structural YAML errors identify their actual location', async () => {
  for (const extra of [
    '    value: {<<: {runner: self-hosted}}',
    '    Value: safe\n    value: self-hosted',
  ]) {
    const result = await lintText(
      `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n${extra}\n`,
    );
    assert.equal(result.violations.length, 1, extra);
  }
  const duplicate = await lintText(
    'on: push\njobs:\n  test:\n    env: {foo: a, foo: b}\n    runs-on: ubuntu-latest\n',
  );
  assert.equal(duplicate.violations[0]?.line, 4);
  assert.match(duplicate.violations[0]!.message, /Duplicate/);
  const aliases = await lintText(
    `on: push\na: &a [x,x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    env: {many: *c}\n`,
  );
  assert.match(aliases.violations[0]!.message, /alias/i);
  assert.equal(aliases.violations[0]!.line, 8);
});

test('dispatch false and reusable input values retain their origins', async () => {
  const dispatch = await lintText(`on:
  workflow_dispatch:
    inputs:
      flag: {type: boolean}
jobs:
  test:
    runs-on: \${{ inputs.flag && 'ubuntu-latest' || 'self-hosted' }}
`);
  assert.deepEqual(
    dispatch.violations.map((v) => [
      v.file,
      v.line,
      v.chain,
      v.runsOn,
      v.class,
    ]),
    [[main, 7, ['job "test"'], 'self-hosted', 'self-hosted']],
  );
  const callee = '.github/workflows/reuse.yml';
  for (const [withLine, defaultValue, expected, runnerClass] of [
    ['', 'self-hosted', 'self-hosted', 'self-hosted'],
    [
      '    with: {runner: "\${{ vars.RUNNER }}"}\n',
      'ubuntu-latest',
      '\${{ inputs.runner }}',
      'unknown',
    ],
  ]) {
    const files: Record<string, string> = {
      [main]: `on: push\njobs:\n  call:\n    uses: ./.github/workflows/reuse.yml\n${withLine}`,
      [callee]: `on:\n  workflow_call:\n    inputs:\n      runner: {type: string, default: ${defaultValue}}\njobs:\n  unit:\n    runs-on: \${{ inputs.runner }}\n`,
    };
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async (path) => files[path],
    });
    assert.deepEqual(
      result.violations.map((v) => [
        v.file,
        v.line,
        v.chain,
        v.runsOn,
        v.class,
      ]),
      [
        [
          callee,
          7,
          ['job "call"', './.github/workflows/reuse.yml', 'job "unit"'],
          expected,
          runnerClass,
        ],
      ],
    );
  }
});

test('evaluation budget reports the callee job and field', async () => {
  const callee = '.github/workflows/reuse.yml';
  const files: Record<string, string> = {
    [main]:
      'on: push\njobs:\n  call:\n    uses: ./.github/workflows/reuse.yml\n',
    [callee]: `on: workflow_call\njobs:\n  unit:\n    runs-on: \${{ 'ubuntu-latest'${' '.repeat(1000001)} }}\n`,
  };
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async (path) => files[path],
  });
  assert.deepEqual(locations(result.violations), [
    {
      file: callee,
      line: 4,
      chain: ['job "call"', './.github/workflows/reuse.yml', 'job "unit"'],
    },
  ]);
});

test('directory loader rejects special files and paths outside the repository', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runner-policy-'));
  const outside = await mkdtemp(join(tmpdir(), 'runner-policy-outside-'));
  try {
    const dir = join(root, '.github', 'workflows');
    await mkdir(dir, { recursive: true });
    await writeFile(join(outside, 'external.yml'), 'on: push\njobs: {}');
    await symlink(join(outside, 'external.yml'), join(dir, 'external.yml'));
    await mkdir(join(dir, 'folder.yml'));
    await writeFile(
      join(dir, 'safe.txt'),
      'on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n',
    );
    await symlink('safe.txt', join(dir, 'internal.yml'));
    const result = await lintDirectory(root, { visibility: 'public' });
    assert.deepEqual(
      result.violations.map((v) => v.file),
      ['.github/workflows/external.yml', '.github/workflows/folder.yml'],
    );
    assert.ok(result.violations.every((v) => /read/.test(v.message)));
    await rm(dir, { recursive: true });
    await symlink(outside, dir);
    const odd = await lintDirectory(root, { visibility: 'public' });
    assert.deepEqual(
      odd.violations.map((v) => v.file),
      ['.github/workflows'],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('directory loader rejects FIFOs without blocking', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'runner-policy-fifo-'));
  try {
    const dir = join(root, '.github', 'workflows');
    await mkdir(dir, { recursive: true });
    try {
      execFileSync('mkfifo', [join(dir, 'fifo.yml')]);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === 'EPERM' ||
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        t.skip('mkfifo process unavailable');
        return;
      }
      throw error;
    }
    const result = await lintDirectory(root, { visibility: 'public' });
    assert.equal(result.violations[0]?.file, '.github/workflows/fifo.yml');
    assert.match(result.violations[0]!.message, /read/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('expression defaults are evaluated and caller inputs take precedence', async () => {
  const callee = '.github/workflows/reuse.yml';
  for (const [provided, fallback, expected] of [
    ['', "${{ '' }}", 'self-hosted'],
    ['', '${{ vars.unknown }}', 'unknown'],
    ['    with: {FLAG: yes-value}\n', '${{ vars.unknown }}', 'allowed'],
  ]) {
    const files: Record<string, string> = {
      [main]: `on: push\njobs:\n  call:\n    uses: ./.github/workflows/reuse.yml\n${provided}`,
      [callee]: `on:\n  workflow_call:\n    inputs:\n      flag: {type: string, default: "${fallback}"}\njobs:\n  unit:\n    runs-on: \${{ inputs.flag && 'ubuntu-latest' || 'self-hosted' }}\n`,
    };
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async (path) => files[path],
    });
    if (expected === 'allowed') assert.equal(result.violations.length, 0);
    else
      assert.deepEqual(
        result.violations.map((v) => [v.file, v.line, v.chain, v.class]),
        [
          [
            callee,
            7,
            ['job "call"', './.github/workflows/reuse.yml', 'job "unit"'],
            expected,
          ],
        ],
      );
  }
  const dispatch = await lintText(
    `on:\n  workflow_dispatch:\n    inputs:\n      flag: {type: string, default: "\${{ '' }}"}\njobs:\n  unit:\n    runs-on: \${{ inputs.flag && 'ubuntu-latest' || 'self-hosted' }}\n`,
  );
  assert.equal(dispatch.violations[0]?.class, 'self-hosted');
});

test('expanded and passed strings are bounded before concatenation and JSON parsing', async () => {
  const files: Record<string, string> = {
    [main]: `on: push\njobs:\n  call:\n    uses: ./.github/workflows/r1.yml\n    with: {payload: '${'a'.repeat(4096)}'}\n`,
  };
  for (let i = 1; i <= 8; i++)
    files[`.github/workflows/r${i}.yml`] =
      `on: workflow_call\njobs:\n  call:\n    uses: ./.github/workflows/r${i + 1}.yml\n    with: {payload: '${'${{ inputs.payload }}'.repeat(8)}'}\n`;
  files['.github/workflows/r9.yml'] =
    `on: workflow_call\njobs:\n  unit:\n    runs-on: \${{ inputs.payload || 'ubuntu-latest' }}\n`;
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async (path) => files[path],
  });
  assert.ok(result.violations.length > 0);
  assert.equal(
    expression('fromJSON(inputs.data)', {
      inputs: { data: `"${'a'.repeat(65536)}"` },
      matrix: {},
    }),
    unresolved,
  );
  const oversized = await lintText(
    `on: push\njobs:\n  unit:\n    strategy:\n      matrix:\n        runner: ['${'a'.repeat(65537)}']\n    runs-on: \${{ matrix.runner || 'ubuntu-latest' }}\n`,
  );
  assert.equal(oversized.violations[0]?.class, 'unknown');
  const jobs = Array.from(
    { length: 20 },
    (_, i) =>
      `  j${i}:\n    runs-on: \${{ fromJSON(inputs.data) && 'ubuntu-latest' }}`,
  ).join('\n');
  const repeated = await lintText(
    `on:\n  workflow_dispatch:\n    inputs:\n      data: {type: string, default: '"${'a'.repeat(60000)}"'}\njobs:\n${jobs}\n`,
  );
  assert.ok(
    repeated.violations.some((v) => /evaluation limit/.test(v.message)),
  );
});

test('job instance cap reports the field and caller chain', async () => {
  const callee = '.github/workflows/reuse.yml';
  const inputs = Array.from(
    { length: 8 },
    (_, i) => `      f${i}: {type: boolean}`,
  ).join('\n');
  const jobs = Array.from(
    { length: 40 },
    (_, i) => `  j${i}:\n    runs-on: ubuntu-latest`,
  ).join('\n');
  const withInputs = Array.from(
    { length: 8 },
    (_, i) => `      f${i}: \${{ inputs.f${i} }}`,
  ).join('\n');
  const files: Record<string, string> = {
    [main]: `on:\n  workflow_dispatch:\n    inputs:\n${inputs}\njobs:\n  call:\n    uses: ./.github/workflows/reuse.yml\n    with:\n${withInputs}\n`,
    [callee]: `on: workflow_call\njobs:\n${jobs}\n`,
  };
  // Each context adds the caller plus 40 callee jobs: the 10,001st is j36.
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async (path) => files[path],
  });
  assert.deepEqual(locations(result.violations), [
    {
      file: callee,
      line: 76,
      chain: ['job "call"', './.github/workflows/reuse.yml', 'job "j36"'],
    },
  ]);
});

test('decimal literals follow YAML scalar precision', async () => {
  for (const literal of ['0.5', '.5', '0.0', '-0.00']) {
    const result = await lintText(
      `on: push\njobs:\n  unit:\n    runs-on: \${{ ${literal} && 'ubuntu-latest' || 'self-hosted' }}\n`,
    );
    assert.equal(
      result.violations.length,
      literal.includes('5') ? 0 : 1,
      literal,
    );
  }
  const scope = { inputs: {}, matrix: {} };
  assert.equal(expression('0.1', scope), 0.1);
  assert.equal(expression('1.0000000000000001', scope), 1);
  const text = `on: push\njobs:\n  test:\n    runs-on: ubuntu-\${{ 24.04 }}\n`;
  for (const visibility of ['public', 'private'] as const) {
    const result = await lint({
      visibility,
      entryFiles: [main],
      readFile: async () => text,
    });
    assert.equal(result.jobs[0]?.runsOn, 'ubuntu-24.04');
    assert.equal(result.violations.length, visibility === 'private' ? 1 : 0);
    if (visibility === 'private')
      assert.equal(result.violations[0]?.class, 'github-hosted');
  }
});

test('deep expressions, JSON and YAML fail closed', async () => {
  const scope = { inputs: {}, matrix: {} };
  assert.equal(
    expression(`${'('.repeat(150)}true${')'.repeat(150)}`, scope),
    unresolved,
  );
  assert.equal(
    expression(`fromJSON('${'['.repeat(150)}0${']'.repeat(150)}')`, scope),
    unresolved,
  );
  const result = await lintText(
    `on: push\njobs:\n  unit:\n    runs-on: ${'['.repeat(150)}ubuntu-latest${']'.repeat(150)}\n`,
  );
  assert.ok(result.violations.length);
});

test('dispatch computed input indexes enumerate choices without expanding unrelated inputs', async () => {
  const inputs = Array.from(
    { length: 10 },
    (_, i) => `      unused${i}: {type: boolean}`,
  ).join('\n');
  const run = (expr: string, extra = '') =>
    lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () =>
        `on:\n  workflow_dispatch:\n    inputs:\n      runner: {type: choice, options: [ubuntu-latest, self-hosted]}\n${extra}\njobs:\n  test:\n    runs-on: |-\n      \${{ ${expr} }}\n`,
      allowUnresolved: ['main.yml:test'],
    });
  for (const expr of [
    `inputs[fromJSON('"r\\u0075nner"')]`,
    `(inputs)[fromJSON('"r\\u0075nner"')]`,
    `'}}' == 'x' || inputs[fromJSON('"r\\u0075nner"')]`,
  ]) {
    const result = await run(expr);
    assert.ok(
      result.violations.some((f) => f.class === 'self-hosted'),
      expr,
    );
  }
  const ordinary = await run("inputs [ 'runner' ]", inputs);
  assert.ok(ordinary.violations.some((f) => f.class === 'self-hosted'));
  assert.ok(
    !ordinary.violations.some((f) => /expansion limit/.test(f.message)),
  );
});

test('finite runner possibilities cannot be excused when all are forbidden', async () => {
  for (const declaration of [
    "${{ vars.BIG && 'self-hosted-big' || 'self-hosted' }}",
    "${{ (vars.X && 'self-hosted') || 'self-hosted' }}",
    "[ubuntu-latest, \"${{ vars.X && 'self-hosted-big' || 'self-hosted' }}\"]",
    "{group: \"${{ vars.X && 'large' || 'small' }}\"}",
  ]) {
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () =>
        `on: push\njobs:\n  test:\n    runs-on: ${declaration}\n`,
      allowUnresolved: ['main.yml:test'],
    });
    assert.ok(
      result.violations.some((f) => f.reason === 'runner'),
      declaration,
    );
  }
  const mixed = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () =>
      "on: push\njobs:\n  test:\n    runs-on: ${{ vars.X && 'ubuntu-latest' || 'self-hosted' }}\n",
    allowUnresolved: ['main.yml:test'],
  });
  assert.ok(mixed.warnings.some((f) => f.reason === 'unresolved-runner'));
});
