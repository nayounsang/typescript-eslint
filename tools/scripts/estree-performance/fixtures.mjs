import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export async function generateFixtures(directory) {
  await mkdir(directory, { recursive: true });
  const records = [];

  async function write(name, source) {
    const content = `${source.replaceAll(/\r\n?/g, '\n').replace(/\n*$/, '')}\n`;
    const filePath = path.join(directory, name);
    await writeFile(filePath, content, 'utf8');
    records.push({
      file: name,
      sha256: sha256(content),
      bytes: Buffer.byteLength(content),
    });
    return filePath;
  }

  const declarations = Array.from(
    { length: 10_000 },
    (_, index) => `const v${String(index + 1).padStart(6, '0')} = 1;`,
  );
  await write('1-modifiers.ts', declarations.join('\n'));
  await write(
    '2-single-line.ts',
    Array.from(
      { length: 10_000 },
      (_, index) => `const v${String(index + 1).padStart(6, '0')} = 1;`,
    ).join('\n'),
  );
  await write(
    '2-multiline.ts',
    Array.from(
      { length: 10_000 },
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

  await write('4-node-maps.ts', declarations.join('\n'));
  await write(
    '5-tokens-comments.tsx',
    Array.from(
      { length: 1_000 },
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
    throw new Error('Usage: node fixtures.mjs <output-directory>');
  }
  const records = await generateFixtures(directory);
  process.stdout.write(`${JSON.stringify(records, null, 2)}\n`);
}
