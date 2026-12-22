import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NATIVE_GROUPS_MAX,
  NATIVE_GROUP_NAME_MAX_LENGTH,
  normalizeNativeGroups,
  type Adapter,
  type SessionNativeGroup,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { normalizeWireNativeGroups, sessionSchema } from '../apps/daemon/src/device-wire.ts';

test('normalizeNativeGroups deduplicates, trims, clamps, and strips invalid entries', () => {
  assert.equal(normalizeNativeGroups(undefined), undefined);
  assert.equal(normalizeNativeGroups([]), undefined);

  const oversized = Array.from({ length: NATIVE_GROUPS_MAX + 5 }, (_, i) => ({
    id: `id_${i}`,
    name: `  Group ${i} ${'x'.repeat(NATIVE_GROUP_NAME_MAX_LENGTH)} `,
    kind: 'section' as const,
  }));
  const bounded = normalizeNativeGroups([
    { id: '  ', name: 'empty id', kind: 'section' },
    { id: 'bad_kind', name: 'bad', kind: 'invalid' as unknown as 'section' },
    { id: 'id_0', name: 'First Zero', kind: 'section' },
    ...oversized,
  ]);
  assert.ok(bounded);
  assert.equal(bounded.length, NATIVE_GROUPS_MAX);
  assert.equal(bounded[0].id, 'id_0');
  assert.equal(bounded[0].name, 'First Zero');
  assert.equal(bounded[1].name.length, NATIVE_GROUP_NAME_MAX_LENGTH);
});

test('PierService summary and device-wire sessionSchema pass through sanitized nativeGroups', async () => {
  const rawGroups: SessionNativeGroup[] = [
    { id: 'sec_1', name: '  Sprint Alpha  ', kind: 'section' },
    { id: 'sec_1', name: 'Duplicate ignored', kind: 'section' },
    { id: 'proj_1', name: 'Core Engine', kind: 'project' },
  ];
  const adapter = {
    agent: 'mock',
    async list() {
      return [
        {
          nativeId: 'sess_01',
          title: 'Demo',
          cwd: '/workspace/demo',
          updatedAt: '2026-12-22T12:00:00.000Z',
          nativeGroups: rawGroups,
        },
      ];
    },
    async lookup() {
      throw new Error('unused');
    },
    async read() {
      throw new Error('unused');
    },
    async send() {
      throw new Error('unused');
    },
  } as unknown as Adapter;

  const service = new PierService([{ adapter, source: '/tmp/mock' }], () => true);
  const listed = await service.list();
  assert.equal(listed.sessions.length, 1);
  assert.deepEqual(listed.sessions[0].nativeGroups, [
    { id: 'sec_1', name: 'Sprint Alpha', kind: 'section' },
    { id: 'proj_1', name: 'Core Engine', kind: 'project' },
  ]);

  const parsed = sessionSchema.parse({
    ...listed.sessions[0],
    nativeGroups: normalizeWireNativeGroups(listed.sessions[0].nativeGroups),
  });
  assert.deepEqual(parsed.nativeGroups, [
    { id: 'sec_1', name: 'Sprint Alpha', kind: 'section' },
    { id: 'proj_1', name: 'Core Engine', kind: 'project' },
  ]);
});
