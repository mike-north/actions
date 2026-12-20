import test from 'node:test';
import assert from 'node:assert/strict';
import { run, type Dependencies } from '../src/action/run.js';

const sha = 'a'.repeat(40);
const base = 'b'.repeat(40);
const defaultSha = 'c'.repeat(40);
const mergeSha = 'd'.repeat(40);
const token = 'secret-token';
const workflow = 'on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n';
const pinnedWorkflow =
  workflow + '    steps:\n      - uses: actions/checkout@v4\n';
const missing = () => new Response(null, { status: 404 });
const contents = (text: string) =>
  Response.json({
    encoding: 'base64',
    content: Buffer.from(text).toString('base64'),
  });

interface Options {
  env?: Dependencies['env'];
  event?: unknown;
  config?: string;
  head?: string;
  listing?: { name: string; type: string }[];
  workflow?: string;
  respond?: (url: URL) => Response | undefined | Promise<Response | undefined>;
}

// Like GitHub, returns the bare SHA only for the SHA media type; otherwise a commit too large to read.
function shaResponse(commit: string, init?: RequestInit) {
  const accept = new Headers(init?.headers).get('accept');
  return new Response(
    accept === 'application/vnd.github.sha' ? commit : ' '.repeat(2_000_001),
  );
}

function fixture(options: Options = {}) {
  const calls: { url: URL; accept: string | null }[] = [];
  const logs: string[] = [];
  const outputs: Record<string, string> = {};
  let summary = '';
  const env = {
    GITHUB_REPOSITORY: 'owner/repo',
    GITHUB_SHA: sha,
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_API_URL: 'https://api.example.test/api/v3',
    RUNNER_ENVIRONMENT: 'github-hosted',
    GITHUB_SERVER_URL: 'https://git.example.test',
    INPUT_TOKEN: ` ${token} `,
    ...options.env,
  };
  const event = options.event ?? {
    repository: { visibility: 'public', default_branch: 'main' },
    pull_request: { base: { sha: base } },
  };
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({ url, accept: headers.get('accept') });
    assert.equal(url.origin, 'https://api.example.test');
    assert.equal(headers.get('authorization'), `Bearer ${token}`);
    const response = await options.respond?.(url);
    if (response) return response;
    if (url.pathname.endsWith('/owner/repo'))
      return Response.json({ default_branch: 'main' });
    if (url.pathname.includes('/commits/heads/'))
      return shaResponse(defaultSha, init);
    if (url.pathname.endsWith(`/commits/${base}`))
      return shaResponse(base, init);
    if (url.pathname.endsWith(`/commits/${mergeSha}`))
      return shaResponse(mergeSha, init);
    if (url.pathname.endsWith('/runner-policy.yml')) {
      const config =
        url.searchParams.get('ref') === sha ? options.head : options.config;
      return config === undefined ? missing() : contents(config);
    }
    if (url.pathname.endsWith('/workflows')) {
      return Response.json(
        options.listing ?? [{ name: 'test.yml', type: 'file' }],
      );
    }
    if (url.pathname.includes('/workflows/'))
      return new Response(options.workflow ?? workflow);
    return missing();
  };
  return {
    calls,
    logs,
    outputs,
    get summary() {
      return summary;
    },
    get report() {
      return JSON.parse(outputs.report!);
    },
    get refs() {
      return calls
        .filter((call) => call.url.pathname.endsWith('/runner-policy.yml'))
        .map((call) => call.url.searchParams.get('ref'));
    },
    async execute() {
      const code = await run({
        env,
        event,
        fetch: fetcher,
        log: (line) => logs.push(line),
        output: (name, value) => {
          outputs[name] = value;
        },
        summary: (text) => {
          summary = text;
        },
      });
      assert.ok(!JSON.stringify({ logs, outputs, summary }).includes(token));
      return code;
    },
  };
}

