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
    else if (/^-?(?:\d|\.)/.test(token)) value = Number(token);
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
        else { try { value = JSON.parse(arg) as unknown; } catch { value = unresolved; } }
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
    const pattern = /\$\{\{([\s\S]*?)\}\}/g;
    const matches = [...value.matchAll(pattern)];
    if (!matches.length) return value.includes('${{') ? (preserve ? value : unresolved) : value;
    if (matches.length === 1 && matches[0]![0] === value) {
      const result = expression(matches[0]![1]!, scope);
      return result === unresolved && preserve ? value : result;
    }
    let failed = false;
    const result = value.replace(pattern, (original, body: string) => {
      const part = expression(body, scope);
      if (part === unresolved || typeof part === 'object' && part !== null) { failed = true; return original; }
      return part === null ? '' : String(part);
    });
    return failed || result.includes('${{') ? (preserve ? result : unresolved) : result;
  }
  if (Array.isArray(value)) return value.map(v => resolve(v, scope, preserve, charge));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v, scope, preserve, charge)]));
  return value;
}

export function hasUnresolved(value: unknown): boolean {
  return value === unresolved || Array.isArray(value) && value.some(hasUnresolved) || value !== null && typeof value === 'object' && Object.values(value).some(hasUnresolved);
}
