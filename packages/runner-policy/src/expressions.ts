const maxStringLength = 65536;
const maxDepth = 100;
export const asciiKey = (key: string): boolean => /^[\x00-\x7f]*$/.test(key);
export function certainDecimal(source: string): boolean {
  const digits = source
    .replace(/^[-+]/, '')
    .replace('.', '')
    .replace(/^0+/, '');
  return (
    /^[-+]?(?:(?:0|[1-9]\d*)(?:\.\d*)?|\.\d+)$/.test(source) &&
    digits.length <= 15 &&
    Number.isFinite(Number(source))
  );
}

function jsonNumber(token: string): boolean {
  const value = Number(token);
  if (
    !Number.isFinite(value) ||
    (Number.isInteger(value) && !Number.isSafeInteger(value))
  )
    return false;
  const canonical = (text: string): string => {
    const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text)!;
    const mantissa = (match[2]! + (match[3] ?? '')).replace(/^0+/, '');
    if (!mantissa) return '0';
    let end = mantissa.length;
    while (mantissa[end - 1] === '0') end--;
    const exponent =
      Number(match[4] ?? 0) - (match[3]?.length ?? 0) + mantissa.length - end;
    return `${match[1] === '-' ? '-' : ''}${mantissa.slice(0, end)}e${exponent}`;
  };
  return canonical(token) === canonical(String(value));
}

function distinctJsonKeys(text: string): boolean {
  const objects: (Set<string> | null)[] = [];
  const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\') i++;
        i++;
      }
      let next = i + 1;
      while (/\s/.test(text[next] ?? '')) next++;
      if (text[next] === ':' && objects.at(-1)) {
        const rawKey = JSON.parse(text.slice(start, i + 1)) as string;
        if (!asciiKey(rawKey)) return false;
        const key = rawKey.toLowerCase();
        const keys = objects.at(-1)!;
        if (keys.has(key)) return false;
        keys.add(key);
      }
    } else if (char === '-' || (char !== undefined && /[0-9]/.test(char))) {
      number.lastIndex = i;
      const token = number.exec(text)?.[0];
      if (!token || !jsonNumber(token)) return false;
      i += token.length - 1;
    } else if (char === '{' || char === '[') {
      if (objects.length >= maxDepth) return false;
      objects.push(char === '{' ? new Set() : null);
    } else if (char === '}' || char === ']') objects.pop();
  }
  return true;
}

function safeJson(value: unknown): boolean {
  if (typeof value === 'number')
    return (
      Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value))
    );
  if (Array.isArray(value)) return value.every(safeJson);
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value);
    return (
      entries.every(([key]) => asciiKey(key)) &&
      new Set(entries.map(([key]) => key.toLowerCase())).size ===
        entries.length &&
      entries.every(([, v]) => safeJson(v))
    );
  }
  return true;
}

// A sentinel is necessary: null is a valid expression value.
export const unresolved = Symbol('unresolved');
const partialKey = Symbol('partial');
export type PartialString = { [partialKey]: string };
export const isPartial = (value: unknown): value is PartialString =>
  value !== null && typeof value === 'object' && partialKey in value;
export const partialPrefix = (value: PartialString): string =>
  value[partialKey];
const partial = (prefix: string): PartialString => ({ [partialKey]: prefix });
type Scope = { inputs: unknown; matrix: unknown };

const knownTruthy = Symbol('knownTruthy');
const knownFalsy = Symbol('knownFalsy');
class Possibilities {
  constructor(readonly values: unknown[]) {}
}
export const possibleValues = (
  value: unknown,
): readonly unknown[] | undefined =>
  value instanceof Possibilities ? value.values : undefined;
const uncertainValue = (value: unknown): boolean =>
  value === unresolved ||
  value === knownTruthy ||
  value === knownFalsy ||
  value instanceof Possibilities;

function possibilities(values: unknown[]): unknown {
  const unique = [
    ...new Set(
      values.flatMap((value) =>
        value instanceof Possibilities ? value.values : [value],
      ),
    ),
  ];
  return unique.length > 16
    ? unresolved
    : unique.length === 1
      ? unique[0]
      : new Possibilities(unique);
}

