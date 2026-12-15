import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { run } from './run.js';

async function main() {
  const timer = setTimeout(() => { console.log('::error::Runner policy timed out'); process.exit(1); }, 300000);
  try {
    const path = process.env.GITHUB_EVENT_PATH;
    if (!path || statSync(path).size > 2000000) throw new Error('Missing or oversized GITHUB_EVENT_PATH');
    const event: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const code = await run({ env: process.env, event, fetch: globalThis.fetch, log: console.log, output(name, value) {
      const output = process.env.GITHUB_OUTPUT;
      if (!output) throw new Error('Missing GITHUB_OUTPUT');
      const delimiter = `runner_policy_${randomUUID()}`;
      appendFileSync(output, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
    }, summary(text) {
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
    } });
    process.exitCode = code;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.log(`::error::${message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`);
    process.exitCode = 1;
  } finally { clearTimeout(timer); }
}
void main();
