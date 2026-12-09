import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { cpus, platform, release, arch, availableParallelism } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const sha256 = value => createHash('sha256').update(value).digest('hex');

/**
 * Serializes values so that two equal ASTs always produce the same string:
 * keys are sorted, and BigInt and RegExp values are tagged.
 */
function canonicalReplacer(_key, value) {
  if (typeof value === 'bigint') {
    return { $bigint: value.toString() };
  }
  if (value instanceof RegExp) {
    return { $regexp: String(value) };
  }
  if (value != null && typeof value === 'object' && !Array.isArray(value)) {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = value[key];
    }
    return sorted;
  }
  return value;
}

export function stringifyAst(ast, replacer = canonicalReplacer) {
  return JSON.stringify(ast, replacer);
}

/**
 * Hashes a Program node, including its tokens and comments. The large arrays
 * are hashed item by item so that no single string gets close to the V8 limit.
 */
export function updateAstHash(hash, ast) {
  const { body, comments, tokens, ...rest } = ast;
  hash.update(stringifyAst(rest));
  for (const [name, items] of [
    ['body', body],
    ['comments', comments],
    ['tokens', tokens],
  ]) {
    hash.update(`|${name}:${items == null ? 'none' : items.length}|`);
    for (const item of items ?? []) {
      hash.update(stringifyAst(item));
    }
  }
}

const NON_NODE_KEYS = new Set(['comments', 'loc', 'parent', 'range', 'tokens']);

function* walkNodes(root) {
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    yield node;
    const children = [];
    for (const key of Object.keys(node).sort()) {
      if (NON_NODE_KEYS.has(key)) {
        continue;
      }
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) {
        if (
          child != null &&
          typeof child === 'object' &&
          typeof child.type === 'string'
        ) {
          children.push(child);
        }
      }
    }
    for (let index = children.length - 1; index >= 0; index--) {
      stack.push(children[index]);
    }
  }
}

/**
 * Hashes what both node maps answer for every ESTree node of an AST: the
 * TypeScript node it maps to, and the ESTree node that maps back.
 */
