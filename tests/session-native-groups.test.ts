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

test('normalizeNativeGroups deduplicates, trims, clamps, strips control/bidi chars, and drops tainted IDs', () => {
  assert.equal(normalizeNativeGroups(undefined), undefined);
  assert.equal(normalizeNativeGroups([]), undefined);

  const oversized = Array.from({ length: NATIVE_GROUPS_MAX + 5 }, (_, i) => ({
    id: `id_${i}`,
    name: `  Group ${i}\n\r\t\u202E\u200B ${'x'.repeat(NATIVE_GROUP_NAME_MAX_LENGTH)} `,
    kind: 'section' as const,
  }));
  const bounded = normalizeNativeGroups([
    { id: '  ', name: 'empty id', kind: 'section' },
    { id: 'bad\nid', name: 'newline in id rejected', kind: 'section' },
    { id: 'bad\u202Eid', name: 'bidi in id rejected', kind: 'section' },
    { id: 'bad\u0007id', name: 'control char in id rejected', kind: 'section' },
    { id: 'bad_kind', name: 'bad', kind: 'invalid' as unknown as 'section' },
    { id: 'id_0', name: 'First\nZero\u200B\u202E  Title', kind: 'section' },
    ...oversized,
  ]);
  assert.ok(bounded);
  assert.equal(bounded.length, NATIVE_GROUPS_MAX);
  assert.equal(bounded[0].id, 'id_0');
  assert.equal(bounded[0].name, 'First Zero Title');
  assert.equal(bounded[1].name.length, NATIVE_GROUP_NAME_MAX_LENGTH);
  assert.ok(!/[\r\n\u0000-\u001F\u200B-\u200F\u202A-\u202E]/.test(bounded[1].name));
});

test('PierService summary and device-wire sessionSchema sanitize and reject unsafe nativeGroups', async () => {
  const rawGroups: SessionNativeGroup[] = [
    { id: 'sec_1', name: '  Sprint\nAlpha\u202E  ', kind: 'section' },
    { id: 'sec_1', name: 'Duplicate ignored', kind: 'section' },
    { id: 'evil\nid', name: 'Dropped', kind: 'section' },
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

  // Wire schema rejects raw untrusted control characters / newlines / bidi controls directly.
  assert.equal(
    sessionSchema.safeParse({
      ...listed.sessions[0],
      nativeGroups: [{ id: 'sec\n1', name: 'ok', kind: 'section' }],
    }).success,
    false,
  );
  assert.equal(
    sessionSchema.safeParse({
      ...listed.sessions[0],
      nativeGroups: [{ id: 'sec_1', name: 'bad\nline', kind: 'section' }],
    }).success,
    false,
  );
  assert.equal(
    sessionSchema.safeParse({
      ...listed.sessions[0],
      nativeGroups: [{ id: 'sec_1', name: 'bad\u202Ebidi', kind: 'section' }],
    }).success,
    false,
  );
});
