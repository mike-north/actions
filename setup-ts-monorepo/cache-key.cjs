const { createHash } = require('node:crypto');
const { appendFileSync } = require('node:fs');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const canonicalize = (value) => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
};
if (process.argv[2] === 'nx') {
  const { WORKFLOW_REF, JOB, MATRIX, JOB_INDEX, PREFIX } = process.env;
  const workflow = WORKFLOW_REF.slice(0, WORKFLOW_REF.lastIndexOf('@'));
  const matrix = JSON.parse(MATRIX || '{}');
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `digest=${hash(JSON.stringify([workflow, JOB, canonicalize(matrix), JOB_INDEX, PREFIX]))}\n`,
  );
} else if (process.argv[2] === 'ts') {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `hash=${hash(process.env.TS_RANGE)}\n`,
  );
} else {
  throw new Error('Expected nx or ts');
}
