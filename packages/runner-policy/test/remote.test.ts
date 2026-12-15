import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lint, createGitHubReader, formatAnnotations, type RemoteRequest } from '../src/index.js';

const main = '.github/workflows/main.yml';
const call = 'Acme/Repo/.github/workflows/a.yml@feature/x';
const reusable = (runner: string) => `on: workflow_call\njobs:\n  test:\n    runs-on: ${runner}\n`;
const entry = (uses = call) => `on: push\njobs:\n  call:\n    uses: ${uses}\n`;

test('remote calls preserve identity, inputs, source, and visibility', async () => {
  for (const visibility of ['public', 'private'] as const) for (const prefix of ['./', '$/']) {
    const requested: RemoteRequest[] = [];
    const result = await lint({ visibility, entryFiles: [main], readFile: async path => path === main ? entry() : reusable('ubuntu-latest'), readRemote: async request => {
      requested.push(request);
      return { status: 'found', text: request.path.endsWith('/a.yml') ? `on: workflow_call\njobs:\n  child:\n    uses: ${prefix}.github/workflows/b.yml\n    with: {runner: ${visibility === 'public' ? 'self-hosted' : 'ubuntu-latest'}}\n` : `on:\n  workflow_call:\n    inputs:\n      runner: {type: string}\njobs:\n  test:\n    runs-on: \${{ inputs.runner }}\n` };
    } });
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0]?.file, 'Acme/Repo/.github/workflows/b.yml@feature/x');
    assert.deepEqual(result.violations[0]?.source, { file: main, line: 4 });
    assert.equal(requested[1]?.owner, 'Acme');
    assert.equal(requested[1]?.ref, 'feature/x');
  }
});

test('deduplication, cycles, unavailable and exceptions', async () => {
  let requests = 0;
  const text = `on: push\njobs:\n  one: {uses: ${call}}\n  two: {uses: ${call}}\n`;
  const run = (extra: Partial<Parameters<typeof lint>[0]> = {}) => lint({ visibility: 'public', entryFiles: [main], readFile: async () => text, readRemote: async () => { requests++; return { status: 'unavailable' }; }, ...extra });
  const missing = await run();
  assert.equal(requests, 1);
  assert.equal(missing.violations.length, 2);
  const allowed = await run({ allowUnresolved: ['main.yml:one'], unavailable: 'warn' });
  assert.equal(allowed.violations.length, 0);
  assert.ok(allowed.warnings.some(f => f.message.includes('allowed')));
  const cycle = await run({ readRemote: async () => ({ status: 'found', text: entry('acme/repo/.github/workflows/a.yml@feature/x').replace('on: push', 'on: workflow_call') }), allowUnresolved: ['main.yml:one'] });
  assert.ok(cycle.violations.some(f => /cycle/.test(f.message)));
  assert.ok(cycle.warnings.some(f => f.reason === 'stale-exception'));
  await assert.rejects(run({ allowUnresolved: ['bad'] }), /Malformed/);
});

test('exceptions do not excuse concrete wrong runners and pins cover steps and call-only files', async () => {
  const workflow = `on: push\njobs:\n  test:\n    strategy:\n      matrix:\n        runner: [self-hosted, "\${{ vars.runner }}"]\n    runs-on: \${{ matrix.runner }}\n    steps:\n      - uses: actions/checkout@v4\n`;
  const result = await lint({ visibility: 'public', entryFiles: [main], readFile: async () => workflow, allowUnresolved: ['main.yml:test'], requireShaPins: 'error' });
  assert.ok(result.violations.some(f => f.runsOn === 'self-hosted'));
  assert.ok(result.warnings.some(f => f.reason === 'unresolved-runner'));
  assert.ok(result.violations.some(f => f.reason === 'sha-pin' && f.line === 9));
  const only = await lint({ visibility: 'public', entryFiles: [main], readFile: async () => 'on: workflow_call\njobs:\n  call:\n    uses: a/b/.github/workflows/a.yml@main\n' });
  assert.ok(only.warnings.some(f => f.reason === 'sha-pin'));
});

test('annotations escape commands and properties', () => {
  const lines = formatAnnotations({ jobs: [], violations: [{ file: 'remote', line: 1, source: { file: 'x,%\n::error::bad', line: 2 }, reason: 'invalid', chain: [], runsOn: null, class: 'unknown', message: 'bad%\r\n::error::injected' }], warnings: [] });
  assert.deepEqual(lines, ['::error file=x%2C%25%0A%3A%3Aerror%3A%3Abad,line=2,title=Runner policy::bad%25%0D%0A::error::injected']);
});

