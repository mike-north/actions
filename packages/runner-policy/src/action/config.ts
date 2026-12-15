import { isMap, parseDocument } from 'yaml';
import { isCommit, validRef } from '../references.js';
import { validateYaml } from '../yaml-validation.js';
import type { createRepositoryAccess } from './github.js';
import { isPinLevel, isRecord, pinLevels, type Pins, type readInputs } from './inputs.js';

interface Config {
  hostedLabels?: string[];
  knownLabels?: string[];
  allowUnresolved?: string[];
  pins: Pins;
}

type Repository = ReturnType<typeof createRepositoryAccess>;
type Inputs = ReturnType<typeof readInputs>;

function list(key: string, value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.trim())) {
    throw new Error(`Invalid config key ${key}: expected a list of nonempty strings`);
  }
  return value;
}

function parseConfig(text: string): Config {
  const config: Config = { pins: 'warn' };
  if (!text.trim()) return config;
  const doc = parseDocument(text, { uniqueKeys: false });
  if (doc.errors.length) throw new Error(`Invalid runner-policy config: ${doc.errors[0]!.message}`);
  if (doc.contents === null) return config;
  if (!isMap(doc.contents)) throw new Error('runner-policy config must be a mapping');
  const invalid = validateYaml(doc.contents, alias => alias.resolve(doc));
  if (invalid) throw new Error(`Invalid runner-policy config: ${invalid.message}`);

  const value: Record<string, unknown> = doc.toJS();
  for (const [key, item] of Object.entries(value)) {
    switch (key) {
      case 'require-sha-pins':
        if (!isPinLevel(item)) throw new Error(`Invalid config key ${key}: expected off, warn, or error`);
        config.pins = item;
        break;
      case 'hosted-labels':
        config.hostedLabels = list(key, item);
        if (config.hostedLabels.some(entry => entry.trim().toLowerCase() === 'self-hosted')) {
          throw new Error('Invalid hosted-labels entry: self-hosted');
        }
        break;
      case 'known-labels':
        config.knownLabels = list(key, item);
        break;
      case 'allow-unresolved':
        config.allowUnresolved = list(key, item);
        for (const entry of config.allowUnresolved) {
          if (!/^[^/:\r\n]+\.ya?ml:[A-Za-z_][A-Za-z0-9_-]*$/.test(entry) || entry.includes('..')) {
            throw new Error(`Invalid allow-unresolved entry: ${entry}`);
          }
        }
        break;
      default:
        throw new Error(`Unknown config key: ${key}`);
    }
  }
  return config;
}

async function baseRef({ eventName, event, repository }: Inputs, github: Repository): Promise<string> {
  let sha: unknown;
  if (/^pull_request(?:_|$)/.test(eventName)) {
    const pr = event.pull_request;
    sha = isRecord(pr) && isRecord(pr.base) ? pr.base.sha : undefined;
  } else if (eventName === 'merge_group') {
    sha = isRecord(event.merge_group) ? event.merge_group.base_sha : undefined;
  } else {
    const validBranch = (branch: unknown): branch is string => typeof branch === 'string' && validRef(branch);
    const branch = validBranch(repository.default_branch)
      ? repository.default_branch
      : (await github.getMetadata()).default_branch;
    if (!validBranch(branch)) throw new Error('Unable to determine the default branch for runner-policy config');
    return `refs/heads/${branch}`;
  }
  if (typeof sha !== 'string' || !isCommit(sha)) throw new Error('Missing or invalid trusted base commit SHA for runner-policy config');
  return sha;
}

export async function loadConfig(inputs: Inputs, github: Repository, log: (line: string) => void) {
  const ref = await baseRef(inputs, github);
  const base = await github.readConfig(ref);
  const config = parseConfig(base ?? '');
  const pins = inputs.pins;
  if (pins) {
    if (pinLevels.indexOf(pins) < pinLevels.indexOf(config.pins)) {
      log('::notice::The require-sha-pins input cannot loosen the base policy and was ignored.');
    } else {
      config.pins = pins;
    }
  }

  const head = await github.readConfig(inputs.sha).then(text => ({ text }), () => undefined);
  if (head && head.text !== base) {
    log('::notice::Changes to .github/runner-policy.yml take effect after they are merged.');
  }
  return config;
}
