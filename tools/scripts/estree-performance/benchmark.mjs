import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { cpus, platform, release, arch, availableParallelism } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const sha256 = value => createHash('sha256').update(value).digest('hex');

export function stringifyAst(ast) {
  return JSON.stringify(ast, (_key, value) =>
    typeof value === 'bigint' ? { $bigint: value.toString() } : value,
  );
}

function option(name, args = process.argv.slice(3)) {
  const index = args.indexOf(`--${name}`);
  return index < 0 ? undefined : args[index + 1];
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function calculateChange(base, change) {
  return ((base - change) / base) * 100;
}

function packageJson(root, packageName) {
  return createRequire(path.join(root, 'package.json'))(
    `${packageName}/package.json`,
  );
}

function getFiles(manifest, corpusDirectory) {
  return manifest.files.map(file => ({
    path: path.isAbsolute(file.path)
      ? file.path
      : path.join(corpusDirectory, file.path),
    relativePath: file.relativePath ?? file.path,
  }));
}

function makeFileManifest(records, directory) {
  return {
    files: records.map(record => ({
      path: path.join(directory, record.file),
      relativePath: record.file,
      sha256: record.sha256,
    })),
  };
}

async function worker(args) {
  const mode = option('mode', args);
  const root = path.resolve(option('root', args));
  const manifestPath = option('manifest', args);
  const scenario = option('scenario', args);
  const tokens = option('tokens', args) === 'true';
  const comments = option('comments', args) === 'true';
  const repeat = Number(option('repeat', args) ?? 10_000);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const files = getFiles(manifest, option('corpus-dir', args) ?? '');
  const requireFromRoot = createRequire(path.join(root, 'package.json'));
  const parser = requireFromRoot(
    path.join(root, 'packages/typescript-estree/dist/index.js'),
  );

  if (mode === 'eslint') {
    const { ESLint } = requireFromRoot('eslint');
    const js = requireFromRoot('@eslint/js');
    const tseslint = requireFromRoot('typescript-eslint');
    const eslint = new ESLint({
      cache: false,
      concurrency: 'off',
      cwd: root,
      overrideConfig: [js.configs.recommended, ...tseslint.configs.recommended],
      overrideConfigFile: true,
    });
    const results = await eslint.lintFiles(files.map(file => file.path));
    const relativeByPath = new Map(
      files.map(file => [file.path, file.relativePath]),
    );
    const diagnostics = results.flatMap(result =>
      result.messages.map(message => ({
        column: message.column,
        endColumn: message.endColumn,
        endLine: message.endLine,
        fatal: message.fatal,
        file:
          relativeByPath.get(result.filePath) ?? path.basename(result.filePath),
        line: message.line,
        message: message.message,
        messageId: message.messageId,
        ruleId: message.ruleId,
        severity: message.severity,
      })),
    );
    diagnostics.sort((left, right) =>
      `${left.file}:${left.line}:${left.column}:${left.ruleId}`.localeCompare(
        `${right.file}:${right.line}:${right.column}:${right.ruleId}`,
      ),
    );
    process.stdout.write(
      `${JSON.stringify({
        diagnosticCount: diagnostics.length,
        diagnosticsHash: sha256(JSON.stringify(diagnostics)),
        fileCount: files.length,
      })}\n`,
    );
    return;
  }

  if (mode === 'node-maps') {
    const file = files[0];
    const source = await readFile(file.path, 'utf8');
    const started = performance.now();
    const { ast, services } = parser.parseAndGenerateServices(source, {
      filePath: file.path,
      loc: true,
      preserveNodeMaps: true,
      project: false,
      range: true,
    });
    if (scenario === 'first-get') {
      const tsNode = services.esTreeNodeToTSNodeMap.get(ast.body[0]);
      if (!tsNode || !services.tsNodeToESTreeNodeMap.get(tsNode)) {
        throw new Error('The first node map lookup did not find its entry.');
      }
    } else if (scenario === 'all-declarations') {
      for (const node of ast.body) {
        const tsNode = services.esTreeNodeToTSNodeMap.get(node);
        if (!tsNode || !services.tsNodeToESTreeNodeMap.get(tsNode)) {
          throw new Error(`A node map entry is missing for ${node.type}.`);
        }
      }
    } else if (scenario !== 'not-queried') {
      throw new Error(`Unknown node-map scenario: ${scenario}`);
    }
    process.stdout.write(
      `${JSON.stringify({
        declarationCount: ast.body.length,
        fileCount: 1,
        maxRssKiB: process.resourceUsage().maxRSS,
        operationMs: performance.now() - started,
      })}\n`,
    );
    return;
  }

  if (mode === 'copy') {
    const ts = requireFromRoot('typescript');
    const { Converter } = requireFromRoot(
      path.join(root, 'packages/typescript-estree/dist/convert.js'),
    );
    const source = await readFile(files[0].path, 'utf8');
    const ast = ts.createSourceFile(
      'deeply-copy.ts',
      source,
      ts.ScriptTarget.ESNext,
      true,
      ts.ScriptKind.TSX,
    );
    function fakeUnknownKind(node) {
      ts.forEachChild(node, fakeUnknownKind);
      node.kind = ts.SyntaxKind.UnparsedPrologue;
    }
    ts.forEachChild(ast, fakeUnknownKind);
    const converter = new Converter(ast);
    const convertProgram = converter.convertProgram.bind(converter);
    const started = performance.now();
    for (let index = 0; index < repeat; index++) {
      convertProgram();
    }
    process.stdout.write(
      `${JSON.stringify({
        fileCount: 1,
        maxRssKiB: process.resourceUsage().maxRSS,
        operationMs: performance.now() - started,
        repeat,
      })}\n`,
    );
    return;
  }

  const verify = mode === 'verify-parse';
  if (mode !== 'parse' && !verify) {
    throw new Error(`Unknown worker mode: ${mode}`);
  }

  const outputHash = verify ? createHash('sha256') : undefined;
  for (const file of files) {
    const source = await readFile(file.path, 'utf8');
    const ast = parser.parse(source, {
      comment: comments,
      filePath: file.path,
      loc: true,
      preserveNodeMaps: false,
      project: false,
      range: true,
      tokens,
    });
    if (verify) {
      outputHash.update(file.relativePath);
      outputHash.update(stringifyAst(ast));
    }
  }

  process.stdout.write(
    `${JSON.stringify({
      fileCount: files.length,
      ...(verify ? { astHash: outputHash.digest('hex') } : {}),
    })}\n`,
  );
}

function runWorker(root, scenario, inputManifest) {
  const commandArgs = [
    scriptPath,
    'worker',
    '--mode',
    scenario.mode,
    '--root',
    root,
    '--manifest',
    inputManifest,
    '--scenario',
    scenario.scenario ?? '',
    '--tokens',
    String(scenario.tokens ?? false),
    '--comments',
    String(scenario.comments ?? false),
    '--repeat',
    String(scenario.repeat ?? 10_000),
  ];
  if (scenario.corpusDirectory) {
    commandArgs.push('--corpus-dir', scenario.corpusDirectory);
  }

  const started = performance.now();
  const result = spawnSync(process.execPath, commandArgs, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30 * 60 * 1000,
  });
  const wallMs = performance.now() - started;
  if (result.error || result.status !== 0) {
    throw new Error(
      `Worker failed in ${root}: ${result.error?.message ?? result.stderr ?? result.status}`,
    );
  }
  return { ...JSON.parse(result.stdout), wallMs };
}

