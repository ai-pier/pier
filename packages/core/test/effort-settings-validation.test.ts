import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError, type Adapter, type NativeSession, type ReplyModels } from '../src/index.ts';
import { PierService } from '../src/service.ts';

function makeAdapter(catalog: ReplyModels) {
  let createCalls = 0;
  let sendCalls = 0;
  let forkCalls = 0;
  const receivedEfforts: Array<string | undefined> = [];
  const sessions = new Map<string, NativeSession>();

  const adapter: Adapter = {
    agent: 'qatext',
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId: string) {
      const s = sessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', 'not found', 404);
      return s;
    },
    async read(nativeId: string) {
      const session = await this.lookup(nativeId);
      return {
        session,
        messages: [],
        turns: [],
        canFork: true,
        access: { mode: 'reply' as const },
      };
    },
    async createModels() {
      return catalog;
    },
    async replyModels() {
      return catalog;
    },
    async create(cwd: string, _text: string, _images, settings) {
      createCalls += 1;
      receivedEfforts.push(settings?.effort);
      const nativeId = `created-${createCalls}`;
      sessions.set(nativeId, {
        nativeId,
        title: 'created',
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId, turnId: 't1' };
    },
    async send(nativeId: string, _text: string, _images, settings) {
      sendCalls += 1;
      receivedEfforts.push(settings?.effort);
      return { nativeId, turnId: `s-${sendCalls}` };
    },
    async fork(nativeId: string, options) {
      forkCalls += 1;
      receivedEfforts.push(options?.settings?.effort);
      return { nativeId: `${nativeId}-fork-${forkCalls}`, turnId: 'f1' };
    },
  };

  return {
    adapter,
    sessions,
    receivedEfforts,
    counts: () => ({ createCalls, sendCalls, forkCalls }),
  };
}

test('QA1-D006: runtime with controls.effort=false and efforts=[] rejects --effort before creating native session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-effort-d006-'));
  try {
    const mock = makeAdapter({
      controls: { model: true, effort: false },
      models: [
        {
          id: 'qa-text-model',
          name: 'QA Text Model',
          isDefault: true,
          efforts: [],
          acceptsImages: false,
        },
      ],
    });
    mock.sessions.set('existing-1', {
      nativeId: 'existing-1',
      title: 'existing',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    });
    const service = new PierService([{ adapter: mock.adapter, source: dir }], () => true);
    const prefix = service.runtimeRoots().find(({ agent }) => agent === 'qatext')!.sourcePrefix;
    const existingPublicId = `${prefix}.existing-1`;

    await assert.rejects(
      service.prepareCreate('qatext', dir, 'req-1', 'hello', undefined, {
        model: 'qa-text-model',
        effort: 'low',
      }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'reply_settings_invalid' && err.status === 409,
    );
    await assert.rejects(
      service.prepareSend(existingPublicId, 'hello', undefined, { effort: 'low' }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'reply_settings_invalid' && err.status === 409,
    );
    await assert.rejects(
      service.prepareFork(existingPublicId, {
        requestId: 'req-fork-1',
        text: 'fork',
        settings: { effort: 'low' },
      }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'reply_settings_invalid' && err.status === 409,
    );

    assert.deepEqual(mock.counts(), { createCalls: 0, sendCalls: 0, forkCalls: 0 });
    assert.equal(mock.sessions.size, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('QA1-D006: runtime supporting effort rejects bogus effort before native creation and accepts valid effort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-effort-d006-valid-'));
  try {
    const mock = makeAdapter({
      controls: { model: true, effort: true },
      models: [
        {
          id: 'model-a',
          name: 'Model A',
          isDefault: true,
          efforts: [
            { id: 'low', description: 'Low' },
            { id: 'high', description: 'High' },
          ],
        },
      ],
    });
    const service = new PierService([{ adapter: mock.adapter, source: dir }], () => true);

    await assert.rejects(
      service.prepareCreate('qatext', dir, 'req-bogus', 'should reject', undefined, {
        model: 'model-a',
        effort: 'bogus',
      }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'reply_settings_invalid' && err.status === 409,
    );
    assert.equal(mock.counts().createCalls, 0);
    assert.equal(mock.sessions.size, 0);

    // Valid effort (including case normalization) succeeds and passes canonical lowercase to adapter.
    const prepared = await service.prepareCreate('qatext', dir, 'req-ok', 'ok', undefined, {
      model: 'model-a',
      effort: 'LOW',
    });
    const receipt = await prepared.deliver();
    assert.equal(receipt.nativeId, 'created-1');
    assert.equal(mock.counts().createCalls, 1);
    assert.equal(mock.receivedEfforts[0], 'low');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('QA1-D006: missing efforts property returns 409 reply_settings_invalid instead of TypeError', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-effort-d006-missing-'));
  try {
    const malformedCatalog = {
      controls: { model: true, effort: true },
      models: [{ id: 'model-no-efforts', name: 'Model No Efforts', isDefault: true }],
    } as unknown as ReplyModels;
    const mock = makeAdapter(malformedCatalog);
    const service = new PierService([{ adapter: mock.adapter, source: dir }], () => true);

    await assert.rejects(
      service.prepareCreate('qatext', dir, 'req-no-efforts', 'hello', undefined, {
        model: 'model-no-efforts',
        effort: 'low',
      }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'reply_settings_invalid' && err.status === 409,
    );
    assert.equal(mock.counts().createCalls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('QA1-D006: single-model catalog without isDefault/current accepts valid effort and normalizes case', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-effort-d006-single-'));
  try {
    const mock = makeAdapter({
      controls: { model: true, effort: true },
      models: [
        {
          id: 'only-model',
          name: 'Only Model',
          efforts: [
            { id: 'low', description: 'Low' },
            { id: 'high', description: 'High' },
          ],
        },
      ],
    });
    const service = new PierService([{ adapter: mock.adapter, source: dir }], () => true);

    const prepared = await service.prepareCreate('qatext', dir, 'req-single', 'ok', undefined, {
      effort: 'HIGH',
    });
    const receipt = await prepared.deliver();
    assert.equal(receipt.nativeId, 'created-1');
    assert.equal(mock.receivedEfforts[0], 'high');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
