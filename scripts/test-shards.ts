// Deterministic, fail-closed test-file sharding shared by scripts/test.mjs and
// the CI completeness check. Shards partition one ordered file list into
// disjoint subsets; every shard still runs with --test-concurrency=1, so
// parallelism happens across runners rather than inside one process.

export interface ShardSpec {
  /** 1-based shard index. */
  index: number;
  total: number;
}

const shardPattern = /^(\d+)\/(\d+)$/;

/**
 * Parse `--shard=<index>/<total>` (1-based). Returns undefined for an empty
 * value so callers can distinguish "flag absent" from an explicit shard.
 * Throws on any malformed or out-of-range value instead of silently widening
 * the selection to the full suite.
 */
export function parseShardSpec(value: string | undefined | null): ShardSpec | undefined {
  if (value === undefined || value === null || value.trim() === '') return undefined;
  const match = shardPattern.exec(value.trim());
  if (!match) {
    throw new Error(`Invalid --shard value "${value}": expected <index>/<total> (e.g. 1/3).`);
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(total) ||
    index < 1 ||
    total < 1 ||
    index > total
  ) {
    throw new Error(`Invalid --shard value "${value}": index must be between 1 and total.`);
  }
  return { index, total };
}

/**
 * Partition files into `total` deterministic shards. With optional weights
 * (seconds per file) this is greedy longest-processing-time assignment: files
 * are considered heaviest-first and each goes to the currently lightest
 * shard, breaking ties by shard index. Without weights every file has equal
 * weight, which degenerates to a stable round-robin. Within each shard files
 * are returned sorted so logs stay readable.
 */
export function partitionFiles(
  files: readonly string[],
  total: number,
  weights?: ReadonlyMap<string, number>,
): string[][] {
  if (!Number.isInteger(total) || total < 1) {
    throw new Error(`Invalid shard total: ${String(total)}`);
  }
  const shards: string[][] = Array.from({ length: total }, () => []);
  if (files.length === 0) return shards;

  const weightOf = (file: string): number => {
    const weight = weights?.get(file);
    return typeof weight === 'number' && Number.isFinite(weight) && weight > 0 ? weight : 1;
  };

  const ordered = [...files].sort((a, b) => {
    const weightDiff = weightOf(b) - weightOf(a);
    if (weightDiff !== 0) return weightDiff;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  const loads = new Array<number>(total).fill(0);
  for (const file of ordered) {
    let target = 0;
    for (let i = 1; i < total; i += 1) {
      // Strict comparison keeps the lowest index on exact ties.
      if (loads[i] < loads[target]) target = i;
    }
    shards[target]!.push(file);
    loads[target] += weightOf(file);
  }

  for (const shard of shards) shard.sort();
  return shards;
}

/** Return one validated shard (1-based index) of the file list. */
export function shardFiles(
  files: readonly string[],
  spec: ShardSpec,
  weights?: ReadonlyMap<string, number>,
): string[] {
  return partitionFiles(files, spec.total, weights)[spec.index - 1] ?? [];
}
