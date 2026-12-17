import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * `scale` multiplies the size of the targeted inputs of tasks 1, 2, 4 and 5, so
 * that the measured section is long enough to show a change of a few percent.
 * The #13154-style inputs of task 3 keep their sizes.
 */
export async function generateFixtures(directory, { scale = 1 } = {}) {
  await mkdir(directory, { recursive: true });
  const records = [];

  async function write(name, source) {
    const content = `${source.replaceAll(/\r\n?/g, '\n').replace(/\n*$/, '')}\n`;
    const filePath = path.join(directory, name);
    await writeFile(filePath, content, 'utf8');
    records.push({
      bytes: Buffer.byteLength(content),
      file: name,
      scale,
      sha256: sha256(content),
    });
    return filePath;
  }

  const declarations = Array.from(
    { length: 10_000 * scale },
    (_, index) => `const v${String(index + 1).padStart(6, '0')} = 1;`,
  );
  await write('1-modifiers.ts', declarations.join('\n'));
  await write(
    '2-single-line.ts',
    Array.from(
      { length: 10_000 * scale },
      (_, index) => `const v${String(index + 1).padStart(6, '0')} = 1;`,
    ).join('\n'),
  );
  await write(
    '2-multiline.ts',
    Array.from(
      { length: 10_000 * scale },
      (_, index) => `const v${String(index + 1).padStart(6, '0')} = (\n  1\n);`,
    ).join('\n'),
  );

  for (const count of [1_000, 5_000, 10_000]) {
    await write(
      `3-generics-${count}.ts`,
      Array.from(
        { length: count },
        (_, index) =>
          `export type T${String(index + 1).padStart(6, '0')}<A> = Box<Box<A>>;`,
      ).join('\n'),
    );
  }

  // The generated files described in #13154: many top-level statements that
  // each contain type arguments, type parameters or an export.
  for (const count of [10_000, 40_000]) {
    await write(
      `3-13154-functions-${count}.ts`,
      Array.from(
        { length: count },
        (_, index) =>
          `function f${String(index + 1).padStart(6, '0')}<T>(x: Map<string, T>): Promise<T> { return g<T>(x); }`,
      ).join('\n'),
    );
    await write(
      `3-13154-exports-${count}.ts`,
      Array.from(
        { length: count },
        (_, index) =>
          `export const a${String(index + 1).padStart(6, '0')}: Array<number> = [];`,
      ).join('\n'),
    );
  }

  await write('4-node-maps.ts', declarations.join('\n'));
  await write(
    '5-tokens-comments.tsx',
    Array.from(
      { length: 1_000 * scale },
      (_, index) =>
        `/* leading */ const v${String(index + 1).padStart(6, '0')} = <div>{\`text\`}{/x/.test('x') /* inside */}</div>; // trailing`,
    ).join('\n'),
  );
  await write('6-deeply-copy.ts', 'type foo = ?foo<T> | ?(() => void)?');

  return records;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const directory = process.argv[2];
  if (!directory) {
    throw new Error('Usage: node fixtures.mjs <output-directory> [--scale N]');
  }
  const scaleIndex = process.argv.indexOf('--scale');
  const scale = scaleIndex < 0 ? 1 : Number(process.argv[scaleIndex + 1]);
  if (!Number.isInteger(scale) || scale < 1) {
    throw new Error('--scale must be a positive integer.');
  }
  const records = await generateFixtures(directory, { scale });
  process.stdout.write(`${JSON.stringify(records, null, 2)}\n`);
}
