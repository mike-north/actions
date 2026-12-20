import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  expression,
  isPartial,
  resolve,
  unresolved,
} from '../src/expressions.js';
import { lint } from '../src/index.js';

const scope = { inputs: {}, matrix: {} };

test('comparison operators cover every pair of expression value kinds', () => {
  const operands = [
    'null',
    'false',
    '1',
    "'0'",
    'matrix.array',
    'matrix.object',
  ];
  const matrix = { array: [], object: {} };
  // Each entry gives the ordering, with true for identity without strict ordering
  // and null for unequal, unordered pairs.
  const comparisons = [
    [true, 0, -1, 0, null, null],
    [0, 0, -1, 0, null, null],
    [1, 1, 0, 1, null, null],
    [0, 0, -1, 0, null, null],
    [null, null, null, null, true, null],
    [null, null, null, null, null, true],
  ];
  for (const [i, left] of operands.entries()) {
    for (const [j, right] of operands.entries()) {
      const order = comparisons[i]![j];
      const equal = order === 0 || order === true;
      for (const [operator, expected] of Object.entries({
        '==': equal,
        '!=': !equal,
        '<': order === -1,
        '>': order === 1,
        '<=': equal || order === -1,
        '>=': equal || order === 1,
      })) {
        const source = `${left} ${operator} ${right}`;
        assert.equal(
          expression(source, { ...scope, matrix }),
          expected,
          source,
        );
      }
    }
  }
});

test('number syntax, string coercion and ordinal comparisons follow the runner', () => {
  const cases: [string, unknown][] = [
    ['0xff', 255],
    ['0xffffffff', -1],
    ['0o37777777777', -1],
    ['0o10', 8],
    ['010', 10],
    ['0Xff', unresolved],
    ['0x100000000', unresolved],
    ['-0xff', unresolved],
    ['0o8', unresolved],
    ['0b10', unresolved],
    ['+1.', 1],
    ['-.5', -0.5],
    ['+.5e+2', 50],
    ['1e400', Infinity],
    ['1e-400', 0],
    ['9007199254740993e0 == 9007199254740992', true],
    ['1.0000000000000001 == 1', true],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['+Infinity', Infinity],
    ['NaN', NaN],
    ['-NaN', unresolved],
    ['!NaN', true],
    ['!Infinity', false],
    ['NaN == NaN', false],
    ['NaN != NaN', true],
    ['NaN <= NaN', false],
    ['NaN > -Infinity', false],
    ['-Infinity < Infinity', true],
    ['Infinity >= Infinity', true],
    ['true > false', true],
    ["'  ' == 0", true],
    ["'\u0085+1.\u00a0' == 1", true],
    ["' 1e-2 ' == 0.01", true],
    ["'0xFF' == 255", true],
    ["'0o10' == 8", true],
    ["'0Xff' == 255", false],
    ["'infinity' == Infinity", true],
    ["'-Infinity' == -Infinity", true],
    ["'NaN' == NaN", false],
    ["'a' < '['", true],
    ["'a' >= 'A'", true],
    ["'É' == 'é'", true],
    ["'ß' == 'SS'", false],
    ["'é' < 'z'", unresolved],
    ["fromJSON('{}') == fromJSON('{}')", false],
    ["fromJSON('[]') >= fromJSON('[]')", false],
    ["'ok' || 0xgg", unresolved],
    ["'ok' || 'literal'[0]", unresolved],
    ["'ok' || true.key", unresolved],
    ['true()', unresolved],
    ['Infinity.key', unresolved],
    ["('literal')[0]", null],
  ];
  for (const [source, expected] of cases)
    assert.equal(expression(source, scope), expected, source);
  assert.equal(resolve('v${{ 0xff }}-${{ +.5e+2 }}', scope), 'v255-50');
  assert.ok(isPartial(resolve('v${{ 1.0000000000000001 }}', scope)));
  assert.ok(isPartial(resolve('v${{ 1e15 }}', scope)));
});