/** Converts each possible value; the result is unresolved unless every conversion is certain. */
export function mapPossible(
  value: unknown,
  convert: (value: unknown) => unknown,
): unknown {
  if (!(value instanceof Possibilities)) return convert(value);
  const converted = value.values.map(convert);
  return converted.some(hasUnresolved) ? unresolved : possibilities(converted);
}

// Retain precision information until an operation actually needs the number as text.
class NumberWithUncertainText {
  constructor(readonly value: number) {}
}

const unwrapNumber = (value: unknown): unknown =>
  value instanceof NumberWithUncertainText ? value.value : value;

function truthiness(value: unknown): boolean | typeof unresolved {
  if (value instanceof Possibilities) {
    const truths = value.values.map(truthiness);
    return truths.every((v) => v === true)
      ? true
      : truths.every((v) => v === false)
        ? false
        : unresolved;
  }
  if (value === knownTruthy) return true;
  if (value === knownFalsy) return false;
  if (value === unresolved) return unresolved;
  if (isPartial(value)) return partialPrefix(value) ? true : unresolved;
  value = unwrapNumber(value);
  return (
    value !== null &&
    value !== false &&
    value !== 0 &&
    value !== '' &&
    !Number.isNaN(value)
  );
}

const decimalNumber = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const radixNumber = /^0(?:x[\da-fA-F]+|o[0-7]+)$/;

function parseNumber(text: string): number {
  const token = text.replace(
    /^[\p{Z}\x09-\x0d\x85]+|[\p{Z}\x09-\x0d\x85]+$/gu,
    '',
  );
  if (radixNumber.test(token)) {
    const value = Number(token);
    // The prefixed forms are signed 32-bit values written in two's complement.
    return value <= 0xffffffff ? value | 0 : NaN;
  }
  const decimal = token.replace(/\0+$/, '');
  if (decimalNumber.test(decimal)) return Number(decimal);
  if (/^[+-]?infinity$/i.test(token))
    return token.startsWith('-') ? -Infinity : Infinity;
  return token === '' ? 0 : NaN;
}

function numericValue(value: unknown): number | typeof unresolved {
  if (uncertainValue(value)) return unresolved;
  if (isPartial(value)) {
    const prefix = partialPrefix(value).toLowerCase();
    if (
      !/^[a-z]/.test(prefix) ||
      'infinity'.startsWith(prefix) ||
      parseNumber(prefix) === Infinity ||
      'nan'.startsWith(prefix)
    )
      return unresolved;
    return NaN;
  }
  value = unwrapNumber(value);
  if (value === null) return 0;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return value;
  return typeof value === 'string' ? parseNumber(value) : NaN;
}

function ordinalUpper(text: string): string {
  if (asciiKey(text)) return text.toUpperCase();
  return Array.from(text, (char) => {
    const upper = char.toUpperCase();
    // Ordinal casing uses single-code-point mappings and keeps ASCII distinct.
    if (asciiKey(upper)) return asciiKey(char) ? upper : char;
    if (Array.from(upper).length === 1) return upper;
    const code = char.codePointAt(0)!;
    // Greek lowercase letters with ypogegrammeni have single-code-point capitals.
    if (code >= 0x1f80 && code <= 0x1fa7 && (code & 8) === 0)
      return String.fromCodePoint(code + 8);
    return ({ ᾳ: 'ᾼ', ῃ: 'ῌ', ῳ: 'ῼ' } as Record<string, string>)[char] ?? char;
  }).join('');
}

const collection = (value: unknown): boolean =>
  value !== null && typeof value === 'object' && !isPartial(value);

function stringPrefix(value: unknown): string | undefined {
  if (isPartial(value)) return ordinalUpper(partialPrefix(value));
  return typeof value === 'string' ? ordinalUpper(value) : undefined;
}

function equal(left: unknown, right: unknown): boolean | typeof unresolved {
  if (uncertainValue(left) || uncertainValue(right)) return unresolved;
  left = unwrapNumber(left);
  right = unwrapNumber(right);
  if (typeof left === 'string' && typeof right === 'string')
    return ordinalUpper(left) === ordinalUpper(right);
  if (collection(left) || collection(right)) return left === right;
  const leftString = stringPrefix(left);
  const rightString = stringPrefix(right);
  if (leftString !== undefined && rightString !== undefined) {
    const compatible =
      (isPartial(left) && rightString.startsWith(leftString)) ||
      (isPartial(right) && leftString.startsWith(rightString));
    return compatible ? unresolved : false;
  }
  const a = numericValue(left);
  const b = numericValue(right);
  return a === unresolved || b === unresolved ? unresolved : a === b;
}

