import { lint } from '../lint.js';
import { checkRuntime } from '../runtime.js';
import { resolveVisibility, VisibilityContradiction } from '../visibility.js';
import { loadConfig } from './config.js';
import { createRepositoryAccess } from './github.js';
import { readInputs, type Env } from './inputs.js';
import {
  errorReport,
  escapeCommand,
  publish,
  redactToken,
  type Sinks,
} from './reporting.js';

export interface Dependencies extends Sinks {
  env: Env;
  event: unknown;
  fetch: typeof fetch;
}

export async function run(deps: Dependencies): Promise<number> {
  const token = (deps.env.INPUT_TOKEN ?? '').trim();
  const log = (line: string) => deps.log(redactToken(line, token));
  let visibility: Awaited<ReturnType<typeof resolveVisibility>> | undefined;
  let runtime: ReturnType<typeof checkRuntime> | undefined;
  try {
    const inputs = readInputs(deps.env, deps.event);
    const github = createRepositoryAccess(inputs, token, deps.fetch);
    visibility = await resolveVisibility(inputs.event, github.getMetadata, {
      mode: inputs.mode,
    });
    deps.output('visibility', visibility.visibility);
    if (visibility.source === 'mode') {
      log(
        '::warning::Repository visibility could not be verified; using mode input.',
      );
    }

    runtime = checkRuntime(inputs.environment, visibility.visibility);
    if (!runtime.allowed)
      log(`::error::${escapeCommand(redactToken(runtime.message, token))}`);

    const config = await loadConfig(inputs, github, log);
    const entryFiles = await github.listWorkflows();
    const workflows = new Map(
      await Promise.all(
        entryFiles.map(
          async (file) =>
            [
              file,
              await github.readWorkflow(file).catch(() => undefined),
            ] as const,
        ),
      ),
    );
    const result = await lint({
      visibility: visibility.visibility,
      entryFiles,
      readFile: (file) =>
        workflows.has(file)
          ? Promise.resolve(workflows.get(file))
          : github.readWorkflow(file),
      readRemote: github.reader,
      classifyOptions: {
        hostedLabels: config.hostedLabels,
        knownLabels: config.knownLabels,
        overflowLabels: config.overflowLabels,
      },
      allowUnresolved: config.allowUnresolved,
      requireShaPins: config.pins,
      unavailable: 'error',
    });

    publish({ ...deps, log }, visibility, runtime, result, token);
    return runtime.allowed && result.violations.length === 0 ? 0 : 1;
  } catch (error) {
    if (error instanceof VisibilityContradiction)
      deps.output('visibility', error.visibility);
    const message = error instanceof Error ? error.message : 'Unknown error';
    if (visibility && runtime) {
      deps.output('report', errorReport(visibility, runtime, message, token));
    }
    log(`::error::${escapeCommand(redactToken(message, token))}`);
    return 1;
  }
}
