function distinctJsonKeys(text: string): boolean {
  const objects: (Set<string> | null)[] = [];
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') { if (text[i] === '\\') i++; i++; }
      let next = i + 1;
      while (/\s/.test(text[next] ?? '')) next++;
      if (text[next] === ':' && objects.at(-1)) {
        const key = (JSON.parse(text.slice(start, i + 1)) as string).toLowerCase();
        const keys = objects.at(-1)!;
        if (keys.has(key)) return false;
        keys.add(key);
      }
    } else if (char === '-' || char !== undefined && /[0-9]/.test(char)) {
      const token = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i))?.[0];
      if (!token || !/^-?(?:0|[1-9]\d*)$/.test(token) || !Number.isSafeInteger(Number(token))) return false;
      i += token.length - 1;
    } else if (char === '{') objects.push(new Set());
    else if (char === '[') objects.push(null);
    else if (char === '}' || char === ']') objects.pop();
  }
  return true;
}

function safeJson(value: unknown): boolean {
  if (typeof value === 'number') return Number.isSafeInteger(value);
  if (Array.isArray(value)) return value.every(safeJson);
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value);
    return new Set(entries.map(([key]) => key.toLowerCase())).size === entries.length && entries.every(([, v]) => safeJson(v));
  }
  return true;
}

// A sentinel is necessary: null is a valid expression value.
export const unresolved = Symbol('unresolved');
type Scope = { inputs: unknown; matrix: unknown };

export function expression(source: string, scope: Scope): unknown {
  const lexer = /\s*(?:'((?:''|[^'])*)'|(-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)|([a-z_][\w-]*)|(\|\||&&|[().,\[\]]))/giy;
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
    const found = Object.keys(obj).find(k => k.toLowerCase() === String(key).toLowerCase());
    return found === undefined ? null : obj[found];
  };
  const primary = (): unknown => {
    const token = parts[pos++];
    if (!token) { invalid = true; return unresolved; }
    let value: unknown;
    if (token === '(') { value = or(); if (!take(')')) invalid = true; }
    else if (token.startsWith("'")) value = token.slice(1, -1).replace(/''/g, "'");
    else if (/^-?(?:\d|\.)/.test(token)) value = /^-?(?:0|[1-9]\d*)$/.test(token) && Number.isSafeInteger(Number(token)) ? Number(token) : unresolved;
    else if (/^[a-z_]/i.test(token)) {
      const name = token.toLowerCase();
      if (take('(')) {
        const args: unknown[] = [];
        if (peek() !== ')') {
          args.push(or());
          while (take(',')) args.push(or());
        }
        if (!take(')')) invalid = true;
        const arg = args[0];
        if (name !== 'fromjson' || args.length !== 1 || typeof arg !== 'string') value = unresolved;
        else { try { value = JSON.parse(arg) as unknown; if (!safeJson(value) || !distinctJsonKeys(arg)) value = unresolved; } catch { value = unresolved; } }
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
        value = property(value, key);
      } else {
        pos++;
        const key = or();
        if (!take(']')) invalid = true;
        value = property(value, key);
      }
    }
    return value;
  };
  const truthy = (v: unknown) => v !== false && v !== 0 && v !== '' && v !== null;
  const and = (): unknown => { let v = primary(); while (take('&&')) { const rhs = primary(); if (v !== unresolved && truthy(v)) v = rhs; } return v; };
  const or = (): unknown => { let v = and(); while (take('||')) { const rhs = and(); if (v !== unresolved && !truthy(v)) v = rhs; } return v; };
  const result = or();
  return invalid || pos !== parts.length ? unresolved : result;
}

export function resolve(value: unknown, scope: Scope, preserve = false, charge: (amount: number) => void = () => {}): unknown {
  if (typeof value === 'string') {
    if (value.includes('${{')) charge(value.length);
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
      const result = expression(matches[0]!.body, scope);
      return result === unresolved && preserve ? value : result;
    }
    let result = '';
    let previous = 0;
    for (const match of matches) {
      const part = expression(match.body, scope);
      if (part === unresolved || typeof part === 'object' && part !== null || typeof part === 'number') return preserve ? value : unresolved;
      result += value.slice(previous, match.start) + (part === null ? '' : String(part));
      previous = match.end;
    }
    result += value.slice(previous);
    return result.includes('${{') ? (preserve ? result : unresolved) : result;
  }
  if (Array.isArray(value)) return value.map(v => resolve(v, scope, preserve, charge));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v, scope, preserve, charge)]));
  return value;
}

export function hasUnresolved(value: unknown): boolean {
  return value === unresolved || Array.isArray(value) && value.some(hasUnresolved) || value !== null && typeof value === 'object' && Object.values(value).some(hasUnresolved);
}
