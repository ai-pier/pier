import type { EventEmission } from './event-logic.ts';
import type { EventSessionScope } from './event-types.ts';

export interface SqliteEventContext {
  transaction<T>(work: () => T, write?: boolean): T;
  assertPublication(id?: string): void;
  visible(id: string, cwd: string): boolean;
  emit(
    session: EventSessionScope,
    event: EventEmission,
    source?: 'snapshot' | 'native',
    ignoreDuplicate?: boolean,
  ): void;
}
