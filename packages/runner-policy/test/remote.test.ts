import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  lint,
  createGitHubReader,
  formatAnnotations,
  type RemoteRequest,
} from '../src/index.js';

const sha = 'a'.repeat(40);
const main = '.github/workflows/main.yml';
const call = 'Acme/Repo/.github/workflows/a.yml@feature/x';
const reusable = (runner: string) =>
  `on: workflow_call\njobs:\n  test:\n    runs-on: ${runner}\n`;
const entry = (uses = call) => `on: push\njobs:\n  call:\n    uses: ${uses}\n`;

test('remote calls preserve identity, inputs, source, and visibility', async () => {
  for (const visibility of ['public', 'private'] as const)
    for (const prefix of ['./', '$/']) {
      const requested: RemoteRequest[] = [];
      const result = await lint({
        visibility,
        entryFiles: [main],
        readFile: async (path) =>
          path === main ? entry() : reusable('ubuntu-latest'),
        readRemote: async (request) => {
          requested.push(request);
          return {
            status: 'found',
            commit: sha,
            text: request.path.endsWith('/a.yml')
              ? `on: workflow_call\njobs:\n  child:\n    uses: ${prefix}.github/workflows/b.yml\n    with: {runner: ${visibility === 'public' ? 'self-hosted' : 'ubuntu-latest'}}\n`
              : `on:\n  workflow_call:\n    inputs:\n      runner: {type: string}\njobs:\n  test:\n    runs-on: \${{ inputs.runner }}\n`,
          };
        },
      });
      assert.equal(result.violations.length, 1);
      assert.equal(
        result.violations[0]?.file,
        `Acme/Repo/.github/workflows/b.yml@${sha}`,
      );
      assert.deepEqual(result.violations[0]?.source, { file: main, line: 4 });
      assert.equal(
        result.violations[0]?.runsOn,
        visibility === 'public' ? 'self-hosted' : 'ubuntu-latest',
      );
      assert.equal(
        result.violations[0]?.class,
        visibility === 'public' ? 'self-hosted' : 'github-hosted',
      );
      assert.deepEqual(requested, [
        {
          owner: 'Acme',
          repo: 'Repo',
          path: '.github/workflows/a.yml',
          ref: 'feature/x',
        },
        {
          owner: 'Acme',
          repo: 'Repo',
          path: '.github/workflows/b.yml',
          ref: sha,
        },
      ]);
    }
});

test('deduplication, cycles, unavailable and exceptions', async () => {
  let requests = 0;
  const text = `on: push\njobs:\n  one: {uses: ${call}}\n  two: {uses: ${call}}\n`;
  const run = (extra: Partial<Parameters<typeof lint>[0]> = {}) =>
    lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () => text,
      readRemote: async () => {
        requests++;
        return { status: 'unavailable' };
      },
      ...extra,
    });
  const missing = await run();
  assert.equal(requests, 1);
  assert.equal(missing.violations.length, 2);
  const allowed = await run({ allowUnresolved: ['main.yml:one'] });
  assert.equal(allowed.violations.length, 1);
  assert.ok(allowed.violations[0]?.chain.includes('job "two"'));
  assert.ok(
    allowed.warnings.some(
      (f) => f.chain.includes('job "one"') && f.message.includes('allowed'),
    ),
  );
  const cycle = await run({
    readRemote: async () => ({
      status: 'found',
      commit: sha,
      text: entry('acme/repo/.github/workflows/a.yml@feature/x').replace(
        'on: push',
        'on: workflow_call',
      ),
    }),
    allowUnresolved: ['main.yml:one'],
  });
  assert.ok(cycle.violations.some((f) => /cycle/.test(f.message)));
  assert.ok(cycle.warnings.some((f) => f.reason === 'stale-exception'));
  await assert.rejects(run({ allowUnresolved: ['bad'] }), /Malformed/);
});

test('exceptions do not excuse concrete wrong runners and pins cover steps and call-only files', async () => {
  const workflow = `on: push\njobs:\n  test:\n    strategy:\n      matrix:\n        runner: [self-hosted, "\${{ vars.runner }}"]\n    runs-on: \${{ matrix.runner }}\n    steps:\n      - uses: actions/checkout@v4\n`;
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => workflow,
    allowUnresolved: ['main.yml:test'],
    requireShaPins: 'error',
  });
  assert.ok(result.violations.some((f) => f.runsOn === 'self-hosted'));
  assert.ok(result.warnings.some((f) => f.reason === 'unresolved-runner'));
  assert.ok(
    result.violations.some((f) => f.reason === 'sha-pin' && f.line === 9),
  );
  const only = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () =>
      'on: workflow_call\njobs:\n  call:\n    uses: a/b/.github/workflows/a.yml@main\n',
  });
  assert.ok(only.warnings.some((f) => f.reason === 'sha-pin'));
});

test('annotations escape commands and properties', () => {
  const lines = formatAnnotations({
    jobs: [],
    violations: [
      {
        file: 'remote',
        line: 1,
        source: { file: 'x,%\n::error::bad', line: 2 },
        reason: 'invalid',
        chain: [],
        runsOn: null,
        class: 'unknown',
        message: 'bad%\r\n::error::injected',
      },
    ],
    warnings: [],
  });
  assert.deepEqual(lines, [
    '::error file=x%2C%25%0A%3A%3Aerror%3A%3Abad,line=2,title=Runner policy::bad%25%0D%0A::error::injected',
  ]);
});