test('reader encodes, follows redirects without leaking credentials, and classifies responses', async () => {
  const calls: { url: string; auth: string | null }[] = [];
  const reader = createGitHubReader({ token: 'secret', fetch: async (input, init) => {
    calls.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') });
    return calls.length === 1 ? new Response(null, { status: 302, headers: { location: 'https://other.example/file' } }) : new Response('ok');
  } });
  assert.deepEqual(await reader({ owner: 'a', repo: 'b', path: '.github/workflows/a b.yml', ref: 'feature/x' }), { status: 'found', text: 'ok' });
  assert.match(calls[0]!.url, /a%20b.yml\?ref=feature%2Fx/);
  assert.equal(calls[0]?.auth, 'Bearer secret');
  assert.equal(calls[1]?.auth, null);
  for (const [status, headers, expected] of [[404, {}, 'not-found'], [403, {}, 'not-found'], [403, { 'x-ratelimit-remaining': '0' }, 'unavailable'], [429, {}, 'unavailable'], [500, {}, 'unavailable']] as const) {
    const read = createGitHubReader({ fetch: async () => new Response(null, { status, headers }) });
    assert.equal((await read({ owner: 'a', repo: 'b', path: 'x', ref: 'x' })).status, expected);
  }
  assert.throws(() => createGitHubReader({ apiUrl: 'http://example.com' }), /HTTPS/);
});

test('reader bounds response body and timeout', async () => {
  const request = { owner: 'a', repo: 'b', path: 'x', ref: 'x' };
  const large = createGitHubReader({ fetch: async () => new Response(new Uint8Array(2000001)) });
  assert.equal((await large(request)).status, 'too-large');
  const declaredLarge = createGitHubReader({ fetch: async () => new Response('x', { headers: { 'content-length': '2000001' } }) });
  assert.equal((await declaredLarge(request)).status, 'too-large');
  const slow = createGitHubReader({ timeoutMs: 10, fetch: async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) })) });
  assert.equal((await slow(request)).status, 'unavailable');
});

test('unresolved runner collections can be excused without excusing literal unknown labels', async () => {
  for (const runner of ['["${{ vars.RUNNER }}"]', '[linux, "${{ vars.X }}"]', '{group: "${{ vars.GROUP }}", labels: [linux]}']) {
    const result = await lint({ visibility: 'public', entryFiles: [main], readFile: async () => `on: push\njobs:\n  call: {runs-on: ${runner}}\n`, allowUnresolved: ['main.yml:call'] });
    assert.equal(result.violations.length, 0, runner);
    assert.equal(result.warnings[0]?.reason, 'unresolved-runner', runner);
  }
  const literal = await lint({ visibility: 'public', entryFiles: [main], readFile: async () => 'on: push\njobs:\n  call: {runs-on: [linux, custom]}\n', allowUnresolved: ['main.yml:call'] });
  assert.equal(literal.violations[0]?.reason, 'runner');
});

test('remote size limits remain violations with both exception settings', async () => {
  for (const response of [{ status: 'too-large' } as const, { status: 'found', text: 'x'.repeat(2000001) } as const]) {
    const result = await lint({ visibility: 'public', entryFiles: [main], readFile: async () => entry(), readRemote: async () => response, unavailable: 'warn', allowUnresolved: ['main.yml:call'], requireShaPins: 'off' });
    assert.equal(result.violations[0]?.reason, 'remote-limit');
    assert.match(result.violations[0]!.message, /size limit/);
    assert.ok(result.warnings.some(f => f.reason === 'stale-exception'));
  }
});

test('only unresolved expressions and inaccessible remote files are excused', async () => {
  const opts = { visibility: 'public' as const, entryFiles: [main], allowUnresolved: ['main.yml:call'] };
  const run = (text: string, readRemote?: Parameters<typeof lint>[0]['readRemote']) => lint({ ...opts, readFile: async () => text, readRemote, requireShaPins: 'off' });
  const unknown = await run('on: push\njobs:\n  call: {runs-on: strange-runner}\n');
  assert.equal(unknown.violations[0]?.reason, 'runner');
  const unresolved = await run('on: push\njobs:\n  call: {runs-on: "${{ vars.runner }}"}\n');
  assert.equal(unresolved.warnings[0]?.reason, 'unresolved-runner');
  const invalid = await run('on: push\njobs:\n  call: {uses: "bad/ref"}\n');
  assert.equal(invalid.violations[0]?.reason, 'invalid');
  const unreadable = await run(entry(), async () => ({ status: 'not-found' }));
  assert.match(unreadable.warnings[0]!.message, /contents read.*allowed/);
  const input = await run(`${entry()}    with: \${{ vars.inputs }}\n`, async () => ({ status: 'found', text: reusable('ubuntu-latest') }));
  assert.equal(input.warnings[0]?.reason, 'unresolved-inputs');
  const badInput = await run(`${entry()}    with: [bad]\n`, async () => ({ status: 'found', text: reusable('ubuntu-latest') }));
  assert.equal(badInput.violations[0]?.reason, 'invalid');
  const yaml = await run(entry(), async () => ({ status: 'found', text: '- invalid' }));
  assert.equal(yaml.violations[0]?.reason, 'invalid');
});