function scenariosFor(task, corpusManifest, corpusDirectory, fixtureManifests) {
  const common = [
    {
      corpusDirectory,
      manifest: corpusManifest,
      mode: 'parse',
      name: 'vscode-parse-no-type-info',
      verify: true,
    },
    {
      corpusDirectory,
      manifest: corpusManifest,
      mode: 'eslint',
      name: 'vscode-eslint-recommended',
      verify: true,
    },
  ];
  const parseTarget = (name, file) => ({
    manifest: fixtureManifests[file],
    mode: 'parse',
    name,
    verify: true,
  });

  const taskScenarios = {
    1: [parseTarget('modifier-fast-path-10k', '1-modifiers.ts')],
    2: [
      parseTarget('source-locations-single-line-10k', '2-single-line.ts'),
      parseTarget('source-locations-multiline-10k', '2-multiline.ts'),
    ],
    3: [
      parseTarget('generic-token-lookup-1k', '3-generics-1000.ts'),
      parseTarget('generic-token-lookup-5k', '3-generics-5000.ts'),
      parseTarget('generic-token-lookup-10k', '3-generics-10000.ts'),
    ],
    4: ['not-queried', 'first-get', 'all-declarations'].map(scenario => ({
      manifest: fixtureManifests['4-node-maps.ts'],
      mode: 'node-maps',
      name: `node-maps-${scenario}-10k`,
      scenario,
    })),
    5: [
      { comments: false, name: 'tokens-only-1k', tokens: true },
      { comments: true, name: 'comments-only-1k', tokens: false },
      { comments: true, name: 'tokens-and-comments-1k', tokens: true },
      {
        comments: false,
        name: 'tokens-and-comments-disabled-1k',
        tokens: false,
      },
    ].map(options => ({
      ...options,
      manifest: fixtureManifests['5-tokens-comments.tsx'],
      mode: 'parse',
      verify: true,
    })),
    6: [
      {
        manifest: fixtureManifests['6-deeply-copy.ts'],
        mode: 'copy',
        name: 'deeply-copy-10k',
        repeat: 10_000,
      },
    ],
  };

  return [...common, ...taskScenarios[task]];
}