test('reader resolves refs, permits only verified redirects, and classifies responses', async () => {
  const calls: {
    url: string;
    accept: string | null;
    authorization: string | null;
  }[] = [];
  const reader = createGitHubReader({
    token: 'secret',
    fetch: async (input, init) => {
      assert.equal(init?.redirect, 'manual');
      const url = String(input);
      calls.push({
        url,
        accept: new Headers(init?.headers).get('accept'),
        authorization: new Headers(init?.headers).get('authorization'),
      });
      if (url.includes('/commits/tags/')) return new Response(sha);
      const headers = new Headers(init?.headers);
      if (
        headers.get('accept') !== 'application/vnd.github.raw+json' ||
        headers.get('x-github-api-version') !== '2022-11-28'
      )
        return new Response(null, { status: 400 });
      if (url.includes('/repos/'))
        return new Response(null, {
          status: 301,
          headers: {
            location: `https://api.github.com/repositories/123/contents/.github/workflows/a%20b.yml?ref=${sha}`,
          },
        });
      return new Response('ok');
    },
  });
  const request = {
    owner: 'a',
    repo: 'b',
    path: '.github/workflows/a b.yml',
    ref: 'feature/x',
  };
  assert.deepEqual(await reader(request), {
    status: 'found',
    text: 'ok',
    commit: sha,
  });
  assert.match(calls[0]!.url, /commits\/tags\/feature%2Fx/);
  assert.equal(calls[0]!.accept, 'application/vnd.github.sha');
  assert.match(calls[1]!.url, new RegExp(`a%20b.yml\\?ref=${sha}`));
  assert.equal(calls[2]!.authorization, 'Bearer secret');
  for (const location of [
    'http://127.0.0.1:8080/file',
    `https://api.github.com/repositories/123/contents/other?ref=${sha}`,
    `https://api.github.com/repositories/123/contents/x?ref=other`,
  ]) {
    let count = 0;
    const read = createGitHubReader({
      fetch: async () => {
        count++;
        return new Response(null, { status: 302, headers: { location } });
      },
    });
    assert.equal(
      (await read({ owner: 'a', repo: 'b', path: 'x', ref: sha })).status,
      'rejected',
    );
    assert.equal(count, 1);
  }
  for (const [status, headers, expected] of [
    [404, {}, 'not-found'],
    [403, {}, 'not-found'],
    [403, { 'x-ratelimit-remaining': '0' }, 'unavailable'],
    [429, {}, 'unavailable'],
    [500, {}, 'unavailable'],
  ] as const) {
    const read = createGitHubReader({
      fetch: async () => new Response(null, { status, headers }),
    });
    assert.equal(
      (await read({ owner: 'a', repo: 'b', path: 'x', ref: sha })).status,
      expected,
    );
  }
  assert.throws(
    () => createGitHubReader({ apiUrl: 'http://example.com' }),
    /HTTPS/,
  );
});

test('known partial input prefixes determine logical runner expressions', async () => {
  for (const runner of [
    "inputs.runner || 'ubuntu-latest'",
    "inputs.runner && 'self-hosted' || 'ubuntu-latest'",
  ]) {
    const callee = `on:\n  workflow_call:\n    inputs:\n      runner: {type: string}\njobs:\n  test:\n    runs-on: \${{ ${runner} }}\n`;
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () =>
        `${entry()}    with: {runner: "corp-\${{ vars.RUNNER_POOL }}"}\n`,
      readRemote: async () => ({ status: 'found', commit: sha, text: callee }),
      allowUnresolved: ['main.yml:call'],
      requireShaPins: 'off',
    });
    assert.ok(
      result.violations.some((f) => f.reason === 'runner'),
      runner,
    );
    assert.ok(
      !result.warnings.some((f) => f.reason === 'unresolved-runner'),
      runner,
    );
  }
});

test('reader bounds response body and timeout', async () => {
  const request = { owner: 'a', repo: 'b', path: 'x', ref: sha };
  const large = createGitHubReader({
    fetch: async () => new Response(new Uint8Array(2000001)),
  });
  assert.equal((await large(request)).status, 'too-large');
  const declaredLarge = createGitHubReader({
    fetch: async () =>
      new Response('x', { headers: { 'content-length': '2000001' } }),
  });
  assert.equal((await declaredLarge(request)).status, 'too-large');
  const slow = createGitHubReader({
    timeoutMs: 10,
    fetch: async () =>
      new Response(new ReadableStream({ pull: () => new Promise(() => {}) })),
  });
  assert.equal((await slow(request)).status, 'unavailable');
});

test('timed out body readers are cancelled before a waiting request starts', async () => {
  let started = 0,
    cancelled = 0,
    reusedTooSoon = false;
  const reader = createGitHubReader({
    timeoutMs: 20,
    fetch: async () => {
      started++;
      if (started > 4 && cancelled < started - 4) reusedTooSoon = true;
      return new Response(
        new ReadableStream({
          pull: () => new Promise(() => {}),
          cancel: () => {
            cancelled++;
          },
        }),
      );
    },
  });
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      reader({ owner: 'a', repo: 'b', path: 'x', ref: sha }),
    ),
  );
  assert.ok(results.every((result) => result.status === 'unavailable'));
  assert.equal(started, 5);
  assert.equal(cancelled, 5);
  assert.equal(reusedTooSoon, false);
});

test('partially interpolated runner prefixes survive matrices and reusable inputs', async () => {
  const expression = '${{ vars.SUFFIX }}';
  for (const [label, visibility, expected, hostedLabels] of [
    [`self-hosted${expression}`, 'public', 'runner', []],
    [`ubuntu${expression}`, 'public', 'unresolved-runner', []],
    [`custom${expression}`, 'public', 'unresolved-runner', ['custom-runner']],
    [`self-hosted${expression}`, 'private', 'unresolved-runner', []],
  ] as const) {
    for (const source of ['direct', 'matrix', 'input'] as const) {
      const runner =
        source === 'direct'
          ? `"${label}"`
          : source === 'matrix'
            ? '"${{ matrix.runner }}"'
            : '"${{ inputs.runner }}"';
      const job =
        source === 'matrix'
          ? `strategy: {matrix: {runner: ["${label}"]}}\n    runs-on: ${runner}`
          : `runs-on: ${runner}`;
      const callee = `on:\n  workflow_call:\n    inputs:\n      runner: {type: string}\njobs:\n  test:\n    ${job}\n`;
      const mainText =
        source === 'input'
          ? `${entry()}    with: {runner: "${label}"}\n`
          : `on: push\njobs:\n  call:\n    ${job}\n`;
      const result = await lint({
        visibility,
        entryFiles: [main],
        readFile: async () => mainText,
        readRemote: async () => ({
          status: 'found',
          commit: sha,
          text: callee,
        }),
        allowUnresolved: ['main.yml:call'],
        requireShaPins: 'off',
        classifyOptions: { hostedLabels },
      });
      const findings =
        expected === 'runner' ? result.violations : result.warnings;
      assert.ok(
        findings.some((f) => f.reason === expected),
        `${source}: ${label} in ${visibility}`,
      );
      if (expected === 'runner')
        assert.ok(
          !result.warnings.some((f) => f.reason === 'unresolved-runner'),
        );
    }
  }
});