for (const visibility of ['public', 'private', 'internal'] as const) {
  for (const mode of ['auto', 'public', 'private'] as const) {
    test(`event visibility ${visibility} with mode ${mode}`, async () => {
      const publicRepo = visibility === 'public';
      const f = fixture({
        event: {
          repository: { visibility },
          pull_request: { base: { sha: base } },
        },
        env: {
          INPUT_MODE: ` ${mode} `,
          RUNNER_ENVIRONMENT: publicRepo ? 'github-hosted' : 'self-hosted',
        },
        workflow: publicRepo
          ? workflow
          : workflow.replace('ubuntu-latest', 'self-hosted'),
      });
      if (mode !== 'auto' && (mode === 'public') !== publicRepo) {
        assert.equal(await f.execute(), 1);
        assert.deepEqual(f.logs, [
          `::error::mode: ${mode} contradicts this repository's visibility (${visibility})`,
        ]);
        assert.equal(f.calls.length, 0);
      } else {
        assert.equal(await f.execute(), 0);
        assert.equal(f.report.source, 'event');
        assert.equal(f.outputs.violations, '0');
      }
      assert.equal(f.outputs.visibility, visibility);
    });
  }
}

for (const mode of ['auto', 'public', 'private'] as const) {
  test(`unverifiable visibility with mode ${mode}`, async () => {
    const f = fixture({
      event: { pull_request: { base: { sha: base } } },
      env: {
        INPUT_MODE: mode,
        RUNNER_ENVIRONMENT:
          mode === 'private' ? 'self-hosted' : 'github-hosted',
      },
      workflow:
        mode === 'private'
          ? workflow.replace('ubuntu-latest', 'self-hosted')
          : workflow,
    });
    assert.equal(await f.execute(), mode === 'auto' ? 1 : 0);
    assert.equal(f.calls[0]?.url.pathname, '/api/v3/repos/owner/repo');
    if (mode === 'auto') {
      assert.match(
        f.logs.join('\n'),
        /Unable to determine repository visibility.*mode/,
      );
    } else {
      assert.match(
        f.logs.join('\n'),
        /::warning::Repository visibility could not be verified/,
      );
      assert.equal(f.report.source, 'mode');
      assert.equal(f.outputs.visibility, mode);
    }
  });
}

test('API metadata supplies visibility and the default branch once', async () => {
  const f = fixture({
    env: { GITHUB_EVENT_NAME: 'push' },
    event: { ref: 'refs/heads/feature' },
    respond: (url) =>
      url.pathname.endsWith('/owner/repo')
        ? Response.json({
            visibility: 'public',
            default_branch: 'release/main',
          })
        : undefined,
  });
  assert.equal(await f.execute(), 0);
  assert.equal(f.report.source, 'api');
  assert.deepEqual(f.refs, [defaultSha, sha]);
  assert.ok(
    f.calls.some((call) =>
      call.url.pathname.endsWith('/commits/heads/release%2Fmain'),
    ),
  );
  assert.equal(
    f.calls.filter((call) => call.url.pathname.endsWith('/owner/repo')).length,
    1,
  );
});

test('a supplied mode cannot override API visibility', async () => {
  const f = fixture({
    env: { INPUT_MODE: 'public' },
    event: {},
    respond: (url) =>
      url.pathname.endsWith('/owner/repo')
        ? Response.json({ private: true })
        : undefined,
  });
  assert.equal(await f.execute(), 1);
  assert.match(f.logs.join('\n'), /mode: public contradicts.*\(private\)/);
});