async function benchmarkScenario(scenario, baseRoot, changeRoot) {
  const verification = {};
  if (scenario.verify) {
    const verifyMode = scenario.mode === 'eslint' ? 'eslint' : 'verify-parse';
    const base = runWorker(
      baseRoot,
      { ...scenario, mode: verifyMode },
      scenario.manifest,
    );
    const change = runWorker(
      changeRoot,
      { ...scenario, mode: verifyMode },
      scenario.manifest,
    );
    const baseHash = base.astHash ?? base.diagnosticsHash;
    const changeHash = change.astHash ?? change.diagnosticsHash;
    if (baseHash !== changeHash) {
      throw new Error(`${scenario.name} output differs between revisions.`);
    }
    verification.outputHash = baseHash;
  }

  runWorker(baseRoot, scenario, scenario.manifest);
  runWorker(changeRoot, scenario, scenario.manifest);

  const order = [
    ['base', baseRoot],
    ['change', changeRoot],
    ['change', changeRoot],
    ['base', baseRoot],
    ['base', baseRoot],
    ['change', changeRoot],
  ];
  const raw = [];
  for (const [revision, root] of order) {
    const measurement = runWorker(root, scenario, scenario.manifest);
    raw.push({
      measuredMs: measurement.operationMs ?? measurement.wallMs,
      processWallMs: measurement.wallMs,
      revision,
      ...(measurement.maxRssKiB == null
        ? {}
        : { maxRssKiB: measurement.maxRssKiB }),
      ...(measurement.fileCount == null
        ? {}
        : { fileCount: measurement.fileCount }),
    });
  }

  const baseTimes = raw
    .filter(run => run.revision === 'base')
    .map(run => run.measuredMs);
  const changeTimes = raw
    .filter(run => run.revision === 'change')
    .map(run => run.measuredMs);
  return {
    base: { medianMs: median(baseTimes), rawMs: baseTimes },
    change: { medianMs: median(changeTimes), rawMs: changeTimes },
    improvementPercent: calculateChange(median(baseTimes), median(changeTimes)),
    measuredValue:
      scenario.mode === 'node-maps' || scenario.mode === 'copy'
        ? 'operationMs'
        : 'processWallMs',
    name: scenario.name,
    options: {
      comments: scenario.comments ?? false,
      mode: scenario.mode,
      nodeMapScenario: scenario.scenario,
      tokens: scenario.tokens ?? false,
    },
    raw,
    verification,
  };
}