test('unresolved runner collections can be excused without excusing literal unknown labels', async () => {
  for (const runner of [
    '["${{ vars.RUNNER }}"]',
    '[ubuntu-latest, "${{ vars.X }}"]',
    '{group: "${{ vars.GROUP }}", labels: [ubuntu-latest]}',
  ]) {
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () => `on: push\njobs:\n  call: {runs-on: ${runner}}\n`,
      allowUnresolved: ['main.yml:call'],
    });
    assert.equal(result.violations.length, 0, runner);
    assert.equal(result.warnings[0]?.reason, 'unresolved-runner', runner);
  }
  const literal = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () =>
      'on: push\njobs:\n  call: {runs-on: [linux, custom]}\n',
    allowUnresolved: ['main.yml:call'],
  });
  assert.equal(literal.violations[0]?.reason, 'runner');
  for (const visibility of ['public', 'private'] as const) {
    const result = await lint({
      visibility,
      entryFiles: [main],
      readFile: async () =>
        'on: push\njobs:\n  call: {runs-on: [linux, "${{ vars.X }}"]}\n',
      allowUnresolved: ['main.yml:call'],
    });
    assert.equal(
      visibility === 'public'
        ? result.violations[0]?.reason
        : result.warnings[0]?.reason,
      visibility === 'public' ? 'runner' : 'unresolved-runner',
    );
  }
});

test('known remote runner constraints and numeric types cannot be excused', async () => {
  for (const [runner, reason] of [
    ['[third-party-linux, "${{ vars.LABEL }}"]', 'runner'],
    ['"${{ \'third-party-${{ literal }}\' }}"', 'runner'],
    ['[1e3, "${{ vars.LABEL }}"]', 'invalid'],
  ]) {
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () => entry(),
      readRemote: async () => ({
        status: 'found',
        commit: sha,
        text: `on: workflow_call\njobs:\n  test: {runs-on: ${runner}}\n`,
      }),
      allowUnresolved: ['main.yml:call'],
      requireShaPins: 'off',
    });
    assert.ok(
      result.violations.some((f) => f.reason === reason),
      runner,
    );
  }
});

test('malformed child secrets are rejected before reading under either warning mechanism', async () => {
  for (const warning of [
    { unavailable: 'warn' as const },
    { allowUnresolved: ['main.yml:call'] },
  ]) {
    let reads = 0;
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () => entry(),
      readRemote: async () => {
        reads++;
        return reads === 1
          ? {
              status: 'found',
              commit: sha,
              text: 'on: workflow_call\njobs:\n  child: {uses: acme/repo/.github/workflows/child.yml@main, secrets: 123}\n',
            }
          : { status: 'unavailable' };
      },
      requireShaPins: 'off',
      ...warning,
    });
    assert.ok(result.violations.some((f) => f.reason === 'invalid'));
    assert.equal(reads, 1);
  }
});

test('reader rejects a second rename redirect', async () => {
  let calls = 0;
  const reader = createGitHubReader({
    fetch: async (input) => {
      calls++;
      const url = new URL(String(input));
      return new Response('discard', {
        status: 301,
        headers: {
          location: url.href.replace(
            calls === 1 ? '/repos/a/b/' : '/repositories/123/',
            calls === 1 ? '/repositories/123/' : '/repositories/456/',
          ),
        },
      });
    },
  });
  assert.equal(
    (await reader({ owner: 'a', repo: 'b', path: 'x', ref: sha })).status,
    'rejected',
  );
  assert.equal(calls, 2);
});

test('discarded streaming responses are cancelled within the concurrency bound', async () => {
  let open = 0,
    maximum = 0,
    cancelled = 0;
  const reader = createGitHubReader({
    fetch: async () => {
      open++;
      maximum = Math.max(maximum, open);
      return new Response(
        new ReadableStream({
          async cancel() {
            await new Promise((resolve) => setTimeout(resolve, 5));
            open--;
            cancelled++;
          },
        }),
        { status: 404 },
      );
    },
  });
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      reader({ owner: 'a', repo: 'b', path: 'x', ref: sha }),
    ),
  );
  assert.ok(results.every((result) => result.status === 'not-found'));
  assert.equal(cancelled, 8);
  assert.equal(open, 0);
  assert.ok(maximum <= 4);
});

test('remote size limits remain violations with both exception settings', async () => {
  for (const response of [
    { status: 'too-large' } as const,
    { status: 'found', commit: sha, text: 'x'.repeat(2000001) } as const,
  ]) {
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () => entry(),
      readRemote: async () => response,
      unavailable: 'warn',
      allowUnresolved: ['main.yml:call'],
      requireShaPins: 'off',
    });
    assert.equal(result.violations[0]?.reason, 'remote-limit');
    assert.match(result.violations[0]!.message, /size limit/);
    assert.ok(result.warnings.some((f) => f.reason === 'stale-exception'));
  }
});

