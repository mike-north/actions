import {
  asciiKey,
  isPartial,
  possibleValues,
  resolve,
  unresolved,
} from './expressions.js';

const isUnknown = (value: unknown): boolean =>
  isPartial(value) || !!possibleValues(value);
const record = (v: unknown): v is Record<string, unknown> =>
  v !== null &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  !possibleValues(v);
function compare(a: unknown, b: unknown): 'equal' | 'different' | 'uncertain' {
  if (a === unresolved || b === unresolved || isUnknown(a) || isUnknown(b))
    return 'uncertain';
  const combine = (values: ('equal' | 'different' | 'uncertain')[]) =>
    values.includes('different')
      ? 'different'
      : values.includes('uncertain')
        ? 'uncertain'
        : 'equal';
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length
      ? combine(a.map((v, i) => compare(v, b[i])))
      : 'different';
  if (record(a) && record(b)) {
    const left = normalize(a),
      right = normalize(b);
    if (
      !left ||
      !right ||
      Object.keys(left).length !== Object.keys(right).length ||
      !Object.keys(left).every((k) => Object.hasOwn(right, k))
    )
      return 'different';
    return combine(Object.keys(left).map((k) => compare(left[k], right[k])));
  }
  return a === b ? 'equal' : 'different';
}

// Matrix variable names are case-insensitive. Reject ambiguous mappings.
function normalize(
  value: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (Object.keys(value).some((key) => !asciiKey(key))) return undefined;
  const entries = Object.entries(value).map(
    ([key, v]) => [key.toLowerCase(), v] as const,
  );
  if (new Set(entries.map(([key]) => key)).size !== entries.length)
    return undefined;
  return Object.fromEntries(entries);
}

function safeKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(safeKeys);
  return (
    !record(value) ||
    Object.entries(value).every(([key, v]) => asciiKey(key) && safeKeys(v))
  );
}

// Expressions are wildcards only at the position where they occur.
export function validMatrixStructure(raw: unknown): boolean {
  const wildcard = (v: unknown) => typeof v === 'string' && v.includes('${{');
  if (raw === undefined || wildcard(raw)) return true;
  if (!record(raw) || !safeKeys(raw)) return false;
  const matrix = normalize(raw);
  if (!matrix) return false;
  return Object.entries(matrix).every(([key, value]) => {
    if (wildcard(value)) return true;
    if (!Array.isArray(value)) return false;
    if (key !== 'include' && key !== 'exclude') return true;
    return value.every(
      (item) => wildcard(item) || (record(item) && !!normalize(item)),
    );
  });
}

export type MatrixResult =
  | { status: 'ok'; rows: unknown[] }
  | { status: 'invalid' }
  | { status: 'limit' };

