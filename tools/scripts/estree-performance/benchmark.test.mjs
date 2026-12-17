import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { summarize, toMarkdown } from './analyze.mjs';
import { scenariosFor, stringifyAst, updateAstHash } from './benchmark.mjs';
import { generateFixtures, sha256 } from './fixtures.mjs';
import {
  bootstrapChange,
  buildOrder,
  judge,
  mannWhitneyP,
  median,
  noiseFloor,
  percentile,
} from './stats.mjs';

test('AST hashing serializes BigInt values without colliding with strings', () => {
  assert.equal(stringifyAst({ value: 123n }), '{"value":{"$bigint":"123"}}');
  assert.notEqual(
    stringifyAst({ value: 123n }),
    stringifyAst({ value: '123' }),
  );
});

test('AST hashing ignores key order and tells RegExp values apart', () => {
  // eslint-disable-next-line perfectionist/sort-objects -- the order is the point
  assert.equal(stringifyAst({ a: 1, b: 2 }), stringifyAst({ b: 2, a: 1 }));
  assert.notEqual(stringifyAst({ value: /a/u }), stringifyAst({ value: /b/u }));

  const digest = ast => {
    const hash = createHash('sha256');
    updateAstHash(hash, ast);
    return hash.digest('hex');
  };
  const program = { body: [{ type: 'A' }], comments: [], tokens: [] };
  assert.equal(digest(program), digest({ ...program }));
  assert.notEqual(digest(program), digest({ ...program, tokens: undefined }));
  assert.notEqual(
    digest(program),
    digest({ ...program, comments: [{ type: 'B' }] }),
  );
});

