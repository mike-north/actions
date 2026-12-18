const { createHash } = require('node:crypto');
const { appendFileSync } = require('node:fs');
const hash = (value) => createHash('sha256').update(value).digest('hex');
if (process.argv[2] === 'nx') {
  const { WORKFLOW, JOB, MATRIX, PREFIX } = process.env;
  const matrix = JSON.parse(MATRIX || '{}');
  appendFileSync(process.env.GITHUB_OUTPUT, `digest=${hash(JSON.stringify([WORKFLOW, JOB, matrix, PREFIX]))}\n`);
} else if (process.argv[2] === 'ts') {
  appendFileSync(process.env.GITHUB_OUTPUT, `hash=${hash(process.env.TS_RANGE)}\n`);
} else {
  throw new Error('Expected nx or ts');
}
