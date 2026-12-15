import test from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/action/run.js';

const sha = 'a'.repeat(40);
const base = 'b'.repeat(40);
const workflow = 'on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n';
function fixture(options: { runtime?: string; config?: string; workflow?: string; event?: string } = {}) {
  const calls: string[] = [];
  const logs: string[] = [];
  const outputs: Record<string, string> = {};
  let summary = '';
  const env = { GITHUB_REPOSITORY: 'owner/repo', GITHUB_SHA: sha, GITHUB_EVENT_NAME: options.event ?? 'pull_request', GITHUB_API_URL: 'https://api.github.com', RUNNER_ENVIRONMENT: options.runtime ?? 'github-hosted', INPUT_TOKEN: 'secret-token' };
  const event = { repository: { visibility: 'public', default_branch: 'main' }, pull_request: { base: { sha: base } } };
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));
    calls.push(url.toString());
    if (url.pathname.endsWith('/runner-policy.yml')) {
      if (!options.config) return new Response(null, { status: 404 });
      return Response.json({ encoding: 'base64', content: Buffer.from(options.config).toString('base64') });
    }
    if (url.pathname.endsWith('/workflows')) return Response.json([{ name: 'test.yml', type: 'symlink' }]);
    if (url.pathname.endsWith('/workflows/test.yml')) return new Response(options.workflow ?? workflow);
    return new Response(null, { status: 404 });
  };
  return { calls, logs, outputs, get summary() { return summary; }, execute: () => run({ env, event, fetch: fetcher, log: line => logs.push(line), output: (name, value) => { outputs[name] = value; }, summary: text => { summary = text; } }) };
}

test('action reads base config and head workflow, reports outputs, and keeps token private', async () => {
  const f = fixture();
  assert.equal(await f.execute(), 0);
  assert.equal(f.outputs.visibility, 'public');
  assert.equal(f.outputs.violations, '0');
  assert.equal(JSON.parse(f.outputs.report!).source, 'event');
  assert.ok(f.calls.some(url => url.includes(`runner-policy.yml?ref=${base}`)));
  assert.ok(f.calls.some(url => url.includes(`test.yml?ref=${sha}`)));
  assert.ok(!JSON.stringify([f.logs, f.outputs, f.summary]).includes('secret-token'));
});

test('runtime failure still lints and escapes summary content', async () => {
  const f = fixture({ runtime: 'self-hosted', workflow: 'on: push\njobs:\n  evil:\n    runs-on: "<self-hosted>|x"\n' });
  assert.equal(await f.execute(), 1);
  assert.equal(f.outputs.violations, '1');
  assert.match(f.logs.join('\n'), /::error::/);
  assert.match(f.summary, /&lt;self-hosted&gt;&#124;x/);
});

test('push reads policy from the default branch and invalid config fails', async () => {
  const f = fixture({ event: 'push', config: 'hosted-labels: [self-hosted]' });
  await assert.rejects(f.execute(), /hosted-labels/);
  assert.ok(f.calls.some(url => url.includes('runner-policy.yml?ref=main')));
});
