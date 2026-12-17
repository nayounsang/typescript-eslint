/* eslint-disable no-mixed-operators -- numeric formulas are written as in the references */
/**
 * Small statistics helpers for the ESTree benchmark: sample summaries, a
 * seeded bootstrap, an exact Mann-Whitney test, the A/A noise floor, and the
 * run order of a paired measurement.
 */

export function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Linear interpolation between order statistics; `fraction` is in [0, 1]. */
export function percentile(values, fraction) {
  const sorted = [...values].sort((left, right) => left - right);
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

/** mulberry32: a small seeded generator, so every report can be reproduced. */
export function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A 32-bit seed from a string (FNV-1a). */
export function seedFromString(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Run order of a paired measurement: `runs` measurements of each revision, in
 * ABBA and BAAB blocks whose orientation is chosen by a seeded generator. A
 * trailing half block is a single pair. The order is balanced, and each
 * revision runs `runs` times.
 */
export function buildOrder(runs, seed = 1) {
  const random = createRandom(seed);
  const order = [];
  while (order.length + 4 <= runs * 2) {
    order.push(
      ...(random() < 0.5
        ? ['base', 'change', 'change', 'base']
        : ['change', 'base', 'base', 'change']),
    );
  }
  if (order.length < runs * 2) {
    order.push(...(random() < 0.5 ? ['base', 'change'] : ['change', 'base']));
  }
  return order;
}

function changePercent(base, change) {
  const baseMedian = median(base);
  return ((median(change) - baseMedian) / baseMedian) * 100;
}

function resample(values, random) {
  const sample = new Array(values.length);
  for (let index = 0; index < values.length; index++) {
    sample[index] = values[Math.floor(random() * values.length)];
  }
  return sample;
}

/**
 * Change of the median time in percent (negative means faster) with a
 * percentile bootstrap interval. Both samples are resampled independently.
 */
export function bootstrapChange(
  base,
  change,
  { confidence = 0.95, iterations = 10_000, seed = 1 } = {},
) {
  const random = createRandom(seed);
  const draws = new Array(iterations);
  for (let index = 0; index < iterations; index++) {
    draws[index] = changePercent(
      resample(base, random),
      resample(change, random),
    );
  }
  const tail = (1 - confidence) / 2;
  return {
    draws,
    estimate: changePercent(base, change),
    high: percentile(draws, 1 - tail),
    low: percentile(draws, tail),
  };
}

/**
 * Two-sided Mann-Whitney U test. The p-value is exact when there are no ties
 * and the samples are small, and a normal approximation with a tie correction
 * and continuity correction otherwise.
 */
export function mannWhitneyP(first, second) {
  const n = first.length;
  const m = second.length;
  const combined = [
    ...first.map(value => ({ group: 0, value })),
    ...second.map(value => ({ group: 1, value })),
  ].sort((left, right) => left.value - right.value);

  // Midranks.
  const ranks = new Array(combined.length);
  const tieSizes = [];
  for (let start = 0; start < combined.length;) {
    let end = start;
    while (
      end + 1 < combined.length &&
      combined[end + 1].value === combined[start].value
    ) {
      end++;
    }
    const rank = (start + end) / 2 + 1;
    for (let index = start; index <= end; index++) {
      ranks[index] = rank;
    }
    tieSizes.push(end - start + 1);
    start = end + 1;
  }
  let rankSum = 0;
  for (let index = 0; index < combined.length; index++) {
    if (combined[index].group === 0) {
      rankSum += ranks[index];
    }
  }
  const u = rankSum - (n * (n + 1)) / 2;
  const hasTies = tieSizes.some(size => size > 1);

  if (!hasTies && n * m <= 2_000) {
    // counts[u] = number of arrangements with statistic u, by the recurrence
    // f(n, m, u) = f(n - 1, m, u - m) + f(n, m - 1, u).
    const memo = new Map();
    const count = (a, b) => {
      const key = a * 1_000 + b;
      const cached = memo.get(key);
      if (cached) {
        return cached;
      }
      let result;
      if (a === 0 || b === 0) {
        result = [1];
      } else {
        const withLast = count(a - 1, b);
        const withoutLast = count(a, b - 1);
        result = new Array(a * b + 1).fill(0);
        for (let value = 0; value < withoutLast.length; value++) {
          result[value] += withoutLast[value];
        }
        for (let value = 0; value < withLast.length; value++) {
          result[value + b] += withLast[value];
        }
      }
      memo.set(key, result);
      return result;
    };
    const distribution = count(n, m);
    const total = distribution.reduce((sum, value) => sum + value, 0);
    const lowerTail = Math.min(u, n * m - u);
    let tail = 0;
    for (let value = 0; value <= lowerTail; value++) {
      tail += distribution[value];
    }
    return Math.min(1, (2 * tail) / total);
  }

  const total = n + m;
  const tieTerm = tieSizes.reduce((sum, size) => sum + size ** 3 - size, 0);
  const variance =
    ((n * m) / 12) * (total + 1 - tieTerm / (total * (total - 1)));
  if (variance === 0) {
    return 1;
  }
  const z = (Math.abs(u - (n * m) / 2) - 0.5) / Math.sqrt(variance);
  return Math.min(1, 2 * (1 - normalCdf(z)));
}

function normalCdf(z) {
  // Abramowitz-Stegun 7.1.26 on erf.
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
      t +
      0.254829592) *
    t;
  const erf = 1 - poly * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

/**
 * The change in percent that two measurements of the same build still show,
 * as the 95th percentile of the absolute bootstrap change of A/A samples.
 */
export function noiseFloor(base, change, options) {
  const { draws } = bootstrapChange(base, change, options);
  return percentile(
    draws.map(draw => Math.abs(draw)),
    0.95,
  );
}

/**
 * The rule is fixed before the data is seen. `effect` when the interval
 * excludes zero and the estimate is beyond the noise floor, `none` when the
 * interval includes zero and stays within the tolerance, else `unclear`.
 */
export function judge({ estimate, high, low }, floor, tolerance = 2) {
  const excludesZero = low > 0 || high < 0;
  if (excludesZero && Math.abs(estimate) > floor) {
    return 'effect';
  }
  if (!excludesZero && low >= -tolerance && high <= tolerance) {
    return 'none';
  }
  return 'unclear';
}