test('only unresolved expressions and inaccessible remote files are excused', async () => {
  const opts = {
    visibility: 'public' as const,
    entryFiles: [main],
    allowUnresolved: ['main.yml:call'],
  };
  const run = (
    text: string,
    readRemote?: Parameters<typeof lint>[0]['readRemote'],
  ) =>
    lint({
      ...opts,
      readFile: async () => text,
      readRemote,
      requireShaPins: 'off',
    });
  const unknown = await run(
    'on: push\njobs:\n  call: {runs-on: strange-runner}\n',
  );
  assert.equal(unknown.violations[0]?.reason, 'runner');
  const unresolved = await run(
    'on: push\njobs:\n  call: {runs-on: "${{ vars.runner }}"}\n',
  );
  assert.equal(unresolved.warnings[0]?.reason, 'unresolved-runner');
  const invalid = await run('on: push\njobs:\n  call: {uses: "bad/ref"}\n');
  assert.equal(invalid.violations[0]?.reason, 'invalid');
  const unreadable = await run(entry(), async () => ({ status: 'not-found' }));
  assert.match(unreadable.warnings[0]!.message, /contents read.*allowed/);
  const input = await run(
    `${entry()}    with: \${{ vars.inputs }}\n`,
    async () => ({
      status: 'found',
      commit: sha,
      text: reusable('ubuntu-latest'),
    }),
  );
  assert.equal(input.violations.length, 0);
  assert.equal(input.warnings[0]?.reason, 'stale-exception');
  const badInput = await run(`${entry()}    with: [bad]\n`, async () => ({
    status: 'found',
    commit: sha,
    text: reusable('ubuntu-latest'),
  }));
  assert.equal(badInput.violations[0]?.reason, 'invalid');
  const yaml = await run(entry(), async () => ({
    status: 'found',
    commit: sha,
    text: '- invalid',
  }));
  assert.equal(yaml.violations[0]?.reason, 'invalid');
});

test('unresolved whole inputs still visit every callee job without reporting unused input values', async () => {
  const caller = `${entry()}    with: \${{ vars.INPUTS }}\n`;
  const callee = `on:\n  workflow_call:\n    inputs:\n      runner: {type: string}\njobs:\n  independent: {runs-on: self-hosted}\n  bad: {}\n  dependent: {runs-on: "\${{ inputs.runner }}"}\n`;
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => caller,
    readRemote: async () => ({ status: 'found', commit: sha, text: callee }),
    allowUnresolved: ['main.yml:call'],
    requireShaPins: 'off',
  });
  assert.ok(!result.warnings.some((f) => f.reason === 'unresolved-inputs'));
  assert.ok(result.warnings.some((f) => f.reason === 'unresolved-runner'));
  assert.ok(result.violations.some((f) => f.runsOn === 'self-hosted'));
  assert.ok(result.violations.some((f) => f.reason === 'invalid'));
  const unused = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => `${entry()}    with: {runner: "\${{ vars.X }}"}\n`,
    readRemote: async () => ({
      status: 'found',
      commit: sha,
      text: callee.replace(
        '  independent: {runs-on: self-hosted}\n  bad: {}\n  dependent: {runs-on: "${{ inputs.runner }}"}',
        '  independent: {runs-on: ubuntu-latest}',
      ),
    }),
    requireShaPins: 'off',
  });
  assert.equal(unused.violations.length, 0);
  assert.ok(!unused.warnings.some((f) => f.reason === 'unresolved-inputs'));
});

test('uncertain matrix exclusions retain definite rows and expansion limits cannot be excused', async () => {
  const run = (matrix: string) =>
    lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () =>
        `on: push\njobs:\n  call:\n    strategy:\n      matrix: ${matrix}\n    runs-on: \${{ matrix.runner }}\n`,
      allowUnresolved: ['main.yml:call'],
    });
  const result = await run(
    '{runner: [self-hosted, ubuntu-latest], flavor: [a, b], exclude: [{runner: ubuntu-latest, flavor: "${{ vars.SKIP }}"}]}',
  );
  assert.ok(result.violations.some((f) => f.runsOn === 'self-hosted'));
  assert.ok(!result.warnings.some((f) => f.reason === 'unresolved-runner'));
  const callee = (axes: string, includes: string, runner: string) =>
    `on: workflow_call\njobs:\n  test:\n    strategy:\n      matrix:\n        os: [${axes}]\n        variant: [standard]\n        exclude: [{os: linux, variant: "\${{ vars.SKIP }}"}]\n        include: [${includes}]\n    runs-on: \${{ ${runner} }}\n`;
  const remoteRun = (text: string) =>
    lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () => entry(),
      readRemote: async () => ({ status: 'found', commit: sha, text }),
      allowUnresolved: ['main.yml:call'],
      requireShaPins: 'off',
    });
  const separate = await remoteRun(
    callee(
      'linux, windows',
      '{os: linux, runner: self-hosted}, {os: linux, override: ubuntu-latest}',
      "matrix.override || matrix.runner || 'ubuntu-latest'",
    ),
  );
  assert.ok(
    separate.violations.some(
      (f) => f.reason === 'runner' && f.runsOn === 'self-hosted',
    ),
  );
  const bothOutcomes = await remoteRun(
    callee('linux', '{os: linux, runner: self-hosted}', 'matrix.runner'),
  );
  assert.ok(
    bothOutcomes.violations.some(
      (f) => f.reason === 'runner' && f.runsOn === 'self-hosted',
    ),
  );
  assert.ok(
    !bothOutcomes.warnings.some((f) => f.reason === 'unresolved-runner'),
  );
  const limited = await run(
    `{runner: [self-hosted], flavor: [${Array.from({ length: 257 }, (_, i) => i).join(', ')}]}`,
  );
  assert.ok(
    limited.violations.some(
      (f) => f.reason === 'invalid' && /limit/.test(f.message),
    ),
  );
});

test('malformed runs-on structures cannot be excused by expressions', async () => {
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () =>
      'on: push\njobs:\n  call: {runs-on: {labels: [self-hosted, "${{ vars.X }}"], unexpected: true}}\n',
    allowUnresolved: ['main.yml:call'],
  });
  assert.equal(result.violations[0]?.reason, 'invalid');
});

test('invalid repository segments and git refs never reach the reader', async () => {
  for (const ref of [
    'acme/./.github/workflows/a.yml@main',
    'acme/repo/.github/workflows/a.yml@topic/.hidden',
    'acme/repo/.github/workflows/a.yml@topic.lock',
  ]) {
    let calls = 0;
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () => entry(ref),
      readRemote: async () => {
        calls++;
        return { status: 'unavailable' };
      },
      unavailable: 'warn',
      allowUnresolved: ['main.yml:call'],
      requireShaPins: 'off',
    });
    assert.equal(result.violations[0]?.reason, 'invalid', ref);
    assert.equal(calls, 0);
  }
  let calls = 0;
  const read = createGitHubReader({
    fetch: async () => {
      calls++;
      return new Response('');
    },
  });
  for (const request of [
    { owner: 'a', repo: '.', path: 'x', ref: 'main' },
    { owner: 'a', repo: 'b', path: '../x', ref: 'main' },
    { owner: 'a', repo: 'b', path: 'x', ref: 'topic.lock' },
  ])
    assert.equal((await read(request)).status, 'not-found');
  assert.equal(calls, 0);
});