for (const eventName of [
  'pull_request',
  'pull_request_target',
  'pull_request_review',
  'pull_request_review_comment',
  'merge_group',
  'push',
  'tag_push',
  'release',
  'workflow_dispatch',
  'schedule',
  'workflow_call',
]) {
  test(`trusted config ref for ${eventName}`, async () => {
    const pr = eventName.startsWith('pull_request');
    const group = eventName === 'merge_group';
    const f = fixture({
      env: { GITHUB_EVENT_NAME: eventName === 'tag_push' ? 'push' : eventName },
      event: {
        repository: { visibility: 'public', default_branch: 'stale' },
        ...(pr ? { pull_request: { base: { sha: base }, head: { sha } } } : {}),
        ...(group
          ? { merge_group: { base_sha: mergeSha, head_sha: sha } }
          : {}),
        ...(eventName === 'push' ? { ref: 'refs/heads/feature' } : {}),
        ...(eventName === 'tag_push' ? { ref: 'refs/tags/v1' } : {}),
        ...(eventName === 'release' ? { release: { tag_name: 'v1' } } : {}),
        ...(eventName === 'workflow_call'
          ? { inputs: { caller: 'example' } }
          : {}),
      },
    });
    assert.equal(await f.execute(), 0);
    assert.deepEqual(f.refs, [pr ? base : group ? mergeSha : defaultSha, sha]);
  });
}

test('an unreadable or mismatched trusted commit fails before reading config', async () => {
  for (const response of [
    missing(),
    new Response(null, { status: 422 }),
    new Response(defaultSha),
  ]) {
    const f = fixture({
      respond: (url) =>
        url.pathname.endsWith(`/commits/${base}`) ? response : undefined,
    });
    assert.equal(await f.execute(), 1);
    assert.match(f.logs.join('\n'), /trusted runner-policy commit/i);
    assert.deepEqual(f.refs, []);
  }
});

test('a stale event default branch uses the live branch policy', async () => {
  const f = fixture({
    env: { GITHUB_EVENT_NAME: 'push' },
    event: { repository: { visibility: 'public', default_branch: 'main' } },
    config: 'require-sha-pins: error',
    workflow: pinnedWorkflow,
    respond: (url) =>
      url.pathname.endsWith('/owner/repo')
        ? Response.json({ default_branch: 'trunk' })
        : undefined,
  });
  assert.equal(await f.execute(), 1);
  assert.ok(
    f.calls.some((call) => call.url.pathname.endsWith('/commits/heads/trunk')),
  );
  assert.deepEqual(f.refs, [defaultSha, sha]);
});

test('default branch falls back to the event only when metadata fails', async () => {
  for (const [metadata, branch, commitReadable, expected] of [
    [new Response(null, { status: 503 }), 'main', true, 0],
    [new Response(null, { status: 503 }), 'stale', false, 1],
    [new Response(null, { status: 503 }), '../invalid', true, 1],
    [Response.json({ default_branch: '../invalid' }), 'main', true, 1],
  ] as const) {
    const f = fixture({
      env: { GITHUB_EVENT_NAME: 'push' },
      event: { repository: { visibility: 'public', default_branch: branch } },
      respond: (url) =>
        url.pathname.endsWith('/owner/repo')
          ? metadata
          : url.pathname.includes('/commits/heads/') && !commitReadable
            ? missing()
            : undefined,
    });
    assert.equal(await f.execute(), expected);
    if (expected) assert.deepEqual(f.refs, []);
    else assert.deepEqual(f.refs, [defaultSha, sha]);
  }
});

test('missing PR base SHA fails closed even when the default branch is known', async () => {
  const f = fixture({
    event: { repository: { visibility: 'public', default_branch: 'main' } },
  });
  assert.equal(await f.execute(), 1);
  assert.match(f.logs.join('\n'), /trusted base commit SHA/);
  assert.deepEqual(f.refs, []);
});

test('a 404 config uses defaults, never honours the head version, and logs one notice', async () => {
  const f = fixture({
    head: 'hosted-labels: [custom]',
    workflow: workflow.replace('ubuntu-latest', 'custom'),
  });
  assert.equal(await f.execute(), 1);
  assert.equal(f.outputs.violations, '1');
  assert.equal(
    f.logs.filter((line) => line.includes('take effect after they are merged'))
      .length,
    1,
  );
});