test('generated target inputs match the pinned shapes and hashes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'estree-perf-'));
  try {
    const fixtures = await generateFixtures(directory);
    assert.equal(fixtures.length, 13);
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
    assert.equal(
      (
        await readFile(
          path.join(directory, '3-13154-functions-40000.ts'),
          'utf8',
        )
      )
        .trim()
        .split('\n').length,
      40_000,
    );
    assert.match(
      await readFile(
        path.join(directory, '3-13154-functions-10000.ts'),
        'utf8',
      ),
      /^function f000001<T>\(x: Map<string, T>\): Promise<T> \{ return g<T>\(x\); \}\nfunction f000002</,
    );
    assert.match(
      await readFile(path.join(directory, '3-13154-exports-10000.ts'), 'utf8'),
      /^export const a000001: Array<number> = \[\];\nexport const a000002/,
    );
    assert.match(
      await readFile(path.join(directory, '5-tokens-comments.tsx'), 'utf8'),
      /^\/\* leading \*\/ const v000001 = <div>\{`text`\}\{\/x\/.test\('x'\) \/\* inside \*\/\}<\/div>; \/\/ trailing/,
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test('run order is balanced, seeded, and made of ABBA blocks', () => {
  for (const runs of [1, 2, 3, 5, 10]) {
    const order = buildOrder(runs, 7);
    assert.equal(order.length, runs * 2);
    assert.equal(order.filter(revision => revision === 'base').length, runs);
    assert.deepEqual(order, buildOrder(runs, 7));
  }
  // Every four runs, two of each revision, mirrored.
  const order = buildOrder(8, 3);
  for (let index = 0; index < order.length; index += 4) {
    const block = order.slice(index, index + 4).join(',');
    assert.match(block, /^(base,change,change,base|change,base,base,change)$/);
  }
});

test('median change, bootstrap and Mann-Whitney behave on known samples', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(percentile([1, 2, 3, 4, 5], 0.5), 3);
  assert.equal(percentile([1, 2, 3, 4], 0.25), 1.75);

  // Fully separated samples: p = 2 / C(6, 3) and 2 / C(8, 4).
  assert.ok(Math.abs(mannWhitneyP([1, 2, 3], [4, 5, 6]) - 0.1) < 1e-12);
  const expected = 2 / 70;
  assert.ok(
    Math.abs(mannWhitneyP([1, 2, 3, 4], [5, 6, 7, 8]) - expected) < 1e-12,
  );
  assert.equal(mannWhitneyP([1, 3, 5], [2, 4, 6]) > 0.5, true);
  // Ties fall back to the normal approximation.
  assert.equal(mannWhitneyP([1, 1, 1], [1, 1, 1]), 1);

  const base = [100, 101, 99, 100, 102, 98];
  const faster = base.map(value => value * 0.9);
  const interval = bootstrapChange(base, faster, {
    iterations: 2_000,
    seed: 5,
  });
  assert.ok(Math.abs(interval.estimate + 10) < 1e-9);
  assert.ok(
    interval.low < interval.estimate && interval.estimate < interval.high,
  );
  assert.ok(interval.high < 0);
  assert.deepEqual(
    interval,
    bootstrapChange(base, faster, { iterations: 2_000, seed: 5 }),
  );
});

test('the verdict follows the rule that is fixed in advance', () => {
  assert.equal(judge({ estimate: -10, high: -8, low: -12 }, 2), 'effect');
  // The interval excludes zero but the change stays within the noise.
  assert.equal(judge({ estimate: -1, high: -0.5, low: -1.5 }, 2), 'unclear');
  assert.equal(judge({ estimate: 0.2, high: 1, low: -1 }, 2), 'none');
  assert.equal(judge({ estimate: 1, high: 6, low: -4 }, 2), 'unclear');
});

test('the noise floor of identical samples is small', () => {
  const samples = [100, 101, 99, 100.5, 99.5, 100.2];
  const floor = noiseFloor(samples, samples, { iterations: 2_000, seed: 3 });
  assert.ok(floor < 2);
  const noisy = [100, 130, 90, 120, 95, 110];
  assert.ok(noiseFloor(noisy, noisy, { iterations: 2_000, seed: 3 }) > floor);
});

test('scenario samples from different jobs are pooled by ratio', () => {
  const job = (scale, ratio) => ({
    result: {
      scenarios: [
        {
          measuredValue: 'operationMs',
          name: 's',
          raw: [
            ...[100, 101, 99].map(value => ({
              measuredMs: value * scale,
              revision: 'base',
            })),
            ...[100, 101, 99].map(value => ({
              measuredMs: value * scale * ratio,
              revision: 'change',
            })),
          ],
        },
      ],
      task: '1',
    },
  });
  // A job that is twice as slow in absolute terms must not change the result.
  const rows = summarize([job(1, 0.8), job(2, 0.8)], [], { iterations: 1_000 });
  assert.equal(rows.length, 1);
  assert.ok(Math.abs(rows[0].estimate + 20) < 1e-9);
  assert.equal(rows[0].jobs, 2);
  assert.equal(rows[0].verdict, 'effect');
  assert.match(toMarkdown(rows), /효과 있음/);
});

test('scenario names follow the target input scale', () => {
  const names = (task, scale) =>
    scenariosFor(task, 'corpus.json', '.', {}, scale).map(
      scenario => scenario.name,
    );
  assert.ok(names('1', 1).includes('modifier-fast-path-10k'));
  assert.ok(names('1', 10).includes('modifier-fast-path-100k'));
  assert.ok(names('4', 10).includes('node-maps-first-get-100k'));
  assert.ok(names('5', 10).includes('tokens-and-comments-10k'));
  assert.ok(names('6', 10).includes('deeply-copy-100k'));
  // Task 8 uses the token and comment inputs, task 7 only the common ones.
  assert.deepEqual(names('8', 10), names('5', 10));
  assert.equal(names('7', 1).length, 4);
  // The all-inclusive tasks list every name once.
  for (const task of ['all', 'aa', 'ref']) {
    const list = names(task, 10);
    assert.equal(new Set(list).size, list.length);
  }
  assert.ok(names('ref', 1).includes('vscode-eslint-all-core-rules'));
  assert.ok(!names('aa', 1).includes('vscode-eslint-all-core-rules'));
  assert.throws(() => names('9', 1), /Unknown task/);
});

test('a verdict needs enough samples', () => {
  const job = {
    result: {
      scenarios: [
        {
          measuredValue: 'operationMs',
          name: 's',
          raw: [100, 101, 99].flatMap(value => [
            { measuredMs: value, revision: 'base' },
            { measuredMs: value * 0.8, revision: 'change' },
          ]),
        },
      ],
      task: '1',
    },
  };
  const [row] = summarize([job], [], { iterations: 500 });
  assert.equal(row.verdict, 'few');
  const [relaxed] = summarize([job], [], { iterations: 500, minSamples: 3 });
  assert.equal(relaxed.verdict, 'effect');
});
