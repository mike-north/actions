const maxStringLength = 65536;
const maxDepth = 100;
export const asciiKey = (key: string): boolean => /^[\x00-\x7f]*$/.test(key);

function jsonNumber(token: string): boolean {
  const value = Number(token);
  if (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value)) return false;
  const canonical = (text: string): string => {
    const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(text)!;
    const digits = (match[2]! + (match[3] ?? '')).replace(/^0+/, '').replace(/0+$/, '');
    if (!digits) return '0';
    const trailing = (match[2]! + (match[3] ?? '')).match(/0*$/)![0].length;
    return `${match[1]}${digits}e${Number(match[4] ?? 0) - (match[3]?.length ?? 0) + trailing}`;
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
      while (i < text.length && text[i] !== '"') { if (text[i] === '\\') i++; i++; }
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
    } else if (char === '-' || char !== undefined && /[0-9]/.test(char)) {
      number.lastIndex = i;
      const token = number.exec(text)?.[0];
      if (!token || !jsonNumber(token)) return false;
      i += token.length - 1;
    } else if (char === '{' || char === '[') {
      if (objects.length >= maxDepth) return false;
      objects.push(char === '{' ? new Set() : null);
    }
    else if (char === '}' || char === ']') objects.pop();
  }
  return true;
}

function safeJson(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
  if (Array.isArray(value)) return value.every(safeJson);
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value);
    return entries.every(([key]) => asciiKey(key)) && new Set(entries.map(([key]) => key.toLowerCase())).size === entries.length && entries.every(([, v]) => safeJson(v));
  }
  return true;
}

// A sentinel is necessary: null is a valid expression value.
export const unresolved = Symbol('unresolved');
type Scope = { inputs: unknown; matrix: unknown };

function numericLiteral(token: string): unknown {
  if (/e/i.test(token)) {
    const value = Number(token);
    if (!jsonNumber(token) || !Number.isFinite(value)) return unresolved;
    if (Number.isSafeInteger(value)) return value;
    const expanded = value.toString();
    return /e/i.test(expanded) ? unresolved : numericLiteral(expanded);
  }
  if (/^-?(?:0|[1-9]\d*)$/.test(token)) return Number.isSafeInteger(Number(token)) ? Number(token) : unresolved;
  const decimal = /^-?(?:\d+)?\.(\d+)$/.exec(token);
  if (!decimal || decimal[1]!.length > 15) return unresolved;
  const numerator = Number(token.replace('.', ''));
  if (!Number.isSafeInteger(numerator)) return unresolved;
  let reduced = Math.abs(numerator);
  for (let i = 0; i < decimal[1]!.length; i++) {
    if (reduced % 5 !== 0) return unresolved;
    reduced /= 5;
  }
  return Number(token);
}