for (const status of [403, 500, 302, 422]) {
  test(`a ${status} reading base config fails closed`, async () => {
    const f = fixture({
      respond: (url) =>
        url.searchParams.get('ref') === base
          ? new Response(null, { status })
          : undefined,
    });
    assert.equal(await f.execute(), 1);
    assert.match(f.logs.join('\n'), /Unable to read runner-policy config/);
    assert.deepEqual(f.refs, [base]);
    assert.equal(f.outputs.visibility, 'public');
  });
}

test('a failure comparing head config does not affect the base policy', async () => {
  const f = fixture({
    config: 'hosted-labels: [custom]',
    workflow: workflow.replace('ubuntu-latest', 'custom'),
    respond: (url) =>
      url.pathname.endsWith('/runner-policy.yml') &&
      url.searchParams.get('ref') === sha
        ? new Response(null, { status: 500 })
        : undefined,
  });
  assert.equal(await f.execute(), 0);
  assert.ok(!f.logs.some((line) => line.startsWith('::notice')));
});

for (const [config, message] of [
  ['hosted-labels: [', /Invalid runner-policy config.*hosted-labels/s],
  ['null', /must be a mapping/],
  ['[ubuntu-latest]', /must be a mapping/],
  ['unknown: true', /Unknown config key: unknown/],
  ['known-labels: []\nknown-labels: []', /Duplicate.*known-labels/],
  ['hosted-labels: ubuntu-latest', /Invalid config key hosted-labels/],
  ['hosted-labels: [42]', /Invalid config key hosted-labels/],
  [
    'hosted-labels: [" Self-Hosted "]',
    /Invalid hosted-labels entry: self-hosted/,
  ],
  ['known-labels: [true]', /Invalid config key known-labels/],
  ['known-labels: [" "]', /Invalid config key known-labels/],
  ['allow-unresolved: false', /Invalid config key allow-unresolved/],
  ['allow-unresolved: [test.yml]', /Invalid allow-unresolved entry: test.yml/],
  [
    'allow-unresolved: ["dir/test.yml:build"]',
    /Invalid allow-unresolved entry/,
  ],
  ['allow-unresolved: ["test.yml:bad job"]', /Invalid allow-unresolved entry/],
  ['require-sha-pins: !mistyped off', /Invalid runner-policy config/],
  ['require-sha-pins: true', /Invalid config key require-sha-pins/],
  ['require-sha-pins: sometimes', /Invalid config key require-sha-pins/],
  ['known-labels: &recursive [*recursive]', /Recursive workflow YAML alias/],
  ['known-labels: *missing', /Unresolved alias/],
  ['<<: {known-labels: []}', /merge keys are unsupported/],
] as const) {
  test(`rejects malformed config ${config}`, async () => {
    const f = fixture({ config });
    assert.equal(await f.execute(), 1);
    assert.match(f.logs.join('\n'), message);
  });
}

test('invalid config API encoding fails instead of silently using defaults', async () => {
  const f = fixture({
    respond: (url) =>
      url.searchParams.get('ref') === base
        ? Response.json({ encoding: 'base64', content: '!!!!' })
        : undefined,
  });
  assert.equal(await f.execute(), 1);
  assert.match(
    f.logs.join('\n'),
    /Invalid runner-policy config base64 content/,
  );
});

test('config accepts bounded aliases and replaces the default known label list', async () => {
  const f = fixture({
    env: { INPUT_MODE: 'private', RUNNER_ENVIRONMENT: 'self-hosted' },
    event: {
      repository: { visibility: 'private' },
      pull_request: { base: { sha: base } },
    },
    config: 'known-labels: [self-hosted, &custom custom, *custom]',
    workflow: workflow.replace(
      'ubuntu-latest',
      '[self-hosted, custom, pod-host]',
    ),
  });
  assert.equal(await f.execute(), 0);
  assert.match(
    f.report.warnings[0].message,
    /unknown self-hosted labels: pod-host$/,
  );
});