test('array and object indexing coerce known keys and retain unknown keys', () => {
  const matrix = {
    array: ['zero', 'one'],
    object: {
      '': 'null',
      true: 'boolean',
      '1': 'number',
      NaN: 'nan',
      Infinity: 'infinity',
      É: 'unicode',
    },
    partial: resolve('0${{ vars.X }}', scope),
  };
  const cases: [string, unknown][] = [
    ['array[false]', 'zero'],
    ['array[true]', 'one'],
    ['array[null]', 'zero'],
    ["array[' 0x1 ']", 'one'],
    ["array['0o1']", 'one'],
    ["array['1.9e0']", 'one'],
    ['array[-0.01]', null],
    ['array[2]', null],
    ['array[Infinity]', null],
    ['array[NaN]', null],
    ["array['xyz']", null],
    ['array[matrix.object]', null],
    ['array[matrix.array]', null],
    ['array[vars.X]', unresolved],
    ['array[matrix.partial]', unresolved],
    ['array[*]', unresolved],
    ['object[null]', 'null'],
    ['object[true]', 'boolean'],
    ['object[1.0]', 'number'],
    ['object[NaN]', 'nan'],
    ['object[Infinity]', 'infinity'],
    ["object['é']", 'unicode'],
    ['object[1.0000000000000001]', unresolved],
    ['object[vars.X]', unresolved],
    ['object[matrix.partial]', unresolved],
    ['object[matrix.array]', null],
    ['object[matrix.object]', null],
    ['object.missing', null],
    ['object.*.key', unresolved],
  ];
  for (const [suffix, expected] of cases) {
    assert.equal(
      expression(`matrix.${suffix}`, { ...scope, matrix }),
      expected,
      suffix,
    );
  }
});

test('logical operators carry truthiness without exposing an unknown value', () => {
  const cases: [string, unknown][] = [
    ["((vars.X == 'true') && false) || 'self-hosted'", 'self-hosted'],
    ['!(vars.X || true)', false],
    ['!(vars.X && 0)', true],
    ["(vars.X || true) && 'yes'", 'yes'],
    ["vars.X && false && 'x' || 'y'", 'y'],
    ['vars.X && false', unresolved],
    ['vars.X || true', unresolved],
    ['(vars.X && false) == false', unresolved],
    ['(vars.X || true) != true', unresolved],
    ['(vars.X || true) >= 0', unresolved],
    ["fromJSON('[1]')[vars.X && false]", unresolved],
    ['(vars.X || true).key', unresolved],
    ["fromJSON(vars.X || 'true')", unresolved],
    ["'ok' || matrix.*", 'ok'],
  ];
  for (const [source, expected] of cases)
    assert.equal(expression(source, scope), expected, source);
  let charged = 0;
  assert.equal(
    expression("!(vars.X || fromJSON('true'))", scope, (amount) => {
      charged += amount;
    }),
    false,
  );
  assert.equal(charged, 4);
});

test('a public workflow cannot allowlist a runner that the expression resolves', async () => {
  const file = '.github/workflows/main.yml';
  const cases = [
    [
      "matrix.config != false && 'self-hosted' || 'ubuntu-latest'",
      'config: [{enabled: true}]',
    ],
    ["matrix.config.runners['0']", 'config: [{runners: [self-hosted]}]'],
    ["((vars.ENABLE_CI == 'true') && false) || 'self-hosted'"],
    ["0xff == 255 && 'self-hosted' || 'ubuntu-latest'"],
  ];
  for (const [source, matrix] of cases) {
    const strategy = matrix
      ? `    strategy:\n      matrix:\n        ${matrix}\n`
      : '';
    const workflow = `on: push\njobs:\n  test:\n${strategy}    runs-on: |-\n      ${'${{'} ${source} }}\n`;
    const result = await lint({
      visibility: 'public',
      entryFiles: [file],
      readFile: async () => workflow,
      allowUnresolved: ['main.yml:test'],
    });
    assert.deepEqual(
      result.violations.map((f) => [f.reason, f.runsOn]),
      [['runner', 'self-hosted']],
      source,
    );
    assert.deepEqual(
      result.warnings.map((f) => f.reason),
      ['stale-exception'],
      source,
    );
  }
});

test('logical branches retain bounded concrete possibilities', async () => {
  const { possibleValues, hasUnresolved } =
    await import('../src/expressions.js');
  const value = expression(
    "vars.x && 'self-hosted-big' || 'self-hosted'",
    scope,
  );
  assert.deepEqual(possibleValues(value), ['self-hosted', 'self-hosted-big']);
  assert.equal(hasUnresolved(value), true);
  assert.equal(
    expression("(vars.x && 'self-hosted') || 'self-hosted'", scope),
    'self-hosted',
  );
  assert.equal(expression("vars.x && 'a' || vars.y", scope), unresolved);
  assert.equal(expression("(vars.x && 'a' || 'b') == 'a'", scope), unresolved);
  assert.ok(isPartial(resolve("prefix-${{ vars.x && 'a' || 'b' }}", scope)));
  const branches = Array.from(
    { length: 17 },
    (_, i) => `(vars.x${i} && '${i}')`,
  ).join(' || ');
  assert.equal(expression(`${branches} || 'last'`, scope), unresolved);
});
