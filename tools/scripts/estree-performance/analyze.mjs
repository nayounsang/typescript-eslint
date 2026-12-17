import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  bootstrapChange,
  mannWhitneyP,
  median,
  noiseFloor,
  judge,
  seedFromString,
} from './stats.mjs';

const VERDICT_LABELS = {
  effect: '효과 있음',
  few: '표본 부족',
  none: '효과 없음',
  unclear: '판단 불가',
};

async function findResultFiles(input) {
  const info = await stat(input);
  if (!info.isDirectory()) {
    return [input];
  }
  const found = [];
  for (const entry of await readdir(input, { withFileTypes: true })) {
    const full = path.join(input, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await findResultFiles(full)));
    } else if (/^results(-[a-z]+)?\.json$/.test(entry.name)) {
      found.push(full);
    }
  }
  return found.sort();
}

export async function loadResults(inputs) {
  const files = [];
  for (const input of inputs) {
    files.push(...(await findResultFiles(input)));
  }
  return Promise.all(
    files.map(async file => ({
      file,
      result: JSON.parse(await readFile(file, 'utf8')),
    })),
  );
}

/**
 * Pools the samples of one scenario across jobs. Every sample is divided by the
 * median of that job's base samples, so jobs that ran on different machines
 * can be pooled: only the ratio between the revisions of one job matters.
 */
export function poolScenario(
  results,
  taskKey,
  name,
  measuredValue,
  field = 'measuredMs',
) {
  const base = [];
  const change = [];
  let jobs = 0;
  for (const { result } of results) {
    if (taskKey != null && result.task !== taskKey) {
      continue;
    }
    const scenario = result.scenarios.find(
      item =>
        item.name === name &&
        (measuredValue == null || item.measuredValue === measuredValue),
    );
    if (!scenario) {
      continue;
    }
    const pick = revision =>
      scenario.raw
        .filter(run => run.revision === revision)
        .map(run => run[field]);
    const baseSamples = pick('base');
    const changeSamples = pick('change');
    if (
      baseSamples.some(value => typeof value !== 'number') ||
      changeSamples.some(value => typeof value !== 'number')
    ) {
      continue;
    }
    const reference = median(baseSamples);
    base.push(...baseSamples.map(value => value / reference));
    change.push(...changeSamples.map(value => value / reference));
    jobs++;
  }
  return { base, change, jobs };
}

/**
 * One row per (task, scenario). The change is in percent of the median time
 * (negative is faster). `floorFor(name)` supplies the A/A noise floor.
 */
export function summarize(
  results,
  aaResults = [],
  { defaultFloor = 2, iterations = 10_000, minSamples = 5 } = {},
) {
  const rows = [];
  const keys = new Map();
  for (const { result } of results) {
    for (const scenario of result.scenarios) {
      keys.set(
        `${result.task}\u0000${scenario.name}\u0000${scenario.measuredValue}`,
        [result.task, scenario.name, scenario.measuredValue],
      );
    }
  }
  const aaNames = new Set(
    aaResults.flatMap(({ result }) =>
      result.scenarios.map(scenario => scenario.name),
    ),
  );

  for (const [task, name, measuredValue] of keys.values()) {
    const pooled = poolScenario(results, task, name, measuredValue);
    if (pooled.base.length < 2 || pooled.change.length < 2) {
      continue;
    }
    const seed = seedFromString(`${task}:${name}`);
    const interval = bootstrapChange(pooled.base, pooled.change, {
      iterations,
      seed,
    });
    let floor = defaultFloor;
    let floorSource = 'default';
    if (aaNames.has(name)) {
      const aaPooled = poolScenario(aaResults, undefined, name, measuredValue);
      if (aaPooled.base.length >= 2 && aaPooled.change.length >= 2) {
        floor = noiseFloor(aaPooled.base, aaPooled.change, {
          iterations,
          seed,
        });
        floorSource = 'a/a';
      }
    }

    const cpu = poolScenario(results, task, name, measuredValue, 'cpuMs');
    const cpuEstimate =
      cpu.base.length >= 2 && cpu.change.length >= 2
        ? bootstrapChange(cpu.base, cpu.change, { iterations, seed }).estimate
        : undefined;

    rows.push({
      baseMedian: median(pooled.base),
      changeMedian: median(pooled.change),
      cpuEstimate,
      estimate: interval.estimate,
      floor,
      floorSource,
      high: interval.high,
      jobs: pooled.jobs,
      low: interval.low,
      measuredValue,
      name,
      nBase: pooled.base.length,
      nChange: pooled.change.length,
      p: mannWhitneyP(pooled.base, pooled.change),
      task,
      // The bootstrap of a few samples is too narrow to rest a verdict on.
      verdict:
        Math.min(pooled.base.length, pooled.change.length) < minSamples
          ? 'few'
          : judge(interval, floor),
    });
  }
  const order = { all: 7 };
  rows.sort(
    (left, right) =>
      (order[left.task] ?? Number(left.task)) -
        (order[right.task] ?? Number(right.task)) ||
      left.name.localeCompare(right.name),
  );
  return rows;
}

const percent = value => `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;

export function toMarkdown(rows) {
  const lines = [
    '| 작업 | 측정 대상 | 지표 | 변화율 (95% 신뢰구간) | p | 노이즈 하한 | CPU 시간 변화율 | 표본 (Before+After, job) | 판정 |',
    '| ---- | --------- | ---- | -------------------: | -: | ----------: | --------------: | ----------------------- | ---- |',
  ];
  for (const row of rows) {
    const direction =
      row.cpuEstimate == null
        ? '-'
        : percent(row.cpuEstimate) +
          (Math.sign(row.cpuEstimate) === Math.sign(row.estimate)
            ? ''
            : ' (방향 다름)');
    lines.push(
      `| ${row.task} | ${row.name} | ${row.measuredValue} | ${percent(row.estimate)} [${percent(row.low)}, ${percent(row.high)}] | ${row.p.toFixed(3)} | ±${row.floor.toFixed(2)}%${row.floorSource === 'default' ? ' (기본값)' : ''} | ${direction} | ${row.nBase}+${row.nChange}, ${row.jobs} | ${VERDICT_LABELS[row.verdict]} |`,
    );
  }
  return `${lines.join('\n')}\n`;
}

function listOption(name) {
  const values = [];
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index++) {
    if (args[index] === `--${name}`) {
      while (index + 1 < args.length && !args[index + 1].startsWith('--')) {
        values.push(args[++index]);
      }
    }
  }
  return values;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const inputs = listOption('results');
  if (inputs.length === 0) {
    throw new Error(
      'Usage: analyze.mjs --results <dir|file>... [--aa <dir|file>...] [--output file] [--format markdown|json]',
    );
  }
  const results = (await loadResults(inputs)).filter(
    ({ result }) => !result.aa,
  );
  const aaResults = (await loadResults(listOption('aa'))).filter(
    ({ result }) => result.aa,
  );
  const rows = summarize(results, aaResults);
  const format = listOption('format')[0] ?? 'markdown';
  const text =
    format === 'json' ? `${JSON.stringify(rows, null, 2)}\n` : toMarkdown(rows);
  const output = listOption('output')[0];
  if (output) {
    await writeFile(output, text);
  } else {
    process.stdout.write(text);
  }
}