test('overflow-labels from the base config let a private repo use opted-in hosted labels only', async () => {
  const run = (config: string | undefined, runner: string) =>
    fixture({
      env: { INPUT_MODE: 'private', RUNNER_ENVIRONMENT: 'self-hosted' },
      event: {
        repository: { visibility: 'private' },
        pull_request: { base: { sha: base } },
      },
      config,
      workflow: workflow.replace('ubuntu-latest', runner),
    });
  const ok = run(
    'overflow-labels: [ubuntu-*, ubicloud-*]',
    '[ubicloud-standard-8]',
  );
  assert.equal(await ok.execute(), 0);
  assert.equal(await run(undefined, '[ubicloud-standard-8]').execute(), 1);
  assert.equal(
    await run('overflow-labels: [ubuntu-*]', '[ubicloud-standard-8]').execute(),
    1,
  );
  const bad = run('overflow-labels: [self-hosted*]', 'self-hosted');
  assert.equal(await bad.execute(), 1);
  assert.match(bad.logs.join('\n'), /Invalid overflow-labels entry/);
});

for (const basePins of ['off', 'warn', 'error'] as const) {
  for (const input of ['', 'off', 'warn', 'error'] as const) {
    test(`base pins ${basePins} with input ${input || '(empty)'}`, async () => {
      const levels = ['', 'off', 'warn', 'error'];
      const effective =
        levels[Math.max(levels.indexOf(basePins), levels.indexOf(input))];
      const f = fixture({
        config: `require-sha-pins: ${basePins}`,
        workflow: pinnedWorkflow,
        env: { 'INPUT_REQUIRE-SHA-PINS': ` ${input} ` },
      });
      assert.equal(await f.execute(), effective === 'error' ? 1 : 0);
      assert.equal(f.report.violations.length, effective === 'error' ? 1 : 0);
      assert.equal(f.report.warnings.length, effective === 'warn' ? 1 : 0);
      assert.equal(
        f.logs.filter((line) => line.includes('cannot loosen')).length,
        input && levels.indexOf(input) < levels.indexOf(basePins) ? 1 : 0,
      );
    });
  }
}

test('empty, comment-only, and missing configs all default to pin warnings', async () => {
  for (const config of ['', '# comment', undefined]) {
    const f = fixture({ config, head: config, workflow: pinnedWorkflow });
    assert.equal(await f.execute(), 0);
    assert.equal(f.report.warnings[0].reason, 'sha-pin');
    assert.ok(!f.logs.some((line) => line.startsWith('::notice')));
  }
});

for (const [environment, mode, runsOn] of [
  ['self-hosted', 'public', 'self-hosted'],
  ['github-hosted', 'private', 'ubuntu-latest'],
]) {
  test(`runtime denies ${environment} for ${mode} and lint still runs`, async () => {
    const f = fixture({
      env: { RUNNER_ENVIRONMENT: environment },
      event: {
        repository: { visibility: mode },
        pull_request: { base: { sha: base } },
      },
      workflow: workflow.replace('ubuntu-latest', runsOn!),
    });
    assert.equal(await f.execute(), 1);
    assert.equal(f.report.runtime.allowed, false);
    assert.equal(f.outputs.violations, '1');
    assert.match(f.logs[0]!, /^::error::.*denied/);
    assert.match(
      f.logs.find((line) => line.startsWith('::error file='))!,
      /test.yml/,
    );
  });
}

for (const readable of [true, false]) {
  test(`missing workflow directory checks a ${readable ? 'readable' : 'hidden'} commit`, async () => {
    const f = fixture({
      respond(url) {
        if (url.pathname.endsWith('/workflows')) return missing();
        if (url.pathname.endsWith(`/commits/${sha}`))
          return readable ? new Response(sha) : missing();
      },
    });
    assert.equal(await f.execute(), readable ? 0 : 1);
    assert.ok(
      f.calls.some((call) => call.url.pathname.endsWith(`/commits/${sha}`)),
    );
    if (readable) assert.equal(f.outputs.violations, '0');
    else assert.match(f.logs.join('\n'), /token needs contents: read/);
  });
}