test('cycles use resolved identity and missing commits are unreadable', async () => {
  const cyclic = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => entry(),
    readRemote: async () => ({
      status: 'found',
      commit: sha,
      text: entry('./.github/workflows/a.yml').replace(
        'on: push',
        'on: workflow_call',
      ),
    }),
    requireShaPins: 'off',
  });
  assert.ok(cyclic.violations.some((f) => /cycle/.test(f.message)));
  const missing = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => entry(),
    readRemote: async () => ({
      status: 'found',
      commit: 'bad',
      text: reusable('ubuntu-latest'),
    }),
    requireShaPins: 'off',
  });
  assert.equal(missing.violations[0]?.reason, 'remote-rejected');
});

test('pin scanning reports scalar, step, sequence, and job aliases at their occurrences', async () => {
  const workflow = `on: push\njobs:\n  original: &job\n    runs-on: ubuntu-latest\n    steps: &steps\n      - &step\n        uses: &action actions/checkout@v4\n      - uses: *action\n      - *step\n  jobcopy: *job\n  seqcopy:\n    runs-on: ubuntu-latest\n    steps: *steps\n`;
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => workflow,
    requireShaPins: 'error',
  });
  assert.deepEqual(
    result.violations.filter((f) => f.reason === 'sha-pin').map((f) => f.line),
    [7, 8, 9, 10, 13],
  );
});

test('reader tries tags before branches and skips resolution for commit refs', async () => {
  const calls: string[] = [];
  const reader = createGitHubReader({
    fetch: async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/commits/tags/'))
        return new Response(null, { status: 422 });
      if (url.includes('/commits/heads/')) return new Response(sha);
      return new Response('workflow');
    },
  });
  const request = { owner: 'a', repo: 'b', path: 'x', ref: 'main' };
  assert.deepEqual(await reader(request), {
    status: 'found',
    text: 'workflow',
    commit: sha,
  });
  assert.match(calls[0]!, /commits\/tags\/main$/);
  assert.match(calls[1]!, /commits\/heads\/main$/);
  assert.match(calls[2]!, new RegExp(`contents/x\\?ref=${sha}$`));
  calls.length = 0;
  await reader({ ...request, ref: sha });
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /contents\/x/);
});

test('include-only rows retain concrete runners beside unresolved cells', async () => {
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () =>
      'on: push\njobs:\n  call:\n    strategy:\n      matrix: {include: [{runner: self-hosted, flavor: "${{ vars.FLAVOR }}"}]}\n    runs-on: ${{ matrix.runner }}\n',
    allowUnresolved: ['main.yml:call'],
  });
  assert.ok(
    result.violations.some(
      (f) => f.reason === 'runner' && f.runsOn === 'self-hosted',
    ),
  );
});

test('base paths cannot change the initial request origin', async () => {
  const urls: string[] = [];
  const reader = createGitHubReader({
    apiUrl: 'https://api.github.com//other.example',
    token: 'secret',
    fetch: async (input, init) => {
      urls.push(String(input));
      assert.equal(
        new Headers(init?.headers).get('authorization'),
        'Bearer secret',
      );
      return new Response('ok');
    },
  });
  assert.equal(
    (await reader({ owner: 'a', repo: 'b', path: 'x', ref: sha })).status,
    'found',
  );
  assert.equal(urls.length, 1);
  assert.equal(new URL(urls[0]!).origin, 'https://api.github.com');
});

test('ref resolutions are shared within a lint run but refreshed between runs', async () => {
  const next = 'b'.repeat(40);
  let current = sha;
  let lookups = 0;
  const reader = createGitHubReader({
    fetch: async (input) => {
      const url = String(input);
      if (url.includes('/commits/tags/')) {
        lookups++;
        return new Response(null, { status: 422 });
      }
      if (url.includes('/commits/heads/')) return new Response(current);
      return new Response(
        reusable(url.includes(next) ? 'self-hosted' : 'ubuntu-latest'),
      );
    },
  });
  const text = `on: push\njobs:\n  one: {uses: ${call}}\n  two: {uses: Acme/Repo/.github/workflows/b.yml@feature/x}\n`;
  const run = () =>
    lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () => text,
      readRemote: reader,
      requireShaPins: 'off',
    });
  assert.equal((await run()).violations.length, 0);
  assert.equal(lookups, 1);
  current = next;
  assert.ok((await run()).violations.some((f) => f.runsOn === 'self-hosted'));
  assert.equal(lookups, 2);
});

test('SHA pins reject substituted commits before parsing or visiting children', async () => {
  let calls = 0;
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => entry(`Acme/Repo/.github/workflows/a.yml@${sha}`),
    readRemote: async () => {
      calls++;
      return {
        status: 'found',
        commit: 'b'.repeat(40),
        text: entry('./.github/workflows/b.yml').replace(
          'on: push',
          'on: workflow_call',
        ),
      };
    },
    unavailable: 'warn',
  });
  assert.equal(result.violations[0]?.reason, 'remote-rejected');
  assert.equal(calls, 1);
});

test('permanent HTTP errors and malformed redirects remain violations in warning mode', async () => {
  for (const status of [400, 422, 302]) {
    let calls = 0;
    const reader = createGitHubReader({
      fetch: async () => {
        calls++;
        return new Response(null, {
          status,
          headers: status === 302 ? { location: 'http://[' } : {},
        });
      },
    });
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () => entry(`Acme/Repo/.github/workflows/a.yml@${sha}`),
      readRemote: reader,
      unavailable: 'warn',
    });
    assert.equal(
      result.violations[0]?.reason,
      status === 302 ? 'remote-rejected' : 'remote-unreadable',
      String(status),
    );
    assert.equal(calls, 1);
  }
});