export function expandMatrix(
  raw: unknown,
  inputs: unknown,
  charge: (amount: number) => void = () => {},
): MatrixResult {
  try {
    return expand(raw, inputs, charge);
  } catch (error) {
    if (error instanceof Error && error.message === 'matrix expansion limit')
      return { status: 'limit' };
    throw error;
  }
}
function expand(
  raw: unknown,
  inputs: unknown,
  charge: (amount: number) => void,
): MatrixResult {
  if (raw === undefined) return { status: 'ok', rows: [{}] };
  const obscure = (value: unknown): unknown =>
    possibleValues(value)
      ? unresolved
      : isPartial(value)
        ? value
        : Array.isArray(value)
          ? value.map(obscure)
          : record(value)
            ? Object.fromEntries(
                Object.entries(value).map(([key, item]) => [
                  key,
                  obscure(item),
                ]),
              )
            : value;
  const resolved = obscure(
    resolve(raw, { inputs, matrix: unresolved }, false, charge),
  );
  if (resolved === unresolved || isUnknown(resolved))
    return { status: 'ok', rows: [unresolved] };
  if (!record(resolved) || !safeKeys(resolved)) return { status: 'invalid' };
  const matrix = normalize(resolved);
  if (!matrix) return { status: 'invalid' };
  const {
    include: rawInclude = [],
    exclude: rawExclude = [],
    ...rawAxes
  } = matrix;
  const list = (value: unknown) =>
    isUnknown(value)
      ? unresolved
      : Array.isArray(value)
        ? value.map((item) => (isUnknown(item) ? unresolved : item))
        : value;
  const include = list(rawInclude),
    exclude = list(rawExclude);
  const axes = Object.fromEntries(
    Object.entries(rawAxes).map(([key, value]) => [
      key,
      isUnknown(value) ? unresolved : value,
    ]),
  );
  if (
    (include !== unresolved &&
      (!Array.isArray(include) ||
        !include.every((v) => v === unresolved || record(v)))) ||
    (exclude !== unresolved &&
      (!Array.isArray(exclude) ||
        !exclude.every((v) => v === unresolved || record(v)))) ||
    Object.values(axes).some((v) => v !== unresolved && !Array.isArray(v))
  )
    return { status: 'invalid' };
  const unknownInclude =
    include === unresolved ||
    (Array.isArray(include) && include.includes(unresolved));
  const unknownExclude =
    exclude === unresolved ||
    (Array.isArray(exclude) && exclude.includes(unresolved));
  const additions = (Array.isArray(include) ? include.filter(record) : []).map(
    normalize,
  );
  const exclusions = (Array.isArray(exclude) ? exclude.filter(record) : []).map(
    normalize,
  );
  if (additions.some((v) => !v) || exclusions.some((v) => !v))
    return { status: 'invalid' };
  const included = additions as Record<string, unknown>[];
  const excluded = exclusions as Record<string, unknown>[];
  const match = (
    item: Record<string, unknown>,
    entry: Record<string, unknown>,
    include: boolean,
  ): boolean | undefined => {
    let unknown = false;
    for (const [key, value] of Object.entries(entry)) {
      if (!Object.hasOwn(item, key)) {
        if (!include) return false;
        continue;
      }
      const same = compare(item[key], value);
      if (same === 'different') return false;
      if (same === 'uncertain') unknown = true;
    }
    return unknown ? undefined : true;
  };
  const axisEntries = Object.entries(axes).map(
    ([key, values]) =>
      [
        key,
        values === unresolved ? [unresolved] : (values as unknown[]),
      ] as const,
  );
  const originals: {
    original: Record<string, unknown>;
    rows: Record<string, unknown>[];
    uncertainExclude: boolean;
  }[] = [];
  const standalone: Record<string, unknown>[] = [];
  let expansionWork = 0;
  let exceeded = false;
  function enumerate(index: number, item: Record<string, unknown>) {
    charge(1);
    if (exceeded || ++expansionWork > 10000) {
      exceeded = true;
      return;
    }
    if (index === axisEntries.length) {
      let possible = unknownExclude;
      for (const entry of excluded) {
        charge(1);
        if (++expansionWork > 10000) {
          exceeded = true;
          return;
        }
        const matches = match(item, entry, false);
        if (matches === true) return;
        if (matches === undefined) possible = true;
      }
      originals.push({
        original: item,
        rows: [item],
        uncertainExclude: possible,
      });
      if (originals.length > 256) exceeded = true;
      return;
    }
    const [key, values] = axisEntries[index]!;
    for (const value of values) {
      enumerate(index + 1, { ...item, [key]: value });
      if (exceeded) return;
    }
  }
  if (axisEntries.length) enumerate(0, {});
  if (exceeded) throw new Error('matrix expansion limit');
  for (const addition of included) {
    let guaranteedMatch = false;
    for (const item of originals) {
      charge(1);
      if (++expansionWork > 10000) throw new Error('matrix expansion limit');
      const matches = match(item.original, addition, true);
      if (matches === true && !item.uncertainExclude) guaranteedMatch = true;
      if (matches !== false)
        item.rows = [
          ...(matches === undefined ? item.rows : []),
          ...item.rows.map((row) => ({ ...row, ...addition })),
        ];
      if (item.rows.length + standalone.length > 256)
        throw new Error('matrix expansion limit');
    }
    if (!guaranteedMatch) standalone.push({ ...addition });
    if (
      originals.reduce((n, item) => n + item.rows.length, standalone.length) >
      256
    )
      throw new Error('matrix expansion limit');
  }
  const rows: unknown[] = [
    ...originals.flatMap((item) => item.rows),
    ...standalone,
  ];
  if (unknownInclude) rows.unshift(unresolved);
  return { status: 'ok', rows };
}

// Compatibility helper for callers that need the flattened expansion.
export function matrices(
  raw: unknown,
  inputs: unknown,
  charge?: (amount: number) => void,
): unknown[] {
  const result = expandMatrix(raw, inputs, charge);
  if (result.status === 'limit') throw new Error('matrix expansion limit');
  if (result.status === 'invalid') return [unresolved];
  return result.rows;
}