async function runBenchmark() {
  const baseRoot = path.resolve(option('base-root'));
  const changeRoot = path.resolve(option('change-root'));
  const task = option('task');
  const corpusDirectory = path.resolve(option('corpus-dir'));
  const corpusManifestPath = path.resolve(option('corpus-manifest'));
  const fixturesDirectory = path.resolve(option('fixtures-dir'));
  const fixtures = JSON.parse(
    await readFile(option('fixtures-manifest'), 'utf8'),
  );
  const outputPath = path.resolve(option('output'));
  const corpusManifest = JSON.parse(await readFile(corpusManifestPath, 'utf8'));
  for (const file of corpusManifest.files) {
    const content = await readFile(path.join(corpusDirectory, file.path));
    if (sha256(content) !== file.sha256) {
      throw new Error(`VS Code corpus input changed: ${file.path}`);
    }
  }
  for (const fixture of fixtures) {
    const content = await readFile(path.join(fixturesDirectory, fixture.file));
    if (sha256(content) !== fixture.sha256) {
      throw new Error(`Target input changed: ${fixture.file}`);
    }
  }
  const fixtureManifests = Object.fromEntries(
    fixtures.map(record => [
      record.file,
      makeFileManifest([record], fixturesDirectory),
    ]),
  );
  const fixtureManifestPaths = new Map();
  for (const [name, manifest] of Object.entries(fixtureManifests)) {
    const manifestPath = path.join(
      path.dirname(outputPath),
      `.estree-perf-${task}-${name}.json`,
    );
    await writeFile(manifestPath, JSON.stringify(manifest));
    fixtureManifestPaths.set(name, manifestPath);
  }

  const corpusInputPath = path.join(
    path.dirname(outputPath),
    `.estree-perf-${task}-vscode.json`,
  );
  const absoluteCorpusManifest = {
    files: corpusManifest.files.map(file => ({
      path: file.path,
      relativePath: file.path,
    })),
  };
  await writeFile(corpusInputPath, JSON.stringify(absoluteCorpusManifest));

  const scenarioDefinitions = scenariosFor(
    task,
    corpusInputPath,
    corpusDirectory,
    Object.fromEntries(fixtureManifestPaths),
  );
  const results = [];
  for (const scenario of scenarioDefinitions) {
    results.push(await benchmarkScenario(scenario, baseRoot, changeRoot));
  }

  const baseSha = execFileSync('git', ['-C', baseRoot, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  const changeSha = execFileSync(
    'git',
    ['-C', changeRoot, 'rev-parse', 'HEAD'],
    {
      encoding: 'utf8',
    },
  ).trim();
  const result = {
    baseSha,
    changeSha,
    corpus: {
      fileCount: corpusManifest.files.length,
      manifestSha256: corpusManifest.manifestSha256,
      repository: corpusManifest.repository,
      revision: corpusManifest.revision,
    },
    environment: {
      arch: arch(),
      baseESLint: packageJson(baseRoot, 'eslint').version,
      baseParserModule: path.join(
        baseRoot,
        'packages/typescript-estree/dist/index.js',
      ),
      baseTypeScript: packageJson(baseRoot, 'typescript').version,
      changeESLint: packageJson(changeRoot, 'eslint').version,
      changeParserModule: path.join(
        changeRoot,
        'packages/typescript-estree/dist/index.js',
      ),
      changeTypeScript: packageJson(changeRoot, 'typescript').version,
      cpu: cpus()[0]?.model,
      logicalCpus: availableParallelism(),
      node: process.version,
      platform: platform(),
      release: release(),
      runnerName: process.env.RUNNER_NAME,
      runnerOs: process.env.RUNNER_OS,
    },
    harnessSha: execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: path.dirname(scriptPath),
      encoding: 'utf8',
    }).trim(),
    scenarios: results,
    targetInputs: fixtures,
    task,
  };
  await writeFile(outputPath, `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

async function createCorpusManifest() {
  const corpusDirectory = path.resolve(option('corpus-dir'));
  const outputPath = path.resolve(option('output'));
  const revision = execFileSync(
    'git',
    ['-C', corpusDirectory, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' },
  ).trim();
  if (process.env.VSCODE_SHA && revision !== process.env.VSCODE_SHA) {
    throw new Error(
      `VS Code checkout is ${revision}, expected ${process.env.VSCODE_SHA}.`,
    );
  }
  const files = execFileSync(
    'git',
    [
      '-C',
      corpusDirectory,
      'ls-files',
      '-z',
      '--',
      'src/vs/editor',
      'src/vs/base',
    ],
    { encoding: 'utf8' },
  )
    .split('\0')
    .filter(file => file.endsWith('.ts'))
    .sort();
  const entries = [];
  for (const file of files) {
    const content = await readFile(path.join(corpusDirectory, file));
    entries.push({ path: file, sha256: sha256(content) });
  }
  const manifest = {
    files: entries,
    include: ['src/vs/editor/**/*.ts', 'src/vs/base/**/*.ts'],
    manifestSha256: sha256(JSON.stringify(entries)),
    repository: 'microsoft/vscode',
    revision,
  };
  await writeFile(outputPath, `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(
    `${JSON.stringify({
      fileCount: entries.length,
      manifestSha256: manifest.manifestSha256,
      revision,
    })}\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  const command = process.argv[2];
  if (command === 'worker') {
    await worker(process.argv.slice(3));
  } else if (command === 'manifest') {
    await createCorpusManifest();
  } else if (command === 'run') {
    await runBenchmark();
  } else {
    throw new Error(
      'Usage: benchmark.mjs manifest|run|worker [--name value ...]',
    );
  }
}
