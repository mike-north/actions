import { appendFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { escapeCommand, redactToken } from './reporting.js';
import { run } from './run.js';

async function readEvent(path: string | undefined): Promise<unknown> {
  if (!path) throw new Error('Missing GITHUB_EVENT_PATH');
  const eventLimit = 30_000_000;
  const chunks: Buffer[] = [];
  const file = await open(path, 'r');
  let size = 0;
  try {
    for (;;) {
      const chunk = Buffer.allocUnsafe(
        Math.min(64 * 1024, eventLimit + 1 - size),
      );
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > eventLimit)
        throw new Error('Oversized GITHUB_EVENT_PATH payload');
      chunks.push(chunk.subarray(0, bytesRead));
    }
  } finally {
    await file.close();
  }
  const buffer = Buffer.concat(chunks, size);
  try {
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        buffer.subarray(0, size),
      ),
    );
  } catch {
    throw new Error('Malformed JSON in GITHUB_EVENT_PATH');
  }
}

function writeOutput(name: string, value: string) {
  const path = process.env.GITHUB_OUTPUT;
  if (!path) throw new Error('Missing GITHUB_OUTPUT');
  const delimiter = `runner_policy_${randomUUID()}`;
  appendFileSync(path, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
}

async function main() {
  const timer = setTimeout(() => {
    console.log('::error::Runner policy timed out');
    process.exit(1);
  }, 300_000);
  try {
    process.exitCode = await run({
      env: process.env,
      event: await readEvent(process.env.GITHUB_EVENT_PATH),
      fetch: globalThis.fetch,
      log: console.log,
      output: writeOutput,
      summary(text) {
        const path = process.env.GITHUB_STEP_SUMMARY;
        if (path) appendFileSync(path, text);
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    const token = (process.env.INPUT_TOKEN ?? '').trim();
    console.log(`::error::${escapeCommand(redactToken(message, token))}`);
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
  }
}

void main();