function ordered(
  left: unknown,
  right: unknown,
  op: string,
): boolean | typeof unresolved {
  if (uncertainValue(left) || uncertainValue(right)) return unresolved;
  if (op === '<=' || op === '>=') {
    if (equal(left, right) === true) return true;
  }
  left = unwrapNumber(left);
  right = unwrapNumber(right);
  if (collection(left) || collection(right)) return false;
  if (isPartial(left) || isPartial(right)) return unresolved;
  const less = op.startsWith('<');
  if (typeof left === 'string' && typeof right === 'string') {
    if (!asciiKey(left) || !asciiKey(right)) return unresolved;
    const a = left.toUpperCase();
    const b = right.toUpperCase();
    return less ? a < b : a > b;
  }
  const a = numericValue(left);
  const b = numericValue(right);
  if (a === unresolved || b === unresolved) return unresolved;
  return less ? a < b : a > b;
}

function numericLiteral(
  token: string,
  value: number,
): number | NumberWithUncertainText {
  if (
    !Number.isFinite(value) ||
    radixNumber.test(token) ||
    jsonNumber(token.replace(/\0+$/, ''))
  )
    return value;
  return new NumberWithUncertainText(value);
}

function primitiveText(value: unknown): string | typeof unresolved {
  if (value instanceof NumberWithUncertainText) return unresolved;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const magnitude = Math.abs(value);
    if (
      Object.is(value, -0) ||
      magnitude >= 1e15 ||
      (magnitude !== 0 && magnitude < 1e-4) ||
      Number(value.toPrecision(15)) !== value
    )
      return unresolved;
  }
  return value === null ? '' : String(value);
}

function property(value: unknown, key: unknown): unknown {
  if (
    uncertainValue(value) ||
    uncertainValue(key) ||
    isPartial(value) ||
    isPartial(key)
  )
    return unresolved;
  if (
    value instanceof NumberWithUncertainText ||
    value === null ||
    typeof value !== 'object'
  )
    return null;
  if (Array.isArray(value)) {
    const number = numericValue(key);
    if (number === unresolved) return unresolved;
    const index = Math.floor(number);
    return index >= 0 && index <= 0x7fffffff && index < value.length
      ? (value[index] ?? null)
      : null;
  }
  if (collection(unwrapNumber(key))) return null;
  const text = primitiveText(key);
  if (text === unresolved) return unresolved;
  const obj = value as Record<string, unknown>;
  const folded = ordinalUpper(text);
  const found = Object.keys(obj).find((k) => ordinalUpper(k) === folded);
  return found === undefined ? null : obj[found];
}

export function expression(
  source: string,
  scope: Scope,
  charge: (amount: number) => void = () => {},
): unknown {
  return unwrapNumber(evaluateExpression(source, scope, charge));
}