test('workflow listing only includes direct YAML files and reads symlinks as raw', async () => {
  const f = fixture({
    listing: [
      { name: 'test.yaml', type: 'symlink' },
      { name: 'other.yml', type: 'file' },
      { name: 'dir.yml', type: 'dir' },
      { name: 'sub/file.yml', type: 'file' },
      { name: 'README', type: 'file' },
    ],
  });
  assert.equal(await f.execute(), 0);
  const reads = f.calls.filter((call) =>
    call.url.pathname.includes('/workflows/'),
  );
  assert.deepEqual(
    reads.map((call) => call.url.pathname.split('/').at(-1)),
    ['other.yml', 'test.yaml'],
  );
  assert.ok(
    reads.every(
      (call) =>
        call.accept === 'application/vnd.github.raw+json' &&
        call.url.searchParams.get('ref') === sha,
    ),
  );
});

test('listed workflow reads overlap within the transport limit and happen once', async () => {
  let active = 0;
  let peak = 0;
  const f = fixture({
    listing: Array.from({ length: 9 }, (_, i) => ({
      name: `${i}.yml`,
      type: 'file',
    })),
    respond: async (url) => {
      if (!url.pathname.includes('/workflows/')) return undefined;
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return new Response(workflow);
    },
  });
  assert.equal(await f.execute(), 0);
  assert.equal(peak, 4);
  const reads = f.calls.filter((call) =>
    call.url.pathname.includes('/workflows/'),
  );
  assert.equal(reads.length, 9);
  assert.equal(new Set(reads.map((call) => call.url.pathname)).size, 9);
});

test('workflow listing cap fails before reading files', async () => {
  const f = fixture({
    listing: Array.from({ length: 1000 }, (_, i) => ({
      name: `${i}.yml`,
      type: 'file',
    })),
  });
  assert.equal(await f.execute(), 1);
  assert.match(f.logs.join('\n'), /1000 entry limit/);
  assert.ok(!f.calls.some((call) => call.url.pathname.includes('/workflows/')));
});

for (const status of [404, 503]) {
  test(`listed workflow read failure (${status}) is a violation`, async () => {
    const f = fixture({
      respond: (url) =>
        url.pathname.endsWith('/workflows/test.yml')
          ? new Response(null, { status })
          : undefined,
    });
    assert.equal(await f.execute(), 1);
    assert.equal(f.outputs.violations, '1');
    assert.match(f.report.violations[0].message, /could not be read/);
    assert.deepEqual(f.report.violations[0].source, {
      file: '.github/workflows/test.yml',
      line: 1,
    });
  });
}

test('a secondary rate limit body remains a failure with an unresolved allowance', async () => {
  const f = fixture({
    config: 'allow-unresolved: ["test.yml:build"]',
    workflow:
      'on: push\njobs:\n  build:\n    uses: external/repo/.github/workflows/remote.yml@' +
      base,
    respond: (url) =>
      url.pathname.includes('/external/repo/')
        ? new Response('You have exceeded a secondary rate limit', {
            status: 403,
            headers: { 'x-ratelimit-remaining': '10' },
          })
        : undefined,
  });
  assert.equal(await f.execute(), 1);
  assert.equal(f.report.violations[0].reason, 'remote-unavailable');
});

test('an unavailable remote remains a failure even with an unresolved allowance', async () => {
  for (const [status, violations] of [
    [408, 1],
    [409, 1],
    [429, 1],
    [500, 1],
    [503, 1],
    [400, 0],
    [401, 0],
    [403, 0],
    [404, 0],
  ] as const) {
    const f = fixture({
      config: 'allow-unresolved: ["test.yml:build"]',
      workflow:
        'on: push\njobs:\n  build:\n    uses: external/repo/.github/workflows/remote.yml@' +
        base,
      respond: (url) =>
        url.pathname.includes('/external/repo/')
          ? new Response(null, { status })
          : undefined,
    });
    assert.equal(await f.execute(), violations, String(status));
    assert.equal(f.report.violations.length, violations, String(status));
    if (violations)
      assert.equal(
        f.report.violations[0].reason,
        'remote-unavailable',
        String(status),
      );
  }
});

