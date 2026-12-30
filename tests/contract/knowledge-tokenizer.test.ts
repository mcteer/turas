import assert from 'node:assert/strict';
import test from 'node:test';
import { countTokens } from '../../src/worker/knowledge-tokenizer.ts';

// OpenAI tiktoken 0.12.0 CoreBPE.encode_ordinary, cl100k_base ranks 223921b7.
test('unit-v1 matches independent ordinary text counts without interpreting control strings', () => {
  assert.equal(process.versions.unicode, '17.0');
  const fixtures = [
    'hello world',
    '<|endoftext|>',
    'Café',
    'Cafe\u0301',
    '👩🏽‍💻',
    'v1.2.3 != v1.2.4',
    '| 名 | العربية |\n| A | 人 |',
    'x'.repeat(2000),
    ...[511, 512, 513].map((n) => ' a'.repeat(n)),
  ];
  const expected = [2, 7, 3, 3, 10, 13, 15, 250, 511, 512, 513];
  assert.deepEqual(fixtures.map(countTokens), expected);
  assert.deepEqual(fixtures.map(countTokens), expected);
});
