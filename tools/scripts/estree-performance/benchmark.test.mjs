import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { stringifyAst } from './benchmark.mjs';
import { generateFixtures, sha256 } from './fixtures.mjs';

test('AST hashing serializes BigInt values without colliding with strings', () => {
  assert.equal(stringifyAst({ value: 123n }), '{"value":{"$bigint":"123"}}');
  assert.notEqual(
    stringifyAst({ value: 123n }),
    stringifyAst({ value: '123' }),
  );
});

test('generated target inputs match the pinned shapes and hashes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'estree-perf-'));
  try {
    const fixtures = await generateFixtures(directory);
    assert.equal(fixtures.length, 9);
    for (const fixture of fixtures) {
      const content = await readFile(
        path.join(directory, fixture.file),
        'utf8',
      );
      assert.equal(sha256(content), fixture.sha256);
      assert.equal(content.endsWith('\n'), true);
      assert.equal(content.includes('\r'), false);
    }

    assert.equal(
      (await readFile(path.join(directory, '1-modifiers.ts'), 'utf8'))
        .trim()
        .split('\n').length,
      10_000,
    );
    assert.equal(
      (await readFile(path.join(directory, '2-multiline.ts'), 'utf8'))
        .trim()
        .split('\n').length,
      30_000,
    );
    assert.equal(
      (await readFile(path.join(directory, '3-generics-10000.ts'), 'utf8'))
        .trim()
        .split('\n').length,
      10_000,
    );
    assert.equal(
      (await readFile(path.join(directory, '5-tokens-comments.tsx'), 'utf8'))
        .trim()
        .split('\n').length,
      1_000,
    );
    assert.match(
      await readFile(path.join(directory, '1-modifiers.ts'), 'utf8'),
      /^const v000001 = 1;\nconst v000002 = 1;/,
    );
    assert.match(
      await readFile(path.join(directory, '2-multiline.ts'), 'utf8'),
      /^const v000001 = \(\n {2}1\n\);\nconst v000002 = \(/,
    );
    assert.match(
      await readFile(path.join(directory, '3-generics-1000.ts'), 'utf8'),
      /^export type T000001<A> = Box<Box<A>>;/,
    );
    assert.match(
      await readFile(path.join(directory, '5-tokens-comments.tsx'), 'utf8'),
      /^\/\* leading \*\/ const v000001 = <div>\{`text`\}\{\/x\/.test\('x'\) \/\* inside \*\/\}<\/div>; \/\/ trailing/,
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