test('missing refs and repositories follow GitHub lookup statuses without caching failures across runs', async () => {
  for (const missing of [404, 422]) {
    const paths: string[] = [];
    let present = false;
    const reader = createGitHubReader({
      fetch: async (input) => {
        const url = new URL(String(input));
        paths.push(url.pathname);
        if (url.pathname.includes('/commits/tags/'))
          return new Response(null, { status: missing });
        if (url.pathname.includes('/commits/heads/'))
          return present
            ? new Response(sha)
            : new Response(null, { status: missing });
        return new Response(reusable('ubuntu-latest'));
      },
    });
    const run = () =>
      lint({
        visibility: 'public',
        entryFiles: [main],
        readFile: async () => entry(),
        readRemote: reader,
        requireShaPins: 'off',
      });
    assert.equal((await run()).violations[0]?.reason, 'remote-unreadable');
    present = true;
    assert.equal((await run()).violations.length, 0);
    assert.equal(
      paths.filter((path) => path.includes('/commits/tags/')).length,
      2,
    );
    assert.equal(
      paths.filter((path) => path.includes('/commits/heads/')).length,
      2,
    );
  }
});

test('renamed repository redirects preserve commit and contents paths, query, and credentials', async () => {
  const calls: string[] = [];
  const reader = createGitHubReader({
    token: 'secret',
    fetch: async (input, init) => {
      assert.equal(init?.redirect, 'manual');
      const url = new URL(String(input));
      calls.push(url.href);
      assert.equal(
        new Headers(init?.headers).get('authorization'),
        'Bearer secret',
      );
      if (url.pathname.startsWith('/repos/'))
        return new Response(null, {
          status: 301,
          headers: {
            location: `https://api.github.com${url.pathname.replace('/repos/a/b/', '/repositories/123/')}${url.search}`,
          },
        });
      return new Response(url.pathname.includes('/commits/') ? sha : 'ok');
    },
  });
  assert.deepEqual(
    await reader({ owner: 'a', repo: 'b', path: 'x', ref: 'main' }),
    { status: 'found', text: 'ok', commit: sha },
  );
  assert.equal(calls.length, 3);
  assert.match(calls[1]!, /repositories\/123\/commits\/tags\/main$/);
  assert.match(
    calls[2]!,
    new RegExp(`repositories/123/contents/x\\?ref=${sha}$`),
  );
});

test('structural errors and certain matrix rows survive uncertainty and unavailable readers', async () => {
  const opts = {
    visibility: 'public' as const,
    entryFiles: [main],
    allowUnresolved: ['main.yml:call'],
    requireShaPins: 'off' as const,
    unavailable: 'warn' as const,
  };
  const run = (
    text: string,
    readRemote?: Parameters<typeof lint>[0]['readRemote'],
  ) => lint({ ...opts, readFile: async () => text, readRemote });
  const matrix = (value: string) =>
    `on: push\njobs:\n  call:\n    strategy:\n      matrix: ${value}\n    runs-on: \${{ matrix.runner }}\n`;
  const included = await run(
    matrix('{runner: [self-hosted], include: "${{ vars.EXTRA }}"}'),
  );
  assert.ok(included.violations.some((f) => f.runsOn === 'self-hosted'));
  assert.ok(included.warnings.some((f) => f.reason === 'unresolved-runner'));
  for (const value of [
    '{runner: self-hosted}',
    '{runner: [{bogus: "${{ vars.X }}"}]}',
  ]) {
    assert.ok(
      (await run(matrix(value))).violations.some((f) => f.reason === 'invalid'),
      value,
    );
  }
  let calls = 0;
  const malformed = await run(`${entry()}    with: [bad]\n`, async () => {
    calls++;
    return { status: 'unavailable' };
  });
  assert.ok(malformed.violations.some((f) => f.reason === 'invalid'));
  assert.equal(calls, 0);
});

test('SHA case is normalized before cycle checks and local actions are not remote pins', async () => {
  let calls = 0;
  const upper = sha.toUpperCase();
  const ref = `Acme/Repo/.github/workflows/a.yml@${upper}`;
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => entry(ref),
    readRemote: async () => {
      calls++;
      return calls === 1
        ? {
            status: 'found',
            commit: sha,
            text: entry(`Acme/Repo/.github/workflows/a.yml@${sha}`).replace(
              'on: push',
              'on: workflow_call',
            ),
          }
        : { status: 'unavailable' };
    },
    allowUnresolved: ['main.yml:call'],
    unavailable: 'warn',
    requireShaPins: 'off',
  });
  assert.ok(result.violations.some((f) => /cycle/.test(f.message)));
  assert.equal(calls, 1);
  const pins = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () =>
      'on: push\njobs:\n  call:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./tools/setup@local\n      - uses: $/tools/setup@local\n      - uses: docker://image@tag\n',
    requireShaPins: 'error',
  });
  assert.ok(!pins.violations.some((f) => f.reason === 'sha-pin'));
});

test('nested matrix mismatches override unresolved leaves', async () => {
  const text =
    'on: push\njobs:\n  call:\n    strategy:\n      matrix: {config: [{runner: self-hosted, arch: x64, image: "${{ vars.IMAGE }}"}], exclude: [{config: {runner: ubuntu-latest, arch: arm64, image: legacy}}]}\n    runs-on: ${{ matrix.config.runner }}\n';
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => text,
    allowUnresolved: ['main.yml:call'],
  });
  assert.ok(result.violations.some((f) => f.runsOn === 'self-hosted'));
});

test('malformed inputs are invalid and scalar conversions can be unresolved', async () => {
  for (const response of [
    { status: 'unavailable' } as const,
    { status: 'found', commit: sha, text: reusable('ubuntu-latest') } as const,
  ]) {
    let calls = 0;
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () =>
        `${entry()}    with: {runner: ["\${{ vars.X }}"]}\n`,
      readRemote: async () => {
        calls++;
        return response;
      },
      allowUnresolved: ['main.yml:call'],
      unavailable: 'warn',
      requireShaPins: 'off',
    });
    assert.ok(result.violations.some((f) => f.reason === 'invalid'));
    assert.equal(calls, 0);
  }
  const callee =
    'on:\n  workflow_call:\n    inputs:\n      runner: {type: boolean}\njobs:\n  test: {runs-on: ubuntu-latest}\n';
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => `${entry()}    with: {runner: nope}\n`,
    readRemote: async () => ({ status: 'found', commit: sha, text: callee }),
    allowUnresolved: ['main.yml:call'],
    requireShaPins: 'off',
  });
  assert.equal(result.violations.length, 0);
});

