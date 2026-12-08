import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { cpus, platform, release, arch, availableParallelism } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';

const scriptPath = fileURLToPath(import.meta.url);
const sha256 = value => createHash('sha256').update(value).digest('hex');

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
  const parser = require(
    path.join(root, 'packages/typescript-estree/dist/index.js'),
  );

  if (mode === 'eslint') {
    const { ESLint } = requireFromRoot('eslint');
    const js = requireFromRoot('@eslint/js');
    const tseslint = requireFromRoot('typescript-eslint');
    const eslint = new ESLint({
      cache: false,
      cwd: root,
      concurrency: 'off',
      overrideConfig: [js.configs.recommended, ...tseslint.configs.recommended],
      overrideConfigFile: true,
    });
    const results = await eslint.lintFiles(files.map(file => file.path));
    const relativeByPath = new Map(
      files.map(file => [file.path, file.relativePath]),
    );
    const diagnostics = results.flatMap(result =>
      result.messages.map(message => ({
        file:
          relativeByPath.get(result.filePath) ?? path.basename(result.filePath),
        ruleId: message.ruleId,
        severity: message.severity,
        messageId: message.messageId,
        message: message.message,
        line: message.line,
        column: message.column,
        endLine: message.endLine,
        endColumn: message.endColumn,
        fatal: message.fatal,
      })),
    );
    diagnostics.sort((left, right) =>
      `${left.file}:${left.line}:${left.column}:${left.ruleId}`.localeCompare(
        `${right.file}:${right.line}:${right.column}:${right.ruleId}`,
      ),
    );
    process.stdout.write(
      `${JSON.stringify({
        fileCount: files.length,
        diagnosticCount: diagnostics.length,
        diagnosticsHash: sha256(JSON.stringify(diagnostics)),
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
      project: false,
      preserveNodeMaps: true,
      loc: true,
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
    } else if (scenario !== 'unqueried') {
      throw new Error(`Unknown node-map scenario: ${scenario}`);
    }
    process.stdout.write(
      `${JSON.stringify({
        fileCount: 1,
        operationMs: performance.now() - started,
        maxRssKiB: process.resourceUsage().maxRSS,
        declarationCount: ast.body.length,
      })}\n`,
    );
    return;
  }

  if (mode === 'copy' || mode === 'verify-copy') {
    const ts = requireFromRoot('typescript');
    const { Converter } = require(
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
    if (mode === 'verify-copy') {
      process.stdout.write(
        `${JSON.stringify({ copyHash: sha256(JSON.stringify(convertProgram())) })}\n`,
      );
      return;
    }
    const started = performance.now();
    for (let index = 0; index < repeat; index++) {
      convertProgram();
    }
    process.stdout.write(
      `${JSON.stringify({
        fileCount: 1,
        operationMs: performance.now() - started,
        repeat,
        maxRssKiB: process.resourceUsage().maxRSS,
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
      project: false,
      preserveNodeMaps: false,
      range: true,
      tokens,
    });
    if (verify) {
      outputHash.update(file.relativePath);
      outputHash.update(JSON.stringify(ast));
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
      name: 'vscode-parse-no-type-info',
      mode: 'parse',
      manifest: corpusManifest,
      corpusDirectory,
      verify: true,
    },
    {
      name: 'vscode-eslint-recommended',
      mode: 'eslint',
      manifest: corpusManifest,
      corpusDirectory,
      verify: true,
    },
  ];
  const parseTarget = (name, file) => ({
    name,
    mode: 'parse',
    manifest: fixtureManifests[file],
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
    4: ['unqueried', 'first-get', 'all-declarations'].map(scenario => ({
      name: `node-maps-${scenario}-10k`,
      mode: 'node-maps',
      scenario,
      manifest: fixtureManifests['4-node-maps.ts'],
    })),
    5: [
      { name: 'tokens-only-1k', tokens: true, comments: false },
      { name: 'comments-only-1k', tokens: false, comments: true },
      { name: 'tokens-and-comments-1k', tokens: true, comments: true },
      {
        name: 'tokens-and-comments-disabled-1k',
        tokens: false,
        comments: false,
      },
    ].map(options => ({
      ...options,
      mode: 'parse',
      manifest: fixtureManifests['5-tokens-comments.tsx'],
      verify: true,
    })),
    6: [
      {
        name: 'deeply-copy-10k',
        mode: 'copy',
        manifest: fixtureManifests['6-deeply-copy.ts'],
        repeat: 10_000,
        verify: true,
      },
    ],
  };

  return [...common, ...taskScenarios[task]];
}

async function benchmarkScenario(scenario, baseRoot, changeRoot) {
  const verification = {};
  if (scenario.verify) {
    const verifyMode =
      scenario.mode === 'eslint'
        ? 'eslint'
        : scenario.mode === 'copy'
          ? 'verify-copy'
          : 'verify-parse';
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
    const baseHash = base.astHash ?? base.diagnosticsHash ?? base.copyHash;
    const changeHash =
      change.astHash ?? change.diagnosticsHash ?? change.copyHash;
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
      revision,
      processWallMs: measurement.wallMs,
      measuredMs: measurement.operationMs ?? measurement.wallMs,
      ...(measurement.maxRssKiB === undefined
        ? {}
        : { maxRssKiB: measurement.maxRssKiB }),
      ...(measurement.fileCount === undefined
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
    name: scenario.name,
    options: {
      mode: scenario.mode,
      tokens: scenario.tokens ?? false,
      comments: scenario.comments ?? false,
      nodeMapScenario: scenario.scenario,
    },
    measuredValue:
      scenario.mode === 'node-maps' || scenario.mode === 'copy'
        ? 'operationMs'
        : 'processWallMs',
    verification,
    base: { rawMs: baseTimes, medianMs: median(baseTimes) },
    change: { rawMs: changeTimes, medianMs: median(changeTimes) },
    improvementPercent: calculateChange(median(baseTimes), median(changeTimes)),
    raw,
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
    task,
    harnessSha: execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: path.dirname(scriptPath),
      encoding: 'utf8',
    }).trim(),
    baseSha,
    changeSha,
    corpus: {
      repository: corpusManifest.repository,
      revision: corpusManifest.revision,
      fileCount: corpusManifest.files.length,
      manifestSha256: corpusManifest.manifestSha256,
    },
    targetInputs: fixtures,
    environment: {
      node: process.version,
      platform: platform(),
      release: release(),
      arch: arch(),
      cpu: cpus()[0]?.model,
      logicalCpus: availableParallelism(),
      runnerOs: process.env.RUNNER_OS,
      runnerName: process.env.RUNNER_NAME,
      baseTypeScript: packageJson(baseRoot, 'typescript').version,
      changeTypeScript: packageJson(changeRoot, 'typescript').version,
      baseESLint: packageJson(baseRoot, 'eslint').version,
      changeESLint: packageJson(changeRoot, 'eslint').version,
      baseParserModule: path.join(
        baseRoot,
        'packages/typescript-estree/dist/index.js',
      ),
      changeParserModule: path.join(
        changeRoot,
        'packages/typescript-estree/dist/index.js',
      ),
    },
    scenarios: results,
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
    repository: 'microsoft/vscode',
    revision,
    include: ['src/vs/editor/**/*.ts', 'src/vs/base/**/*.ts'],
    files: entries,
    manifestSha256: sha256(JSON.stringify(entries)),
  };
  await writeFile(outputPath, `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(
    `${JSON.stringify({
      revision,
      fileCount: entries.length,
      manifestSha256: manifest.manifestSha256,
    })}\n`,
  );
}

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