test('both forms of self-repository workflow reference read the head commit', async () => {
  const f = fixture({
    workflow:
      'on: push\njobs:\n  dot:\n    uses: ./.github/workflows/reusable.yml\n  dollar:\n    uses: $/.github/workflows/reusable.yml',
    respond: (url) =>
      url.pathname.endsWith('/workflows/reusable.yml')
        ? new Response(workflow.replace('on: push', 'on: workflow_call'))
        : undefined,
  });
  assert.equal(await f.execute(), 0);
  const reads = f.calls.filter((call) =>
    call.url.pathname.endsWith('/workflows/reusable.yml'),
  );
  assert.ok(reads.length > 0);
  assert.ok(reads.every((call) => call.url.searchParams.get('ref') === sha));
});

test('summary encodes punctuation and annotations escape command properties and data', async () => {
  const filename = '[link](x)!,<@user>#42|`code`_&*%.yml';
  const f = fixture({
    listing: [{ name: filename, type: 'file' }],
    workflow:
      `on: push\njobs:\n  "[job]\\n%":\n    runs-on: self-hosted\n  build:\n    runs-on: "![image](x) <https://example.test> @user #42 ` +
      '`code` *em* **strong** | & % \\n' +
      token +
      '"\n',
  });
  assert.equal(await f.execute(), 1);
  assert.equal(f.outputs.violations, '2');
  assert.match(
    f.summary,
    /&#91;link&#93;&#40;x&#41;&#33;&#44;&#60;&#64;user&#62;&#35;42&#124;&#96;code&#96;&#95;&#38;&#42;&#37;&#46;yml/,
  );
  assert.match(f.summary, /&#91;job&#93;/);
  assert.match(
    f.summary,
    /&#33;&#91;image&#93;&#40;x&#41; &#60;https&#58;&#47;&#47;example&#46;test&#62; &#64;user &#35;42/,
  );
  assert.match(f.logs.join('\n'), /%2C.*%25\.yml/);
  assert.match(f.logs.join('\n'), /%0A/);
});

test('large results cap reports, summaries and annotations and count omissions', async () => {
  const jobs = Array.from(
    { length: 130 },
    (_, i) => `  job${i}:\n    runs-on: "${'é'.repeat(3000)}"`,
  ).join('\n');
  const f = fixture({ workflow: `on: push\njobs:\n${jobs}\n` });
  assert.equal(await f.execute(), 1);
  assert.equal(f.outputs.violations, '130');
  assert.ok(Buffer.byteLength(f.outputs.report!) <= 500_000);
  assert.equal(f.report.truncated, true);
  assert.ok(f.report.violations.length > 0 && f.report.violations.length < 130);
  assert.ok(Buffer.byteLength(f.summary) <= 100_000);
  const included = f.summary
    .split('\n')
    .filter((line) => line.startsWith('| &#46;')).length;
  assert.equal(
    f.logs.filter((line) => line.startsWith('::error file=')).length,
    100,
  );
  assert.match(
    f.summary,
    new RegExp(
      `${130 - included} violations omitted\\. 30 annotations omitted\\.`,
    ),
  );
  assert.match(f.logs.at(-1)!, /30 annotations omitted/);
});

for (const [env, message] of [
  [{ GITHUB_REPOSITORY: 'owner/..' }, /GITHUB_REPOSITORY/],
  [{ GITHUB_SHA: 'invalid' }, /GITHUB_SHA/],
  [{ GITHUB_EVENT_NAME: undefined }, /GITHUB_EVENT_NAME/],
  [{ GITHUB_API_URL: 'http://example.test' }, /GitHub API URL/],
  [{ RUNNER_ENVIRONMENT: undefined }, /RUNNER_ENVIRONMENT/],
  [{ INPUT_MODE: token }, /Invalid mode input: \[redacted\]/],
  [{ 'INPUT_REQUIRE-SHA-PINS': 'sometimes' }, /Invalid require-sha-pins input/],
] as const) {
  test(`invalid input ${Object.keys(env)[0]} emits one error without contacting the API`, async () => {
    const f = fixture({ env });
    assert.equal(await f.execute(), 1);
    assert.equal(f.calls.length, 0);
    assert.equal(f.logs.length, 1);
    assert.match(f.logs[0]!, message);
  });
}

test('oversized base config fails as an unreadable policy', async () => {
  const f = fixture({ config: ' '.repeat(2_000_000) });
  assert.equal(await f.execute(), 1);
  assert.match(f.logs.join('\n'), /Unable to read runner-policy config/);
});

test('a runtime failure alone returns 1 and reports zero lint violations', async () => {
  const f = fixture({ env: { RUNNER_ENVIRONMENT: 'self-hosted' } });
  assert.equal(await f.execute(), 1);
  assert.equal(f.outputs.violations, '0');
  assert.equal(f.report.runtime.allowed, false);
  assert.match(f.summary, /denied/);
});

test('a rejected remote redirect fails despite an unresolved exception', async () => {
  const f = fixture({
    config: 'allow-unresolved: ["test.yml:build"]',
    workflow:
      'on: push\njobs:\n  build:\n    uses: external/repo/.github/workflows/remote.yml@' +
      base,
    respond: (url) =>
      url.pathname.includes('/external/repo/')
        ? new Response(null, {
            status: 302,
            headers: { location: 'https://other.example/steal' },
          })
        : undefined,
  });
  assert.equal(await f.execute(), 1);
  assert.equal(f.report.violations[0].reason, 'remote-rejected');
  assert.match(f.report.violations[0].message, /unexpected redirect or commit/);
});

test('early failures publish a redacted report without a violation count', async () => {
  for (const target of ['runner-policy.yml', 'workflows']) {
    const f = fixture({
      respond: (url) =>
        url.pathname.endsWith('/' + target)
          ? new Response(null, { status: 503 })
          : undefined,
    });
    assert.equal(await f.execute(), 1);
    assert.equal(f.outputs.violations, undefined);
    assert.equal(f.report.visibility, 'public');
    assert.equal(f.report.source, 'event');
    assert.equal(f.report.runtime.allowed, true);
    assert.deepEqual(f.report.violations, []);
    assert.deepEqual(f.report.warnings, []);
    assert.equal(f.report.truncated, false);
    assert.match(
      f.report.error,
      target === 'workflows' ? /Workflow directory/ : /runner-policy config/,
    );
  }
  const f = fixture({ config: `bad-${token}: true` });
  assert.equal(await f.execute(), 1);
  assert.match(f.report.error, /\[redacted\]/);
  const success = fixture();
  assert.equal(await success.execute(), 0);
  assert.equal('error' in success.report, false);
});

test('a missing workflow directory needs proof that the tested commit is readable', async () => {
  for (const [answer, expected] of [
    [sha, 0],
    ['c'.repeat(40), 1],
    ['<html>', 1],
    ['', 1],
  ] as const) {
    const f = fixture({
      respond: (url) =>
        url.pathname.endsWith('/contents/.github/workflows')
          ? missing()
          : url.pathname.endsWith(`/commits/${sha}`)
            ? new Response(answer)
            : undefined,
    });
    assert.equal(await f.execute(), expected, answer);
  }
});

test('an early failure report stays small and says when it was shortened', async () => {
  const f = fixture({ config: `? ${'k'.repeat(550_000)}\n: 1` });
  assert.equal(await f.execute(), 1);
  assert.ok(f.report.error.length <= 10_000);
  assert.equal(f.report.truncated, true);
});