test('symbolic and pinned calls share immutable workflow content', async () => {
  for (const first of ['main', sha]) {
    let contents = 0;
    const reader = createGitHubReader({
      fetch: async (input) => {
        if (String(input).includes('/commits/')) return new Response(sha);
        contents++;
        return contents === 1
          ? new Response(
              'on:\n  workflow_call:\n    inputs:\n      runner: {type: string}\njobs:\n  test: {runs-on: "${{ inputs.runner }}"}\n',
            )
          : new Response(null, { status: 503 });
      },
    });
    const second = first === 'main' ? sha : 'main';
    const text = `on: push\njobs:\n  one: {uses: Acme/Repo/.github/workflows/a.yml@${first}, with: {runner: ubuntu-latest}}\n  two: {uses: Acme/Repo/.github/workflows/a.yml@${second}, with: {runner: self-hosted}}\n`;
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () => text,
      readRemote: reader,
      unavailable: 'warn',
      requireShaPins: 'off',
    });
    assert.equal(contents, 1);
    assert.ok(result.violations.some((f) => f.runsOn === 'self-hosted'));
  }
});

test('uncertain excludes preserve each potentially surviving runner', async () => {
  const text =
    'on: push\njobs:\n  call:\n    strategy:\n      matrix: {runner: [ubuntu-latest, self-hosted], flavor: [a, b], variant: [standard], exclude: [{flavor: a, variant: "${{ vars.SKIP }}"}, {runner: self-hosted, flavor: b}]}\n    runs-on: ${{ matrix.runner }}\n';
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => text,
  });
  assert.ok(
    result.violations.some(
      (f) => f.reason === 'runner' && f.runsOn === 'self-hosted',
    ),
  );
  assert.ok(!result.violations.some((f) => f.runsOn === 'ubuntu-latest'));
});

test('local and remote workflow filenames reject consecutive dots before reading', async () => {
  for (const uses of [
    './.github/workflows/ci..prod.yml',
    `Acme/Repo/.github/workflows/ci..prod.yml@${sha}`,
  ]) {
    let calls = 0;
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async (path) =>
        path === main ? entry(uses) : (calls++, undefined),
      readRemote: async () => {
        calls++;
        return { status: 'not-found' };
      },
      allowUnresolved: ['main.yml:call'],
    });
    assert.ok(
      result.violations.some((f) => f.reason === 'invalid'),
      uses,
    );
    assert.equal(calls, 0, uses);
  }
});

test('reusable job fields are checked before remote reads', async () => {
  for (const field of [
    'steps: [{run: echo ok}]',
    'environment: production',
    'unexpected: true',
  ]) {
    let calls = 0;
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () => `${entry()}    ${field}\n`,
      readRemote: async () => {
        calls++;
        return { status: 'unavailable' };
      },
      unavailable: 'warn',
      allowUnresolved: ['main.yml:call'],
      requireShaPins: 'off',
    });
    assert.ok(
      result.violations.some((f) => f.reason === 'invalid'),
      field,
    );
    assert.equal(calls, 0);
  }
  const fields =
    '    name: test\n    with: {}\n    secrets: inherit\n    strategy: {matrix: {os: [ubuntu]}}\n    needs: previous\n    if: true\n    concurrency: test\n    permissions: {}\n';
  let calls = 0;
  const allowed = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => entry() + fields,
    readRemote: async () => {
      calls++;
      return { status: 'unavailable' };
    },
    unavailable: 'warn',
    requireShaPins: 'off',
  });
  assert.equal(allowed.violations.length, 0);
  assert.equal(calls, 1);
});

test('numeric scalars convert to string inputs', async () => {
  const callee =
    'on:\n  workflow_call:\n    inputs:\n      go-version: {type: string}\njobs:\n  test: {runs-on: "ubuntu-${{ inputs.go-version }}"}\n';
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => `${entry()}    with: {go-version: 1.17}\n`,
    readRemote: async () => ({ status: 'found', commit: sha, text: callee }),
    requireShaPins: 'off',
  });
  assert.equal(result.violations.length, 0);
  assert.ok(result.jobs.some((f) => f.runsOn === 'ubuntu-1.17'));
});

test('recursive aliases are rejected and sibling annotations retain their source', async () => {
  const recursive =
    'on: workflow_call\njobs:\n  loop:\n    strategy: {matrix: &loop {x: [*loop]}}\n    runs-on: ubuntu-latest\n';
  const local = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => recursive,
  });
  assert.ok(
    local.violations.some(
      (f) => f.reason === 'invalid' && /alias/i.test(f.message),
    ),
  );
  const text = `on: push\njobs:\n  one: {uses: ${call}}\n  two: {runs-on: self-hosted}\n`;
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => text,
    readRemote: async () => ({ status: 'found', commit: sha, text: recursive }),
    requireShaPins: 'off',
  });
  assert.ok(result.violations.some((f) => f.reason === 'invalid'));
  assert.deepEqual(
    result.violations.find((f) => f.runsOn === 'self-hosted')?.source,
    { file: main, line: 4 },
  );
});

test('repository identity stays pinned across redirects and requests in a run', async () => {
  const calls: string[] = [];
  const reader = createGitHubReader({
    fetch: async (input) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      if (url.pathname.startsWith('/repos/'))
        return new Response(null, {
          status: 301,
          headers: {
            location: url.href.replace('/repos/a/b/', '/repositories/123/'),
          },
        });
      if (url.pathname.includes('/contents/'))
        return new Response(null, {
          status: 301,
          headers: {
            location: url.href.replace(
              '/repositories/123/',
              '/repositories/456/',
            ),
          },
        });
      return new Response(sha);
    },
  }).forRun!();
  assert.equal(
    (await reader({ owner: 'a', repo: 'b', path: 'x', ref: 'main' })).status,
    'rejected',
  );
  assert.equal(
    (await reader({ owner: 'A', repo: 'B', path: 'y', ref: sha })).status,
    'rejected',
  );
  assert.ok(!calls.some((path) => path.includes('/repositories/456/')));
  assert.ok(calls.includes('/repositories/123/contents/y'));
});

