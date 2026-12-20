import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isOverflowActive,
  route,
  summarizeUsage,
  type RouterDeps,
} from '../src/overflow.js';

const body = (items: object[]) => ({ usageItems: items });
const minutes = {
  product: 'actions',
  unitType: 'Minutes',
  grossQuantity: 40000,
  grossAmount: 250,
  netAmount: 0,
};

test('summarizes only Actions usage', () => {
  const items = [
    minutes,
    { ...minutes, grossQuantity: 5000, grossAmount: 40 },
    { product: 'copilot', grossAmount: 99, netAmount: 5 },
    {
      product: 'actions',
      unitType: 'GigabyteHours',
      grossQuantity: 9,
      grossAmount: 1,
      netAmount: 0,
    },
  ];
  assert.deepEqual(summarizeUsage(body(items), 'usd'), {
    used: 291,
    netAmount: 0,
  });
  assert.deepEqual(summarizeUsage(body(items), 'minutes'), {
    used: 45000,
    netAmount: 0,
  });
  assert.throws(() => summarizeUsage({}, 'usd'), /usageItems/);
});

test('active at the allowance or when anything is billed', () => {
  assert.equal(isOverflowActive({ used: 299.99, netAmount: 0 }, 300), false);
  assert.equal(isOverflowActive({ used: 300, netAmount: 0 }, 300), true);
  assert.equal(isOverflowActive({ used: 10, netAmount: 0.01 }, 300), true);
});

function setup(
  options: {
    usage?: object;
    variable?: string | 'missing';
    billingStatus?: number;
    writeStatus?: number;
    dryRun?: boolean;
  } = {},
) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const logs: string[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    calls.push({
      method,
      path: u.pathname + u.search,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (u.pathname.includes('/billing/'))
      return options.billingStatus
        ? new Response(null, { status: options.billingStatus })
        : Response.json(options.usage ?? body([minutes]));
    if (method === 'GET')
      return options.variable === 'missing' || options.variable === undefined
        ? new Response(null, { status: 404 })
        : Response.json({ value: options.variable });
    return new Response(null, { status: options.writeStatus ?? 200 });
  }) as unknown as typeof fetch;
  const deps: RouterDeps = {
    fetch: fetcher,
    apiUrl: 'https://api.example.test',
    token: 't',
    owner: 'acme',
    allowance: 300,
    unit: 'usd',
    variable: 'CI_OVERFLOW_ACTIVE',
    dryRun: !!options.dryRun,
    now: new Date('2026-12-16T10:00:00Z'),
    log: (line) => logs.push(line),
  };
  return { calls, logs, deps };
}

test('creates the variable when missing and queries the current month', async () => {
  const s = setup({
    usage: body([{ ...minutes, grossAmount: 320, netAmount: 1 }]),
  });
  const result = await route(s.deps);
  assert.equal(result.active, true);
  assert.match(
    s.calls[0]!.path,
    /^\/organizations\/acme\/settings\/billing\/usage\/summary\?year=2026&month=12&product=actions$/,
  );
  assert.deepEqual(s.calls.at(-1), {
    method: 'POST',
    path: '/orgs/acme/actions/variables',
    body: { name: 'CI_OVERFLOW_ACTIVE', value: 'true', visibility: 'private' },
  });
});

test('resets to false in a new month by patching', async () => {
  const s = setup({ usage: body([]), variable: 'true' });
  assert.equal((await route(s.deps)).active, false);
  assert.deepEqual(s.calls.at(-1), {
    method: 'PATCH',
    path: '/orgs/acme/actions/variables/CI_OVERFLOW_ACTIVE',
    body: { value: 'false' },
  });
});

test('does not write when unchanged or on a dry run', async () => {
  const same = setup({ variable: 'false' });
  assert.equal((await route(same.deps)).changed, false);
  assert.ok(same.calls.every((c) => c.method === 'GET'));
  const dry = setup({
    usage: body([{ ...minutes, grossAmount: 400 }]),
    variable: 'false',
    dryRun: true,
  });
  await route(dry.deps);
  assert.ok(dry.calls.every((c) => c.method === 'GET'));
});

test('fails safe: a billing failure writes nothing', async () => {
  const s = setup({ billingStatus: 403, variable: 'true' });
  await assert.rejects(route(s.deps), /HTTP 403/);
  assert.equal(s.calls.length, 1);
  const malformed = setup({ usage: { nope: 1 } });
  await assert.rejects(route(malformed.deps), /usageItems/);
  assert.ok(malformed.calls.every((c) => c.method === 'GET'));
});

test('a failed write is an error', async () => {
  await assert.rejects(
    route(
      setup({
        usage: body([{ ...minutes, grossAmount: 400 }]),
        writeStatus: 403,
      }).deps,
    ),
    /Variables: write/,
  );
});
