import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadRules, scanText } from '../src/scan.js';
import { parseHits } from '../src/transient.js';

const yaml = `patterns:
  - pattern: {name: AWS key, regex: 'AKIA[0-9A-Z]{16}', confidence: high}
  - pattern: {name: Loose host, regex: '[a-z]+\\.internal', confidence: low}
  - pattern: {name: Broken, regex: '(unclosed', confidence: high}
  - pattern: {name: Insensitive, regex: '(?i)secretword', confidence: high}
`;

test('loadRules filters by confidence and skips bad regexes', () => {
  const { rules, skipped } = loadRules(yaml, 'high');
  assert.deepEqual(rules.map((r) => r.name), ['AWS key', 'Insensitive']);
  assert.equal(skipped, 1);
  assert.equal(loadRules(yaml, 'low').rules.length, 3);
});

test('scanText reports line and rule but never the match', () => {
  const { rules } = loadRules(yaml, 'high');
  const found = scanText('a.md', 'fine\nkey: AKIAABCDEFGHIJKLMNOP\nSECRETWORD', rules);
  assert.deepEqual(found, [{ file: 'a.md', line: 2, rule: 'AWS key' }, { file: 'a.md', line: 3, rule: 'Insensitive' }]);
  assert.ok(!JSON.stringify(found).includes('AKIAABCDEFGHIJKLMNOP'));
});

test('parseHits tolerates prose around JSON and garbage', () => {
  assert.deepEqual(parseHits('Here: [{"line": 3, "text": "dated status"}]'), [{ line: 3, text: 'dated status' }]);
  assert.deepEqual(parseHits('no issues'), []);
  assert.deepEqual(parseHits('[{"x":1}]'), []);
});
