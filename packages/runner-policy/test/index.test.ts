import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPrivateLike } from '../src/index.js';

test('internal repos are treated as private', () => {
  assert.equal(isPrivateLike('internal'), true);
  assert.equal(isPrivateLike('private'), true);
  assert.equal(isPrivateLike('public'), false);
});