function evaluateExpression(
  source: string,
  scope: Scope,
  charge: (amount: number) => void,
): unknown {
  if (source.length > maxStringLength) return unresolved;
  const whitespace = /[\p{Z}\x09-\x0d\x85]*/uy;
  const lexer =
    /'(?:''|[^'])*'|[a-zA-Z_][\w-]*|==|!=|<=|>=|[!<>]|\|\||&&|[().,\[\]*]/y;
  const numberToken = /[^\p{Z}\x09-\x0d\x85()[\],!<>=&|]+/uy;
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    whitespace.lastIndex = cursor;
    whitespace.exec(source);
    cursor = whitespace.lastIndex;
    if (cursor === source.length) break;
    const char = source[cursor]!;
    const previous = parts.at(-1);
    const expectOperand =
      previous === undefined || /^(?:\(|\[|,|[!=<>]=?|&&|\|\|)$/.test(previous);
    if (/[+\-0-9]/.test(char) || (char === '.' && expectOperand)) {
      numberToken.lastIndex = cursor;
      const token = numberToken.exec(source)![0];
      if (Number.isNaN(parseNumber(token))) return unresolved;
      parts.push(token);
      cursor = numberToken.lastIndex;
    } else {
      lexer.lastIndex = cursor;
      const token = lexer.exec(source);
      if (!token) return unresolved;
      parts.push(token[0]);
      cursor = lexer.lastIndex;
    }
  }
  if (!parts.length) return unresolved;
  let depth = 0;
  for (const part of parts) {
    if (part === '(' || part === '[') {
      if (++depth > maxDepth) return unresolved;
    } else if (part === ')' || part === ']') depth--;
  }
  let pos = 0;
  let invalid = false;
  const peek = () => parts[pos];
  const take = (s: string) => (peek() === s ? (pos++, true) : false);
  const primary = (evaluate: boolean): unknown => {
    const token = parts[pos++];
    if (!token) {
      invalid = true;
      return unresolved;
    }
    let value: unknown;
    let canIndex = false;
    if (token === '(') {
      value = or(evaluate);
      if (!take(')')) invalid = true;
      canIndex = true;
    } else if (token.startsWith("'"))
      value = token.slice(1, -1).replace(/''/g, "'");
    else if (/^[+-]?(?:\d|\.)/.test(token) || /^[+-]Infinity$/i.test(token))
      value = numericLiteral(token, parseNumber(token));
    else if (token === 'true') value = true;
    else if (token === 'false') value = false;
    else if (token === 'null') value = null;
    else if (token === 'Infinity') value = Infinity;
    else if (token === 'NaN') value = NaN;
    else if (/^[a-z_]/i.test(token)) {
      canIndex = true;
      const name = token.toLowerCase();
      if (take('(')) {
        const args: unknown[] = [];
        if (peek() !== ')') {
          args.push(or(evaluate));
          while (take(',')) args.push(or(evaluate));
        }
        if (!take(')')) invalid = true;
        const arg = args[0];
        if (
          !evaluate ||
          name !== 'fromjson' ||
          args.length !== 1 ||
          typeof arg !== 'string'
        )
          value = unresolved;
        else if (arg.length > maxStringLength) value = unresolved;
        else {
          charge(arg.length);
          try {
            value = distinctJsonKeys(arg)
              ? (JSON.parse(arg) as unknown)
              : unresolved;
            if (value !== unresolved && !safeJson(value)) value = unresolved;
          } catch {
            value = unresolved;
          }
        }
      } else if (name === 'inputs' || name === 'matrix') value = scope[name];
      else value = unresolved;
    } else {
      invalid = true;
      return unresolved;
    }
    while (canIndex && (peek() === '.' || peek() === '[')) {
      if (take('.')) {
        const key = parts[pos++];
        if (key === '*') {
          value = unresolved;
          continue;
        }
        if (!key || !/^[a-z_][\w-]*$/i.test(key)) {
          invalid = true;
          return unresolved;
        }
        value = evaluate ? property(value, key) : unresolved;
      } else {
        pos++;
        const key = take('*') ? unresolved : or(evaluate);
        if (!take(']')) invalid = true;
        value = evaluate ? property(value, key) : unresolved;
      }
    }
    return value;
  };
  const unary = (evaluate: boolean): unknown => {
    let negations = 0;
    while (take('!')) negations++;
    let value = primary(evaluate);
    while (negations--) {
      const truth = truthiness(value);
      value = truth === unresolved ? unresolved : !truth;
    }
    return value;
  };
  const relational = (evaluate: boolean): unknown => {
    let value = unary(evaluate);
    while (['<', '>', '<=', '>='].includes(peek() ?? '')) {
      const op = parts[pos++];
      const rhs = unary(evaluate);
      value = ordered(value, rhs, op!);
    }
    return value;
  };
  const equality = (evaluate: boolean): unknown => {
    let value = relational(evaluate);
    while (peek() === '==' || peek() === '!=') {
      const op = parts[pos++];
      const result = equal(value, relational(evaluate));
      value =
        result === unresolved ? unresolved : op === '==' ? result : !result;
    }
    return value;
  };
  const logical = (
    operand: (evaluate: boolean) => unknown,
    operator: string,
    stop: boolean,
    marker: symbol,
    evaluate: boolean,
  ): unknown => {
    let value = operand(evaluate);
    while (take(operator)) {
      const truth = truthiness(value);
      const rhs = operand(evaluate && truth !== stop);
      if (!evaluate || truth === stop) continue;
      const branches = value instanceof Possibilities ? value.values : [value];
      value = possibilities(
        branches.flatMap((branch) => {
          const branchTruth = truthiness(branch);
          if (branchTruth === stop) return [branch];
          if (branchTruth !== unresolved) return [rhs];
          return [marker, rhs];
        }),
      );
    }
    return value;
  };
  const and = (evaluate: boolean): unknown =>
    logical(equality, '&&', false, knownFalsy, evaluate);
  const or = (evaluate: boolean): unknown =>
    logical(and, '||', true, knownTruthy, evaluate);
  const result = or(true);
  if (invalid || pos !== parts.length) return unresolved;
  if (result instanceof Possibilities)
    return result.values.some(
      (value) =>
        hasUnresolved(value) || value instanceof NumberWithUncertainText,
    )
      ? unresolved
      : result;
  return uncertainValue(result) ? unresolved : result;
}

