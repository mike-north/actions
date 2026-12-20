import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { chooseRunners } from './choose.js';

const input = (name: string) =>
  process.env[`INPUT_${name.toUpperCase()}`] ?? '';

function output(name: string, value: string) {
  const path = process.env.GITHUB_OUTPUT;
  if (!path) throw new Error('Missing GITHUB_OUTPUT');
  const delimiter = `choose_runner_${randomUUID()}`;
  appendFileSync(path, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
}

try {
  const chosen = chooseRunners({
    lightOverride: input('light-override'),
    heavyOverride: input('heavy-override'),
    overflowActive: input('overflow-active'),
    hostedLight: input('hosted-light'),
    hostedHeavy: input('hosted-heavy'),
    overflowLight: input('overflow-light'),
    overflowHeavy: input('overflow-heavy'),
    fallback: input('fallback'),
  });
  output('light_runner', chosen.light);
  output('heavy_runner', chosen.heavy);
  console.log(`light: ${chosen.light} (${chosen.source.light})`);
  console.log(`heavy: ${chosen.heavy} (${chosen.source.heavy})`);
} catch (error) {
  console.log(
    `::error::${(error instanceof Error ? error.message : 'Unknown error').replace(/[\r\n%]/g, ' ')}`,
  );
  process.exitCode = 1;
}