export function expression(source: string, scope: Scope, charge: (amount: number) => void = () => {}): unknown {
  if (source.length > maxStringLength) return unresolved;
  const lexer = /\s*(?:'((?:''|[^'])*)'|(-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)|([a-z_][\w-]*)|(==|\|\||&&|[().,\[\]]))/giy;
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    lexer.lastIndex = cursor;
    const token = lexer.exec(source);
    if (!token) {
      if (/^\s*$/.test(source.slice(cursor))) break;
      return unresolved;
    }
    parts.push(token[0].trim());
    cursor = lexer.lastIndex;
  }
  if (!parts.length) return unresolved;
  let depth = 0;
  for (const part of parts) {
    if (part === '(' || part === '[') { if (++depth > maxDepth) return unresolved; }
    else if (part === ')' || part === ']') depth--;
  }
  let pos = 0;
  let invalid = false;
  const peek = () => parts[pos];
  const take = (s: string) => peek() === s ? (pos++, true) : false;
  const property = (value: unknown, key: unknown): unknown => {
    if (value === unresolved || typeof key !== 'string' && typeof key !== 'number' || value === null || typeof value !== 'object') return unresolved;
    if (Array.isArray(value)) {
      if (typeof key !== 'number' || !Number.isInteger(key) || key < 0 || key >= value.length) return unresolved;
      return value[key];
    }
    const obj = value as Record<string, unknown>;
    if (!asciiKey(String(key)) || Object.keys(obj).some(k => !asciiKey(k))) return unresolved;
    const found = Object.keys(obj).find(k => k.toLowerCase() === String(key).toLowerCase());
    return found === undefined ? null : obj[found];
  };
  const primary = (evaluate: boolean): unknown => {
    const token = parts[pos++];
    if (!token) { invalid = true; return unresolved; }
    let value: unknown;
    if (token === '(') { value = or(evaluate); if (!take(')')) invalid = true; }
    else if (token.startsWith("'")) value = token.slice(1, -1).replace(/''/g, "'");
    else if (/^-?(?:\d|\.)/.test(token)) value = numericLiteral(token);
    else if (/^[a-z_]/i.test(token)) {
      const name = token.toLowerCase();
      if (take('(')) {
        const args: unknown[] = [];
        if (peek() !== ')') {
          args.push(or(evaluate));
          while (take(',')) args.push(or(evaluate));
        }
        if (!take(')')) invalid = true;
        const arg = args[0];
        if (evaluate && name === 'format' && typeof arg === 'string' && args.slice(1).every(v => typeof v === 'string') && /^(?:[^{}]|\{\d+\})*$/.test(arg)) {
          value = arg.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index) + 1] ?? ''));
          if ((value as string).length > maxStringLength || /\{\d+\}/.test(value as string) || [...arg.matchAll(/\{(\d+)\}/g)].some(match => Number(match[1]) + 1 >= args.length)) value = unresolved;
        }
        else if (!evaluate || name !== 'fromjson' || args.length !== 1 || typeof arg !== 'string') value = unresolved;
        else if (arg.length > maxStringLength) value = unresolved;
        else {
          charge(arg.length);
          try { value = distinctJsonKeys(arg) ? JSON.parse(arg) as unknown : unresolved; if (value !== unresolved && !safeJson(value)) value = unresolved; } catch { value = unresolved; }
        }
      } else if (name === 'true') value = true;
      else if (name === 'false') value = false;
      else if (name === 'null') value = null;
      else if (name === 'inputs' || name === 'matrix') value = scope[name];
      else value = unresolved;
    } else { invalid = true; return unresolved; }
    while (peek() === '.' || peek() === '[') {
      if (take('.')) {
        const key = parts[pos++];
        if (!key || !/^[a-z_][\w-]*$/i.test(key)) { invalid = true; return unresolved; }
        value = evaluate ? property(value, key) : unresolved;
      } else {
        pos++;
        const key = or(evaluate);
        if (!take(']')) invalid = true;
        value = evaluate ? property(value, key) : unresolved;
      }
    }
    return value;
  };
  const truthy = (v: unknown) => v !== false && v !== 0 && v !== '' && v !== null;
  const equality = (evaluate: boolean): unknown => { let v = primary(evaluate); while (take('==')) { const rhs = primary(evaluate); v = typeof v === 'string' && typeof rhs === 'string' ? v.toLowerCase() === rhs.toLowerCase() : unresolved; } return v; };
  const and = (evaluate: boolean): unknown => { let v = equality(evaluate); while (take('&&')) { const selected = evaluate && v !== unresolved && truthy(v); const rhs = equality(selected); if (selected) v = rhs; } return v; };
  const or = (evaluate: boolean): unknown => { let v = and(evaluate); while (take('||')) { const selected = evaluate && v !== unresolved && !truthy(v); const rhs = and(selected); if (selected) v = rhs; } return v; };
  const result = or(true);
  return invalid || pos !== parts.length ? unresolved : result;
}

export function resolve(value: unknown, scope: Scope, preserve = false, charge: (amount: number) => void = () => {}, depth = 0): unknown {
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
          if (quoted && value[end + 1] === "'") { end++; continue; }
          quoted = !quoted;
        } else if (!quoted && value[end] === '}' && value[end + 1] === '}') break;
      }
      if (end >= value.length) return preserve ? value : unresolved;
      matches.push({ start, end: end + 2, body: value.slice(start + 3, end) });
      cursor = end + 2;
    }
    if (!matches.length) return value;
    if (matches.length === 1 && matches[0]!.start === 0 && matches[0]!.end === value.length) {
      const result = expression(matches[0]!.body, scope, charge);
      if (typeof result === 'string') { if (result.length > maxStringLength) return unresolved; charge(result.length); }
      return result === unresolved && preserve ? value : result;
    }
    let result = '';
    let previous = 0;
    for (const match of matches) {
      const part = expression(match.body, scope, charge);
      if (part === unresolved || typeof part === 'object' && part !== null || typeof part === 'number' && (!Number.isFinite(part) || Math.abs(part) >= 1e15 || Object.is(part, -0))) return preserve ? value : unresolved;
      const literalLength = match.start - previous;
      const expanded = part === null ? '' : String(part);
      if (result.length + literalLength + expanded.length > maxStringLength) return unresolved;
      charge(literalLength + expanded.length);
      result += value.slice(previous, match.start) + expanded;
      previous = match.end;
    }
    if (result.length + value.length - previous > maxStringLength) return unresolved;
    charge(value.length - previous);
    result += value.slice(previous);
    return result.includes('${{') ? (preserve ? result : unresolved) : result;
  }
  if (Array.isArray(value)) return value.map(v => resolve(v, scope, preserve, charge, depth + 1));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => {
    if (k.length > maxStringLength) throw new Error('string limit');
    charge(k.length);
    return [k, resolve(v, scope, preserve, charge, depth + 1)];
  }));
  return value;
}

export function hasUnresolved(value: unknown): boolean {
  return value === unresolved || Array.isArray(value) && value.some(hasUnresolved) || value !== null && typeof value === 'object' && Object.values(value).some(hasUnresolved);
}