export function resolve(
  value: unknown,
  scope: Scope,
  preserve = false,
  charge: (amount: number) => void = () => {},
  depth = 0,
): unknown {
  if (depth > maxDepth) return unresolved;
  charge(1);
  if (typeof value === 'string') {
    if (value.length > maxStringLength) throw new Error('string limit');
    charge(value.length);
    const matches: { start: number; end: number; body: string }[] = [];
    let cursor = 0;
    while (cursor < value.length) {
      const start = value.indexOf('${{', cursor);
      if (start < 0) break;
      let quoted = false;
      let end = start + 3;
      for (; end < value.length; end++) {
        if (value[end] === "'") {
          if (quoted && value[end + 1] === "'") {
            end++;
            continue;
          }
          quoted = !quoted;
        } else if (!quoted && value[end] === '}' && value[end + 1] === '}')
          break;
      }
      if (end >= value.length)
        return preserve
          ? value
          : start && !matches.length
            ? partial(value.slice(0, start))
            : unresolved;
      matches.push({ start, end: end + 2, body: value.slice(start + 3, end) });
      cursor = end + 2;
    }
    if (!matches.length) return value;
    if (
      matches.length === 1 &&
      matches[0]!.start === 0 &&
      matches[0]!.end === value.length
    ) {
      const result = expression(matches[0]!.body, scope, charge);
      if (typeof result === 'string') {
        if (result.length > maxStringLength) return unresolved;
        charge(result.length);
      }
      return result === unresolved && preserve ? value : result;
    }
    let result = '';
    let previous = 0;
    for (const match of matches) {
      const part = evaluateExpression(match.body, scope, charge);
      const expanded =
        part === unresolved || isPartial(part) || collection(unwrapNumber(part))
          ? unresolved
          : primitiveText(part);
      if (expanded === unresolved) {
        if (preserve) return value;
        const prefix =
          result +
          value.slice(previous, match.start) +
          (isPartial(part) ? partialPrefix(part) : '');
        if (prefix.length > maxStringLength) return unresolved;
        charge(prefix.length);
        return partial(prefix);
      }
      const literalLength = match.start - previous;
      if (result.length + literalLength + expanded.length > maxStringLength)
        return unresolved;
      charge(literalLength + expanded.length);
      result += value.slice(previous, match.start) + expanded;
      previous = match.end;
    }
    if (result.length + value.length - previous > maxStringLength)
      return unresolved;
    charge(value.length - previous);
    result += value.slice(previous);
    return result.includes('${{') ? (preserve ? result : unresolved) : result;
  }
  if (Array.isArray(value))
    return value.map((v) => resolve(v, scope, preserve, charge, depth + 1));
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => {
        if (k.length > maxStringLength) throw new Error('string limit');
        charge(k.length);
        return [k, resolve(v, scope, preserve, charge, depth + 1)];
      }),
    );
  return value;
}

export function hasUnresolved(value: unknown): boolean {
  return (
    uncertainValue(value) ||
    isPartial(value) ||
    (Array.isArray(value) && value.some(hasUnresolved)) ||
    (value !== null &&
      typeof value === 'object' &&
      Object.values(value).some(hasUnresolved))
  );
}
