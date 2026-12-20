import { appendFileSync } from 'node:fs';
import { route, type Unit } from './overflow.js';

const input = (name: string) =>
  (process.env[`INPUT_${name.toUpperCase()}`] ?? '').trim();

async function main() {
  const token = input('token');
  try {
    const owner = input('owner');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(owner))
      throw new Error('Input owner must be an organization login');
    const allowance = Number(input('allowance'));
    if (!input('allowance') || !Number.isFinite(allowance) || allowance <= 0)
      throw new Error('Input allowance must be a positive number');
    const unit = (input('unit') || 'usd').toLowerCase();
    if (unit !== 'usd' && unit !== 'minutes')
      throw new Error('Input unit must be usd or minutes');
    const variable = input('variable') || 'CI_OVERFLOW_ACTIVE';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable))
      throw new Error('Input variable is not a valid variable name');
    if (!token) throw new Error('Input token is required');
    const result = await route({
      fetch: globalThis.fetch,
      apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
      token,
      owner,
      allowance,
      unit: unit as Unit,
      variable,
      dryRun: input('dry-run').toLowerCase() === 'true',
      now: new Date(),
      log: console.log,
    });
    const out = process.env.GITHUB_OUTPUT;
    if (out)
      appendFileSync(
        out,
        `active=${result.active}\nchanged=${result.changed}\nused=${result.used}\n`,
      );
  } catch (error) {
    const message = (error instanceof Error ? error.message : 'Unknown error')
      .split(token || '\0')
      .join('***')
      .replace(/[\r\n%]/g, ' ');
    console.log(
      `::error::Overflow router failed and left the variable unchanged: ${message}`,
    );
    process.exitCode = 1;
  }
}
void main();
