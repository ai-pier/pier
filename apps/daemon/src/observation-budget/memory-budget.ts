export interface Stage1MemoryBudgets {
  readonly catalogProjectionBytes: number;
  readonly marksBaselineBytes: number;
  readonly searchObservationBytes: number;
  readonly connectionsFramesBytes: number;
  readonly imagesInFlightBytes: number;
}

/**
 * Initial Stage-1 Daemon memory sub-budgets from Wave 8 governance:
 * Catalog/Projection 32 MiB, Marks 24 MiB, Search/Observation 48 MiB,
 * Connections/Frames 32 MiB, Images in-flight 32 MiB.
 */
export const STAGE1_DAEMON_MEMORY_BUDGETS: Stage1MemoryBudgets = Object.freeze({
  catalogProjectionBytes: 32 * 1024 * 1024,
  marksBaselineBytes: 24 * 1024 * 1024,
  searchObservationBytes: 48 * 1024 * 1024,
  connectionsFramesBytes: 32 * 1024 * 1024,
  imagesInFlightBytes: 32 * 1024 * 1024,
});

export interface NonOverlappingMemoryBreakdown {
  readonly rssBytes: number;
  readonly heapTotalBytes: number;
  readonly heapUsedBytes: number;
  /** External native memory excluding ArrayBuffers (prevents double-counting V8 external). */
  readonly externalNonArrayBufferBytes: number;
  readonly arrayBuffersBytes: number;
  readonly totalJsAndExternalBytes: number;
}

/**
 * Captures `process.memoryUsage()` without double-counting `arrayBuffers` inside `external`.
 */
export function snapshotMemoryBreakdown(
  usage: NodeJS.MemoryUsage = process.memoryUsage(),
): NonOverlappingMemoryBreakdown {
  const externalNonArrayBufferBytes = Math.max(0, usage.external - usage.arrayBuffers);
  return {
    rssBytes: usage.rss,
    heapTotalBytes: usage.heapTotal,
    heapUsedBytes: usage.heapUsed,
    externalNonArrayBufferBytes,
    arrayBuffersBytes: usage.arrayBuffers,
    totalJsAndExternalBytes: usage.heapUsed + usage.external,
  };
}

/** Estimates UTF-16 + object overhead bytes for one cached mark baseline row. */
export function estimateMarkRowBytes(row: {
  id: string;
  digest: string;
  status: string | null;
  turn_id: string | null;
}): number {
  return (
    96 +
    row.id.length * 2 +
    row.digest.length * 2 +
    (row.status ? row.status.length * 2 : 0) +
    (row.turn_id ? row.turn_id.length * 2 : 0)
  );
}
