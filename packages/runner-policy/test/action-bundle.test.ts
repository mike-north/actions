import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const bundle = fileURLToPath(
  new URL('../../../../runner-policy/dist/index.js', import.meta.url),
);
const sha = 'a'.repeat(40);
const base = 'b'.repeat(40);
const token = 'bundle-smoke-secret';

function readOutputs(text: string) {
  const outputs: Record<string, string> = {};
  const delimiters = new Set<string>();
  const blocks = /^(\w+)<<(runner_policy_[a-f0-9-]{36})\n([\s\S]*?)\n\2\n/gm;
  let consumed = '';
  for (const [block, name, delimiter, value] of text.matchAll(blocks)) {
    assert.ok(name && delimiter && value !== undefined);
    assert.ok(!Object.hasOwn(outputs, name));
    assert.ok(!delimiters.has(delimiter));
    outputs[name] = value;
    delimiters.add(delimiter);
    consumed += block;
  }
  assert.equal(consumed, text);
  assert.deepEqual(Object.keys(outputs).sort(), [
    'report',
    'violations',
    'visibility',
  ]);
  return outputs;
}

test('checked-in action bundle runs standalone against a local GitHub API', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'runner-policy-smoke-'));
  const requests: { path: string; ref: string | null; auth?: string }[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const ref = url.searchParams.get('ref');
    const path = decodeURIComponent(url.pathname);
    const [, , , repo] = path.split('/');
    requests.push({ path, ref, auth: request.headers.authorization });

    if (
      !['passing', 'failing'].includes(repo ?? '') ||
      request.headers.authorization !== `Bearer ${token}`
    ) {
      response.writeHead(403).end();
    } else if (path.endsWith('/owner/' + repo)) {
      response.end(JSON.stringify({ default_branch: 'main' }));
    } else if (path.endsWith('/commits/heads/main')) {
      response.end(
        request.headers.accept === 'application/vnd.github.sha' ? base : '{}',
      );
    } else if (path.endsWith('/runner-policy.yml') && ref === base) {
      const config = Buffer.from('hosted-labels: [custom-hosted]').toString(
        'base64',
      );
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ encoding: 'base64', content: config }));
    } else if (path.endsWith('/runner-policy.yml') && ref === 'main') {
      // This is a same-named tag. Selecting it would allow the failing repo.
      const config = Buffer.from(
        'hosted-labels: ["@user #42 *runner*"]',
      ).toString('base64');
      response.end(JSON.stringify({ encoding: 'base64', content: config }));
    } else if (path.endsWith('/workflows') && ref === sha) {
      response.end(
        JSON.stringify([{ name: '[job]@user#42.yml', type: 'symlink' }]),
      );
    } else if (
      path.endsWith('/workflows/[job]@user#42.yml') &&
      ref === sha &&
      request.headers.accept === 'application/vnd.github.raw+json'
    ) {
      const runner =
        repo === 'passing' ? 'custom-hosted' : '@user #42 *runner*';
      response.end(`on: push\njobs:\n  build:\n    runs-on: "${runner}"\n`);
    } else {
      response.writeHead(404).end();
    }
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    for (const repo of ['passing', 'failing']) {
      const firstRequest = requests.length;
      const eventPath = join(directory, `${repo}-event.json`);
      const outputPath = join(directory, `${repo}-output`);
      const summaryPath = join(directory, `${repo}-summary`);
      await writeFile(
        eventPath,
        JSON.stringify({
          repository: { visibility: 'public', default_branch: 'main' },
          commits: Array.from({ length: 1800 }, () => ({
            message: 'x'.repeat(1900),
          })),
        }),
      );
      const child = await new Promise<{
        code: unknown;
        stdout: string;
        stderr: string;
      }>((resolve) => {
        execFile(
          'node',
          [bundle],
          {
            cwd: directory,
            timeout: 10_000,
            env: {
              PATH: process.env.PATH,
              GITHUB_API_URL: `http://127.0.0.1:${address.port}`,
              GITHUB_EVENT_NAME: 'push',
              GITHUB_EVENT_PATH: eventPath,
              GITHUB_OUTPUT: outputPath,
              GITHUB_STEP_SUMMARY: summaryPath,
              GITHUB_REPOSITORY: `owner/${repo}`,
              GITHUB_SHA: sha,
              RUNNER_ENVIRONMENT: 'github-hosted',
              INPUT_TOKEN: token,
            },
          },
          (error, stdout, stderr) =>
            resolve({ code: error ? error.code : 0, stdout, stderr }),
        );
      });

      const failure = repo === 'failing';
      assert.equal(child.code, failure ? 1 : 0, child.stdout + child.stderr);
      assert.equal(child.stderr, '');
      const rawOutput = await readFile(outputPath, 'utf8');
      const summary = await readFile(summaryPath, 'utf8');
      for (const value of [child.stdout, child.stderr, rawOutput, summary]) {
        assert.ok(
          !value.includes(token),
          'credential appeared in action output',
        );
      }
      const output = readOutputs(rawOutput);
      assert.equal(output.visibility, 'public');
      assert.equal(output.violations, failure ? '1' : '0');
      const report = JSON.parse(output.report!);
      assert.equal(report.visibility, 'public');
      assert.equal(report.source, 'event');
      assert.equal(report.runtime.allowed, true);
      assert.equal(report.violations.length, failure ? 1 : 0);
      assert.deepEqual(report.warnings, []);
      assert.equal(report.truncated, false);
      assert.match(child.stdout, /take effect after they are merged/);
      assert.match(summary, /## Runner policy/);
      if (failure) {
        assert.match(child.stdout, /::error file=/);
        assert.match(summary, /&#91;job&#93;&#64;user&#35;42&#46;yml/);
        assert.match(summary, /&#64;user &#35;42 &#42;runner&#42;/);
      } else {
        assert.doesNotMatch(child.stdout, /::error/);
        assert.match(summary, /0 violations omitted/);
      }
      const repoRequests = requests.slice(firstRequest);
      assert.deepEqual(
        repoRequests.map((request) => request.ref),
        [null, null, base, sha, sha, sha],
      );
      assert.ok(
        repoRequests.every((request) => request.auth === `Bearer ${token}`),
      );
    }
  } finally {
    try {
      if (server.listening)
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});