export function updateNodeMapHash(hash, ast, services) {
  const toTs = services?.esTreeNodeToTSNodeMap;
  const toEs = services?.tsNodeToESTreeNodeMap;
  if (!toTs || !toEs) {
    throw new Error('The parser services did not provide both node maps.');
  }
  hash.update(
    JSON.stringify([toTs instanceof WeakMap, toEs instanceof WeakMap]),
  );
  for (const node of walkNodes(ast)) {
    const tsNode = toTs.get(node);
    const back = tsNode == null ? undefined : toEs.get(tsNode);
    hash.update(
      JSON.stringify([
        node.type,
        node.range,
        toTs.has(node),
        tsNode == null ? null : [tsNode.kind, tsNode.pos, tsNode.end],
        back == null ? null : [back.type, back.range, back === node],
      ]),
    );
  }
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

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

// Positive when the change is faster.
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

/**
 * Checks that exactly one copy of the converter was loaded, and that it comes
 * from the checkout under test, so a result can never be measured against the
 * wrong build.
 */
function assertLoadedConverter(requireFromRoot, root) {
  const expected = realpathSync(
    path.join(root, 'packages/typescript-estree/dist/convert.js'),
  );
  const loaded = Object.keys(requireFromRoot.cache)
    .filter(key => /typescript-estree[\\/]dist[\\/]convert\.js$/.test(key))
    .map(key => realpathSync(key));
  if (loaded.length !== 1 || loaded[0] !== expected) {
    throw new Error(
      `Expected only ${expected} to be loaded, but found: ${loaded.join(', ')}`,
    );
  }
  return expected;
}

function createEslintConfig(name, requireFromRoot) {
  const js = requireFromRoot('@eslint/js');
  const tseslint = requireFromRoot('typescript-eslint');
  const parserConfig = {
    files: ['**/*.ts'],
    languageOptions: { parser: tseslint.parser },
  };
  switch (name) {
    case 'no-rules':
      return [parserConfig];
    case 'recommended':
      return [js.configs.recommended, ...tseslint.configs.recommended];
    case 'all-core':
      return [
        parserConfig,
        { files: ['**/*.ts'], rules: js.configs.all.rules },
      ];
    default:
      throw new Error(`Unknown ESLint configuration: ${name}`);
  }
}

/**
 * `deeplyCopy` output still contains TypeScript nodes, which point back at
 * their parents. `modifierFlagsCache` is TypeScript's own cache, and the
 * modifier fast path intentionally stops filling it.
 */
function createCopyReplacer() {
  const seen = new WeakSet();
  return (key, value) => {
    if (key === 'modifierFlagsCache' || key === 'parent') {
      return undefined;
    }
    if (value != null && typeof value === 'object') {
      if (seen.has(value)) {
        return '[Seen]';
      }
      seen.add(value);
    }
    return canonicalReplacer(key, value);
  };
}

function resourceMetrics() {
  return { maxRssKiB: process.resourceUsage().maxRSS };
}

function writeResult(result) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function worker(args) {
  const mode = option('mode', args);
  const root = path.resolve(option('root', args));
  const manifestPath = option('manifest', args);
  const scenario = option('scenario', args);
  const tokens = option('tokens', args) === 'true';
  const comments = option('comments', args) === 'true';
  const nodeMaps = option('node-maps', args) === 'true';
  const verify = option('verify', args) === 'true';
  const eslintConfig = option('eslint-config', args);
  const repeat = Number(option('repeat', args) ?? 10_000);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const corpusDirectory = path.resolve(option('corpus-dir', args) ?? '.');
  const files = getFiles(manifest, corpusDirectory);
  const requireFromRoot = createRequire(path.join(root, 'package.json'));
  const parser = requireFromRoot(
    path.join(root, 'packages/typescript-estree/dist/index.js'),
  );

  if (mode === 'eslint') {
    const { ESLint } = requireFromRoot('eslint');
    // The corpus lives outside the checkouts under test, and flat config
    // ignores every file outside of its base path.
    const eslint = new ESLint({
      cache: false,
      concurrency: 'off',
      cwd: corpusDirectory,
      overrideConfig: createEslintConfig(eslintConfig, requireFromRoot),
      overrideConfigFile: true,
    });
    const started = performance.now();
    const results = await eslint.lintFiles(files.map(file => file.path));
    const operationMs = performance.now() - started;

    let ignoredFileCount = 0;
    let fatalCount = 0;
    for (const result of results) {
      if (result.messages.some(m => m.message.startsWith('File ignored'))) {
        ignoredFileCount++;
      }
      fatalCount += result.messages.filter(m => m.fatal).length;
    }
    if (results.length !== files.length || ignoredFileCount > 0) {
      throw new Error(
        `ESLint did not lint every file: ${results.length} results for ` +
          `${files.length} files, ${ignoredFileCount} ignored.`,
      );
    }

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
    writeResult({
      converterModule: assertLoadedConverter(requireFromRoot, root),
      diagnosticCount: diagnostics.length,
      fatalCount,
      fileCount: files.length,
      ignoredFileCount,
      operationMs,
      outputHash: sha256(JSON.stringify(diagnostics)),
      ...resourceMetrics(),
    });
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
    const operationMs = performance.now() - started;
    const metrics = resourceMetrics();
    let outputHash;
    if (verify) {
      const hash = createHash('sha256');
      updateAstHash(hash, ast);
      updateNodeMapHash(hash, ast, services);
      outputHash = hash.digest('hex');
    }
    writeResult({
      converterModule: assertLoadedConverter(requireFromRoot, root),
      declarationCount: ast.body.length,
      fileCount: 1,
      operationMs,
      outputHash,
      ...metrics,
    });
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
    const operationMs = performance.now() - started;
    const metrics = resourceMetrics();
    let outputHash;
    if (verify) {
      outputHash = sha256(stringifyAst(convertProgram(), createCopyReplacer()));
    }
    writeResult({
      converterModule: assertLoadedConverter(requireFromRoot, root),
      fileCount: 1,
      operationMs,
      outputHash,
      repeat,
      ...metrics,
    });
    return;
  }

  if (mode !== 'parse') {
    throw new Error(`Unknown worker mode: ${mode}`);
  }

  // Read every file first so that only parsing is timed.
  const sources = [];
  for (const file of files) {
    sources.push(await readFile(file.path, 'utf8'));
  }
  const parse = index => {
    const options = {
      comment: comments,
      filePath: files[index].path,
      loc: true,
      preserveNodeMaps: nodeMaps,
      project: false,
      range: true,
      tokens,
    };
    return nodeMaps
      ? parser.parseAndGenerateServices(sources[index], options)
      : { ast: parser.parse(sources[index], options) };
  };

  if (verify) {
    const hash = createHash('sha256');
    for (let index = 0; index < files.length; index++) {
      const { ast, services } = parse(index);
      hash.update(files[index].relativePath);
      updateAstHash(hash, ast);
      if (nodeMaps) {
        updateNodeMapHash(hash, ast, services);
      }
    }
    writeResult({
      converterModule: assertLoadedConverter(requireFromRoot, root),
      fileCount: files.length,
      outputHash: hash.digest('hex'),
    });
    return;
  }

  const started = performance.now();
  for (let index = 0; index < files.length; index++) {
    parse(index);
  }
  const operationMs = performance.now() - started;
  writeResult({
    converterModule: assertLoadedConverter(requireFromRoot, root),
    fileCount: files.length,
    operationMs,
    ...resourceMetrics(),
  });
}

function runWorker(root, scenario, inputManifest, verify) {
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
    '--node-maps',
    String(scenario.nodeMaps ?? false),
    '--verify',
    String(verify),
    '--repeat',
    String(scenario.repeat ?? 10_000),
  ];
  if (scenario.eslintConfig) {
    commandArgs.push('--eslint-config', scenario.eslintConfig);
  }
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
  const corpus = {
    corpusDirectory,
    manifest: corpusManifest,
    verify: true,
  };
  const common = [
    // Tokens, comments and node maps off: the conversion path of the
    // targeted fixtures.
    { ...corpus, mode: 'parse', name: 'vscode-parse-bare' },
    // The options ESLint passes to the parser.
    {
      ...corpus,
      comments: true,
      mode: 'parse',
      name: 'vscode-parse-eslint-options',
      nodeMaps: true,
      tokens: true,
    },
    {
      ...corpus,
      eslintConfig: 'no-rules',
      mode: 'eslint',
      name: 'vscode-eslint-no-rules',
    },
    {
      ...corpus,
      eslintConfig: 'recommended',
      mode: 'eslint',
      name: 'vscode-eslint-recommended',
    },
    ...(task === 'all'
      ? [
          {
            ...corpus,
            eslintConfig: 'all-core',
            mode: 'eslint',
            name: 'vscode-eslint-all-core-rules',
          },
        ]
      : []),
  ];
  const parseTarget = (name, file, options = {}) => ({
    ...options,
    manifest: fixtureManifests[file],
    mode: 'parse',
    name,
    verify: true,
  });
  // The parse options of the reproduction in #13154.
  const generated = { comments: true, tokens: true };

  const targeted = {
    1: [parseTarget('modifier-fast-path-10k', '1-modifiers.ts')],
    2: [
      parseTarget('source-locations-single-line-10k', '2-single-line.ts'),
      parseTarget('source-locations-multiline-10k', '2-multiline.ts'),
    ],
    3: [
      parseTarget('generic-token-lookup-1k', '3-generics-1000.ts'),
      parseTarget('generic-token-lookup-5k', '3-generics-5000.ts'),
      parseTarget('generic-token-lookup-10k', '3-generics-10000.ts'),
      parseTarget(
        'generated-functions-10k',
        '3-13154-functions-10000.ts',
        generated,
      ),
      parseTarget(
        'generated-functions-40k',
        '3-13154-functions-40000.ts',
        generated,
      ),
      parseTarget(
        'generated-exports-10k',
        '3-13154-exports-10000.ts',
        generated,
      ),
      parseTarget(
        'generated-exports-40k',
        '3-13154-exports-40000.ts',
        generated,
      ),
    ],
    4: ['not-queried', 'first-get', 'all-declarations'].map(scenario => ({
      manifest: fixtureManifests['4-node-maps.ts'],
      mode: 'node-maps',
      name: `node-maps-${scenario}-10k`,
      scenario,
      verify: true,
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
        verify: true,
      },
    ],
  };

  const taskScenarios =
    task === 'all' ? Object.values(targeted).flat() : targeted[task];
  if (!taskScenarios) {
    throw new Error(`Unknown task: ${task}`);
  }
  return [...common, ...taskScenarios];
}

async function benchmarkScenario(scenario, baseRoot, changeRoot) {
  const verification = {};
  if (scenario.verify) {
    const base = runWorker(baseRoot, scenario, scenario.manifest, true);
    const change = runWorker(changeRoot, scenario, scenario.manifest, true);
    if (!base.outputHash || base.outputHash !== change.outputHash) {
      throw new Error(`${scenario.name} output differs between revisions.`);
    }
    verification.outputHash = base.outputHash;
    for (const key of [
      'diagnosticCount',
      'fatalCount',
      'fileCount',
      'ignoredFileCount',
    ]) {
      if (base[key] !== change[key]) {
        throw new Error(`${scenario.name} ${key} differs between revisions.`);
      }
      if (base[key] != null) {
        verification[key] = base[key];
      }
    }
  }

  // The first run of each revision only warms the operating system's file cache.
  runWorker(baseRoot, scenario, scenario.manifest, false);
  runWorker(changeRoot, scenario, scenario.manifest, false);

  const order = [
    ['base', baseRoot],
    ['change', changeRoot],
    ['change', changeRoot],
    ['base', baseRoot],
    ['base', baseRoot],
    ['change', changeRoot],
  ];
  const raw = [];
  const converterModules = {};
  for (const [revision, root] of order) {
    const measurement = runWorker(root, scenario, scenario.manifest, false);
    converterModules[revision] = measurement.converterModule;
    raw.push({
      measuredMs: measurement.operationMs,
      processWallMs: measurement.wallMs,
      revision,
      ...(measurement.maxRssKiB == null
        ? {}
        : { maxRssKiB: measurement.maxRssKiB }),
    });
  }

  const times = revision =>
    raw.filter(run => run.revision === revision).map(run => run.measuredMs);
  const baseTimes = times('base');
  const changeTimes = times('change');
  return {
    base: {
      meanMs: mean(baseTimes),
      medianMs: median(baseTimes),
      rawMs: baseTimes,
    },
    change: {
      meanMs: mean(changeTimes),
      medianMs: median(changeTimes),
      rawMs: changeTimes,
    },
    converterModules,
    improvementPercent: calculateChange(median(baseTimes), median(changeTimes)),
    improvementPercentOfMean: calculateChange(
      mean(baseTimes),
      mean(changeTimes),
    ),
    measuredValue: 'operationMs',
    name: scenario.name,
    options: {
      comments: scenario.comments ?? false,
      eslintConfig: scenario.eslintConfig,
      mode: scenario.mode,
      nodeMaps: scenario.nodeMaps ?? false,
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
  const baseTypeScript = packageJson(baseRoot, 'typescript').version;
  const changeTypeScript = packageJson(changeRoot, 'typescript').version;
  if (baseTypeScript !== changeTypeScript) {
    throw new Error(
      `TypeScript differs between revisions: ${baseTypeScript} and ${changeTypeScript}.`,
    );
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
      baseTypeScript,
      changeESLint: packageJson(changeRoot, 'eslint').version,
      changeTypeScript,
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