test('cycle identities preserve pipe characters in refs', async () => {
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () =>
      entry('acme/repo/.github/workflows/a.yml@main|backup'),
    requireShaPins: 'off',
    readRemote: async (request) => ({
      status: 'found',
      commit: request.ref === 'main' ? 'b'.repeat(40) : sha,
      text:
        request.ref === 'main'
          ? reusable('ubuntu-latest')
          : entry('acme/repo/.github/workflows/a.yml@main').replace(
              'on: push',
              'on: workflow_call',
            ),
    }),
  });
  assert.deepEqual(result.violations, []);
});

test('known boolean inputs select concrete runners through operators', async () => {
  for (const condition of ['!inputs.use-hosted', 'inputs.use-hosted != true']) {
    for (const input of [false, true]) {
      const caller = `${entry(`Acme/Repo/.github/workflows/a.yml@${sha}`)}    with: {use-hosted: ${input}}\n`;
      const callee = `on:\n  workflow_call:\n    inputs:\n      use-hosted: {type: boolean}\njobs:\n  test:\n    runs-on: \${{ ${condition} && 'self-hosted' || 'ubuntu-latest' }}\n`;
      const result = await lint({
        visibility: 'public',
        entryFiles: [main],
        readFile: async () => caller,
        readRemote: async () => ({
          status: 'found',
          commit: sha,
          text: callee,
        }),
        allowUnresolved: ['main.yml:call'],
      });
      assert.equal(
        result.violations.filter((f) => f.reason === 'runner').length,
        input ? 0 : 1,
        condition,
      );
      assert.equal(result.violations.length, input ? 0 : 1, condition);
      assert.ok(
        !result.warnings.some((f) => f.message.includes('allowed')),
        condition,
      );
    }
  }
});

test('expression refs are invalid before any remote request', async () => {
  for (const ref of ['${{inputs.ref}}', '${{ inputs.ref }}']) {
    let requests = 0;
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () => entry(`org/repo/.github/workflows/a.yml@${ref}`),
      readRemote: async () => {
        requests++;
        return { status: 'unavailable' };
      },
      allowUnresolved: ['main.yml:call'],
    });
    assert.ok(result.violations.some((f) => f.reason === 'invalid'));
    assert.equal(requests, 0);
    const reader = createGitHubReader({
      fetch: async () => {
        requests++;
        throw new Error('unexpected fetch');
      },
    });
    assert.equal(
      (
        await reader({
          owner: 'org',
          repo: 'repo',
          path: '.github/workflows/a.yml',
          ref,
        })
      ).status,
      'not-found',
    );
    assert.equal(requests, 0);
  }
});

test('finite possibilities survive a string input of a called workflow', async () => {
  const callee = `on:\n  workflow_call:\n    inputs:\n      runner: {type: string}\njobs:\n  test:\n    runs-on: \${{ inputs.runner }}\n`;
  for (const [choices, reason] of [
    ["'self-hosted-big' || 'self-hosted'", 'runner'],
    ["'ubuntu-latest' || 'self-hosted'", undefined],
  ]) {
    const text = `${entry(`org/repo/.github/workflows/a.yml@${sha}`)}    with:\n      runner: "\${{ vars.BIG && ${choices} }}"\n`;
    const result = await lint({
      visibility: 'public',
      entryFiles: [main],
      readFile: async () => text,
      readRemote: async () => ({ status: 'found', commit: sha, text: callee }),
      allowUnresolved: ['main.yml:call'],
    });
    assert.deepEqual(
      result.violations.map((f) => f.reason),
      reason ? [reason] : [],
      choices,
    );
  }
});

test('queued requests get their full timeout after acquiring a slot', async () => {
  let started = 0;
  const reader = createGitHubReader({
    timeoutMs: 50,
    fetch: async () => {
      started++;
      if (started <= 4) await new Promise(() => {});
      return new Response('ok');
    },
  });
  const requests = Array.from({ length: 5 }, (_, i) =>
    reader({
      owner: 'a',
      repo: 'b',
      path: `.github/workflows/${i}.yml`,
      ref: sha,
    }),
  );
  const results = await Promise.all(requests);
  assert.deepEqual(
    results.slice(0, 4).map((result) => result.status),
    Array(4).fill('unavailable'),
  );
  assert.equal(results[4]?.status, 'found');
  assert.equal(started, 5);
});

test('rejected redirects remain violations with exception and unavailable warning', async () => {
  const result = await lint({
    visibility: 'public',
    entryFiles: [main],
    readFile: async () => entry(),
    readRemote: async () => ({ status: 'rejected' }),
    unavailable: 'warn',
    allowUnresolved: ['main.yml:call'],
    requireShaPins: 'off',
  });
  assert.equal(result.violations[0]?.reason, 'remote-rejected');
  assert.match(result.violations[0]!.message, /unexpected redirect or commit/);
});

test('redirect rejection propagates through tag and branch resolution and strict requests', async () => {
  for (const branch of [false, true]) {
    let calls = 0;
    const reader = createGitHubReader({
      fetch: async () => {
        calls++;
        if (branch && calls === 1) return new Response(null, { status: 404 });
        return new Response(null, {
          status: 302,
          headers: { location: 'https://other.example/path' },
        });
      },
    });
    assert.equal(
      (await reader({ owner: 'a', repo: 'b', path: 'x', ref: 'main' })).status,
      'rejected',
    );
    assert.equal(calls, branch ? 2 : 1);
  }
  const reader = createGitHubReader({
    fetch: async () => new Response(null, { status: 302 }),
  });
  assert.equal((await reader.request('/repos/a/b')).status, 'rejected');
  const empty = createGitHubReader({
    fetch: async () => new Response(null, { status: 200 }),
  });
  assert.equal(
    (await empty({ owner: 'a', repo: 'b', path: 'x', ref: sha })).status,
    'unavailable',
  );
});
