import type { PierService } from '@ai-pier/core/service';
import type { StoredEventRow } from './storage/event-types.ts';

/** Historical events stay immutable. Consumers apply today's device-local ownership ledger. */
export async function canonicalEventRows(
  service: PierService,
  rows: readonly StoredEventRow[],
): Promise<StoredEventRow[]> {
  await service.refreshOwnershipLedger();
  return rows.filter(
    ({ cwd, event }) =>
      event.source === 'plugin' ||
      event.sessionId.startsWith('device.') ||
      service.visibleRecord(event.sessionId, cwd),
  );
}
