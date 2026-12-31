import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import {
  PierError,
  type Adapter,
  type Message,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  createDraftStore,
  formatDraftAccountScope,
  getDraftStorageNamespace,
  hasUnsavedEphemeralDrafts,
  isEphemeralDraftAccountScope,
  MAX_DRAFT_AGE_MS,
  MAX_DRAFT_SESSIONS,
  resolveAuthenticatedDraftScope,
  selectActiveWorkspaceScope,
  setDraftAccountScope,
  type StorageLike,
} from '../apps/web/src/draft-persistence.ts';
import {
  clearEphemeralImages,
  discardImages,
  hasEphemeralImages,
  loadImage,
  storeImages,
  type DraftImage,
} from '../apps/web/src/draft-images.ts';
import {
  buildFailedSendRecord,
  DELIVERY_UNKNOWN_CODE,
  isDeliveryUnknownError,
  recordDraftSendFailure,
  recordRecoveredOperationFailure,
  shouldKeepRequestIdOnFailure,
} from '../apps/web/src/composer-failed-send.ts';
import {
  clearHomeDraftIfOwned,
  clearPendingCreationIfOwned,
  draftKey,
  filterUnreferencedHomeImages,
  finalizeHomeCreationSuccess,
  pendingCreation,
  persistHomeCreationFailure,
  resolveInitialHomeCreationState,
  savePendingCreation,
  stageHomeCreationSubmission,
  type PendingCreation,
} from '../apps/web/src/new-session-draft.ts';
import { PierClientError } from '../packages/sdk/src/index.ts';
import { editorValue } from './fixtures/editor.ts';
import { openMobileCompose, openMobileSessionList } from './helpers/mobile-nav.ts';

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC',
  'base64',
);

function createMemoryStorage(options?: {
  maxBytes?: number;
  rejectAll?: 'security' | 'quota';
  rejectValueLargerThan?: number;
}): StorageLike & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  const totalBytes = () => {
    let bytes = 0;
    for (const [k, v] of map) bytes += k.length + v.length;
    return bytes;
  };
  return {
    get length() {
      return map.size;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    getItem(key: string) {
      if (options?.rejectAll === 'security') {
        throw new DOMException('Blocked by privacy policy', 'SecurityError');
      }
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (options?.rejectAll === 'security') {
        throw new DOMException('Blocked by privacy policy', 'SecurityError');
      }
      if (options?.rejectAll === 'quota') {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      if (
        options?.rejectValueLargerThan !== undefined &&
        value.length > options.rejectValueLargerThan
      ) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      if (options?.maxBytes !== undefined) {
        const prev = map.get(key);
        const delta =
          key.length + value.length - (prev === undefined ? 0 : key.length + prev.length);
        if (totalBytes() + delta > options.maxBytes) {
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        }
      }
      map.set(key, value);
    },
    removeItem(key: string) {
      if (options?.rejectAll === 'security') {
        throw new DOMException('Blocked by privacy policy', 'SecurityError');
      }
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map);
    },
  };
}

function makeImage(key: string): DraftImage {
  return { key, name: `${key}.png`, size: 128 };
}

test('draft persistence migrates legacy sessionStorage drafts into localStorage and clears legacy on empty write', () => {
  let clock = 1_700_000_000_000;
  const local = createMemoryStorage();
  const legacy = createMemoryStorage();
  legacy.setItem(
    'ai-pier.draft.sess-legacy',
    JSON.stringify({ text: '旧会话草稿', images: [makeImage('img-legacy')] }),
  );
  legacy.setItem(
    'ai-pier.draft.sent:sess-legacy:req-1',
    JSON.stringify({ text: '已发副本', requestId: 'req-1' }),
  );
  const store = createDraftStore({
    storage: local,
    legacyStorage: legacy,
    now: () => clock,
    onDiscardImages: () => {},
  });

  const loaded = store.loadDraft('sess-legacy');
  assert.equal(loaded.text, '旧会话草稿');
  assert.equal(loaded.images?.length, 1);
  assert.equal(loaded.updatedAt, clock);
  assert.equal(
    legacy.getItem('ai-pier.draft.sess-legacy'),
    null,
    'legacy entry is removed after migration',
  );
  assert.ok(local.getItem('ai-pier.draft.sess-legacy')?.includes('旧会话草稿'));

  const sent = store.sentDrafts('sess-legacy');
  assert.deepEqual(sent, ['sent:sess-legacy:req-1']);
  assert.equal(legacy.getItem('ai-pier.draft.sent:sess-legacy:req-1'), null);

  // Clearing a draft that only exists in legacy storage must also purge legacy to prevent resurrection.
  legacy.setItem('ai-pier.draft.sess-clear', JSON.stringify({ text: '待清空' }));
  store.saveDraft('sess-clear', { text: '' });
  assert.equal(store.loadDraft('sess-clear').text, '');
  assert.equal(legacy.getItem('ai-pier.draft.sess-clear'), null);
  clock += 1000;
});

test('draft persistence enforces 7-day TTL and discards only orphaned images', () => {
  let clock = 1_700_000_000_000;
  const local = createMemoryStorage();
  const discarded: string[] = [];
  const store = createDraftStore({
    storage: local,
    legacyStorage: createMemoryStorage(),
    now: () => clock,
    onDiscardImages: (images) => {
      discarded.push(...images.map((i) => i.key));
    },
  });

  const shared = makeImage('img-shared');
  const staleOnly = makeImage('img-stale');
  store.saveDraft('sess-old', { text: '老草稿', images: [staleOnly, shared] });

  clock += MAX_DRAFT_AGE_MS - 10_000;
  store.saveDraft('sess-fresh', { text: '新草稿', images: [shared] });
  assert.equal(store.loadDraft('sess-old').text, '老草稿');

  // Advance past 7 days for sess-old while sess-fresh stays within TTL.
  clock += 20_000;
  assert.equal(store.loadDraft('sess-old').text, '');
  assert.deepEqual(
    discarded,
    ['img-stale'],
    'shared image still referenced by fresh draft is kept',
  );
  assert.equal(store.loadDraft('sess-fresh').text, '新草稿');
});

test('draft persistence enforces 50-session LRU cap and discards evicted orphan images', () => {
  let clock = 1_700_000_000_000;
  const local = createMemoryStorage();
  const discarded: string[] = [];
  const store = createDraftStore({
    storage: local,
    legacyStorage: createMemoryStorage(),
    now: () => clock,
    onDiscardImages: (images) => {
      discarded.push(...images.map((i) => i.key));
    },
  });

  for (let i = 0; i < MAX_DRAFT_SESSIONS; i++) {
    clock += 100;
    store.saveDraft(`sess-${i}`, { text: `draft-${i}`, images: [makeImage(`img-${i}`)] });
  }
  // Touch sess-0 so sess-1 becomes the oldest LRU entry.
  clock += 100;
  store.saveDraft('sess-0', { text: 'draft-0-refreshed', images: [makeImage('img-0')] });

  clock += 100;
  store.saveDraft('sess-50', { text: 'draft-50', images: [makeImage('img-50')] });

  assert.equal(store.loadDraft('sess-1').text, '', 'oldest untouched session is evicted');
  assert.deepEqual(discarded, ['img-1']);
  assert.equal(
    store.loadDraft('sess-0').text,
    'draft-0-refreshed',
    'recently touched session survives',
  );
  assert.equal(store.loadDraft('sess-50').text, 'draft-50');
  const remainingDraftKeys = Object.keys(local.dump()).filter((k) =>
    k.startsWith('ai-pier.draft.'),
  );
  assert.equal(remainingDraftKeys.length, MAX_DRAFT_SESSIONS);
});

test('draft persistence evicts only eligible current-scope ordinary drafts on QuotaExceededError and falls back to memory without harming other records', () => {
  let clock = 1_700_000_000_000;
  const discarded: string[] = [];
  const tightStorage = createMemoryStorage({ maxBytes: 520 });
  const store = createDraftStore({
    storage: tightStorage,
    legacyStorage: createMemoryStorage(),
    now: () => clock,
    onDiscardImages: (images) => {
      discarded.push(...images.map((i) => i.key));
    },
  });

  store.saveDraft('sess-a', { text: 'A'.repeat(120), images: [makeImage('img-a')] });
  clock += 1000;
  store.saveDraft('sess-b', { text: 'B'.repeat(120), images: [makeImage('img-b')] });
  clock += 1000;
  // Writing sess-c exceeds 520 bytes and must evict sess-a to succeed.
  store.saveDraft('sess-c', { text: 'C'.repeat(140) });

  assert.equal(store.loadDraft('sess-a').text, '');
  assert.equal(store.loadDraft('sess-c').text, 'C'.repeat(140));
  assert.deepEqual(discarded, ['img-a']);

  // Oversized single draft (> storage per-item quota or > maxSingleDraftChars) must fall back
  // to memory without destroying any persisted drafts or discarding IndexedDB images.
  const valueLimitedStorage = createMemoryStorage({ rejectValueLargerThan: 180 });
  const limitedDiscarded: string[] = [];
  const limitedStore = createDraftStore({
    storage: valueLimitedStorage,
    legacyStorage: createMemoryStorage(),
    now: () => clock,
    maxSingleDraftChars: 140,
    onDiscardImages: (images) => {
      limitedDiscarded.push(...images.map((i) => i.key));
    },
  });
  limitedStore.saveDraft('sess-keep', { text: '保留草稿', images: [makeImage('img-keep')] });
  limitedStore.saveDraft('sess-x', { text: '短草稿' });
  // Case 1: exceeds maxSingleDraftChars directly
  limitedStore.saveDraft('sess-x', { text: '超长'.repeat(80) });
  assert.equal(limitedStore.isUsingMemoryFallback(), true);
  assert.equal(limitedStore.loadDraft('sess-x').text, '超长'.repeat(80));
  assert.equal(limitedStore.loadDraft('sess-keep').text, '保留草稿');
  assert.ok(valueLimitedStorage.getItem('ai-pier.draft.sess-keep')?.includes('保留草稿'));
  assert.deepEqual(limitedDiscarded, [], 'oversized draft must never discard other images');

  // Case 2: below maxSingleDraftChars, but exceeds storage item limit -> rollback & memory fallback
  const itemLimitedStorage = createMemoryStorage({ rejectValueLargerThan: 150 });
  const itemDiscarded: string[] = [];
  const itemStore = createDraftStore({
    storage: itemLimitedStorage,
    legacyStorage: createMemoryStorage(),
    now: () => clock,
    onDiscardImages: (images) => {
      itemDiscarded.push(...images.map((i) => i.key));
    },
  });
  itemStore.saveDraft('sess-other', { text: '其他会话', images: [makeImage('img-other')] });
  itemStore.saveDraft('sess-big', { text: 'Z'.repeat(160) });
  assert.equal(itemStore.loadDraft('sess-big').text, 'Z'.repeat(160));
  assert.equal(itemStore.loadDraft('sess-other').text, '其他会话');
  assert.ok(itemLimitedStorage.getItem('ai-pier.draft.sess-other')?.includes('其他会话'));
  assert.deepEqual(itemDiscarded, [], 'failed eviction rollback must never discard images');
});

test('QuotaExceededError eviction never deletes other share/account scopes, in-flight requestId drafts, sent records, or pending creations', () => {
  let clock = 1_700_000_000_000;
  let shareScope = '';
  let accountScope = 'ws-1/user:alice';
  const discarded: string[] = [];
  const tight = createMemoryStorage({ maxBytes: 1400 });
  const store = createDraftStore({
    storage: tight,
    legacyStorage: createMemoryStorage(),
    getScope: () => shareScope,
    getAccountScope: () => accountScope,
    now: () => clock,
    onDiscardImages: (images) => {
      discarded.push(...images.map((i) => i.key));
    },
  });

  // Seed protected records in other scopes & current scope
  shareScope = 'share-other';
  store.saveDraft('sess-share', { text: '分享域草稿', images: [makeImage('img-share')] });
  shareScope = '';
  accountScope = 'ws-1/user:bob';
  store.saveDraft('sess-bob', { text: 'Bob 草稿', images: [makeImage('img-bob')] });
  accountScope = 'ws-1/user:alice';
  clock += 100;
  store.saveDraft('sess-inflight', {
    text: '在途待确认',
    requestId: 'req-inflight-1',
    images: [makeImage('img-inflight')],
  });
  clock += 100;
  store.saveDraft(store.sentDraftId('sess-inflight', 'req-sent-1'), {
    text: '已发恢复副本',
    requestId: 'req-sent-1',
    images: [makeImage('img-sent')],
  });
  clock += 100;
  store.writeScopedRaw(
    'new-session',
    JSON.stringify({ text: '待创建任务', requestId: 'req-create-1', updatedAt: clock }),
  );
  clock += 100;
  store.saveDraft('sess-ordinary', { text: '普通可淘汰草稿', images: [makeImage('img-ordinary')] });

  // Attempt to write a huge draft that cannot fit even after removing sess-ordinary
  clock += 100;
  store.saveDraft('sess-huge', { text: 'X'.repeat(900) });

  // Rollback preserved every single persisted record and discarded 0 images!
  assert.equal(
    store.loadDraft('sess-huge').text,
    'X'.repeat(900),
    'huge draft falls back to memory',
  );
  assert.equal(
    store.loadDraft('sess-ordinary').text,
    '普通可淘汰草稿',
    'ordinary draft rolled back',
  );
  assert.equal(store.loadDraft('sess-inflight').requestId, 'req-inflight-1');
  assert.deepEqual(store.sentDrafts('sess-inflight'), ['sent:sess-inflight:req-sent-1']);
  assert.ok(store.readScopedRaw('new-session')?.includes('待创建任务'));
  accountScope = 'ws-1/user:bob';
  assert.equal(store.loadDraft('sess-bob').text, 'Bob 草稿');
  shareScope = 'share-other';
  assert.equal(store.loadDraft('sess-share').text, '分享域草稿');
  assert.deepEqual(discarded, [], 'no attachments discarded when write fell back to memory');
});

test('draft persistence isolates ordinary drafts, attachments, and pending creations across accounts while preserving same-account token rotation', async () => {
  let clock = 1_700_000_000_000;
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const prevLocal = globalThis.localStorage;
  const prevSession = globalThis.sessionStorage;
  Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true });
  try {
    const env = await import('../apps/web/src/environment.ts');
    // Default local admin without workspace keeps legacy default key compatibility
    assert.equal(formatDraftAccountScope({ principalId: 'admin', role: 'admin' }), '');
    const aliceScope = formatDraftAccountScope({
      workspaceId: 'hub-1',
      principalId: 'alice',
      role: 'user',
    });
    const bobScope = formatDraftAccountScope({
      workspaceId: 'hub-1',
      principalId: 'bob',
      role: 'user',
    });
    assert.notEqual(aliceScope, bobScope);
    assert.notEqual(aliceScope, '');

    // Alice writes session draft, home draft, attachment ref, and PendingCreation
    setDraftAccountScope({ workspaceId: 'hub-1', principalId: 'alice', role: 'user' });
    env.storeToken('alice-token-1');
    env.saveDraft('home-composer', {
      text: 'Alice 首页草稿',
      images: [makeImage('img-alice')],
    });
    env.saveDraft('sess-shared-id', { text: 'Alice 会话回复' });
    savePendingCreation(draftKey, {
      agent: 'codex',
      cwd: '/work/alice',
      text: 'Alice 待创建',
      images: [makeImage('img-alice-pending')],
      requestId: 'req-alice-1',
      draftVersion: 'ver-alice-1',
    });

    // Same account Alice rotates token (e.g. daemon restart / re-login): everything preserved!
    env.storeToken('alice-token-2');
    setDraftAccountScope({ workspaceId: 'hub-1', principalId: 'alice', role: 'user' });
    assert.equal(env.loadDraft('home-composer').text, 'Alice 首页草稿');
    assert.equal(env.loadDraft('home-composer').images?.[0]?.key, 'img-alice');
    assert.equal(env.loadDraft('sess-shared-id').text, 'Alice 会话回复');
    assert.equal(pendingCreation(draftKey)?.requestId, 'req-alice-1');

    // Switch to Bob on the same browser & Hub: completely isolated!
    env.storeToken('bob-token-1');
    setDraftAccountScope({ workspaceId: 'hub-1', principalId: 'bob', role: 'user' });
    assert.equal(env.loadDraft('home-composer').text, '');
    assert.equal(env.loadDraft('home-composer').images, undefined);
    assert.equal(env.loadDraft('sess-shared-id').text, '');
    assert.equal(pendingCreation(draftKey), undefined);

    // Bob writes his own draft, then switching back to Alice restores Alice untouched
    env.saveDraft('home-composer', { text: 'Bob 首页草稿' });
    setDraftAccountScope({ workspaceId: 'hub-1', principalId: 'alice', role: 'user' });
    assert.equal(env.loadDraft('home-composer').text, 'Alice 首页草稿');
    assert.equal(pendingCreation(draftKey)?.text, 'Alice 待创建');
    clock += 1000;
  } finally {
    setDraftAccountScope('');
    Object.defineProperty(globalThis, 'localStorage', { value: prevLocal, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: prevSession, configurable: true });
  }
});

test('send & create failure classification keeps original requestId on gateway 502/504 http_error and network TypeError/AbortError', () => {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const prevLocal = globalThis.localStorage;
  const prevSession = globalThis.sessionStorage;
  const prevWindow = globalThis.window;
  Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true });
  Object.defineProperty(globalThis, 'window', {
    value: { dispatchEvent: () => true },
    configurable: true,
  });
  setDraftAccountScope('');
  try {
    // Non-JSON gateway errors & transport exceptions are all delivery_unknown -> MUST keep requestId
    const uncertainErrors: unknown[] = [
      new PierClientError('http_error', 'Bad Gateway', 502),
      new PierClientError('http_error', 'Gateway Timeout', 504),
      new PierClientError('http_error', 'Service Unavailable', 503),
      new PierClientError('http_error', 'Internal Server Error', 500),
      new PierClientError('http_error', '', 0),
      new PierClientError('delivery_unknown', 'unknown', 502),
      new TypeError('Failed to fetch'),
      new DOMException('The operation was aborted.', 'AbortError'),
      new DOMException('Signal timed out', 'TimeoutError'),
      Object.assign(new Error('offline'), { name: 'NetworkError' }),
    ];
    for (const err of uncertainErrors) {
      assert.equal(isDeliveryUnknownError(err), true, `expected uncertain for ${String(err)}`);
      assert.equal(shouldKeepRequestIdOnFailure(err), true);
      const rec = buildFailedSendRecord(err, 'zh', 'req-keep-1');
      assert.equal(rec.code, DELIVERY_UNKNOWN_CODE);
      assert.ok(rec.message.trim().length > 0, 'failedSend message must never be empty');

      local.setItem(
        'ai-pier.draft.sess-lock',
        JSON.stringify({ text: '幂等消息', requestId: 'req-keep-1', updatedAt: Date.now() }),
      );
      recordDraftSendFailure('sess-lock', 'req-keep-1', err, 'zh');
      const after = JSON.parse(local.getItem('ai-pier.draft.sess-lock')!) as {
        requestId?: string;
        failedSend?: { code?: string; requestId?: string };
      };
      assert.equal(after.requestId, 'req-keep-1', 'requestId must stay locked on uncertain error');
      assert.equal(after.failedSend?.code, DELIVERY_UNKNOWN_CODE);
    }

    // Definite client rejections release requestId so retry uses a fresh UUID
    const definiteRejections = [
      new PierClientError('http_error', 'Bad Request', 400),
      new PierClientError('http_error', 'Unauthorized', 401),
      new PierClientError('http_error', 'Forbidden', 403),
      new PierClientError('http_error', 'Not Found', 404),
      new PierClientError('http_error', 'Payload Too Large', 413),
      new PierClientError('http_error', 'Unprocessable Entity', 422),
      new PierClientError('validation_failed', '参数无效', 422),
    ];
    for (const err of definiteRejections) {
      assert.equal(isDeliveryUnknownError(err), false);
      assert.equal(shouldKeepRequestIdOnFailure(err), false);
      local.setItem(
        'ai-pier.draft.sess-rel',
        JSON.stringify({ text: '可重试消息', requestId: 'req-rel-1', updatedAt: Date.now() }),
      );
      recordDraftSendFailure('sess-rel', 'req-rel-1', err, 'zh');
      const after = JSON.parse(local.getItem('ai-pier.draft.sess-rel')!) as {
        requestId?: string;
        failedSend?: { requestId?: string };
      };
      assert.equal(after.requestId, undefined, 'definite rejection releases requestId');
      assert.equal(after.failedSend?.requestId, 'req-rel-1');
    }
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { value: prevLocal, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: prevSession, configurable: true });
    Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
  }
});

test('new-session cross-tab ownership prevents Tab B edits from clearing Tab A PendingCreation and prevents Tab A completion from wiping Tab B draft', async () => {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const prevLocal = globalThis.localStorage;
  const prevSession = globalThis.sessionStorage;
  Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true });
  setDraftAccountScope('');
  try {
    const env = await import('../apps/web/src/environment.ts');
    const imgA = makeImage('img-tab-a');
    const imgB = makeImage('img-tab-b');
    const tabASnapshot: PendingCreation = {
      agent: 'codex',
      cwd: '/work/project',
      text: 'Tab A 正在创建的任务',
      images: [imgA],
      requestId: 'req-tab-a',
      draftVersion: 'ver-tab-a',
    };
    stageHomeCreationSubmission(draftKey, 'home-composer', tabASnapshot);

    // Tab B (which owns a different draftVersion/requestId) types new content:
    // attempting owned clear with Tab B's identity must NOT clear Tab A's PendingCreation.
    assert.equal(
      clearPendingCreationIfOwned(draftKey, {
        requestId: 'req-tab-b',
        draftVersion: 'ver-tab-b',
      }),
      false,
    );
    assert.equal(pendingCreation(draftKey)?.requestId, 'req-tab-a');

    // Tab B saves its brand-new home draft with ver-tab-b (and its own image + shared imgA)
    env.saveDraft('home-composer', {
      text: 'Tab B 新输入的草稿',
      draftVersion: 'ver-tab-b',
      images: [imgA, imgB],
    });

    // Tab A finishes creation: clears its own PendingCreation, but MUST NOT wipe Tab B's home draft
    assert.equal(
      clearPendingCreationIfOwned(draftKey, {
        requestId: 'req-tab-a',
        draftVersion: 'ver-tab-a',
      }),
      true,
    );
    assert.equal(
      clearHomeDraftIfOwned('home-composer', {
        requestId: 'req-tab-a',
        draftVersion: 'ver-tab-a',
      }),
      false,
    );
    assert.equal(env.loadDraft('home-composer').text, 'Tab B 新输入的草稿');
    // Shared image referenced by Tab B is not treated as orphaned
    assert.deepEqual(
      filterUnreferencedHomeImages('home-composer', draftKey, [imgA, makeImage('img-only-a')]).map(
        (i) => i.key,
      ),
      ['img-only-a'],
    );

    // Tab A failure arriving late also must NOT overwrite Tab B's newer home draft
    assert.equal(
      persistHomeCreationFailure(
        draftKey,
        'home-composer',
        {
          ...tabASnapshot,
          failedSend: { message: 'timeout', code: DELIVERY_UNKNOWN_CODE, at: Date.now() },
        },
        { requestId: 'req-tab-a', draftVersion: 'ver-tab-a' },
      ),
      false,
    );
    assert.equal(env.loadDraft('home-composer').text, 'Tab B 新输入的草稿');

    // When Tab B itself completes with matching ver-tab-b, home draft clears cleanly
    assert.equal(
      clearHomeDraftIfOwned('home-composer', {
        requestId: 'req-tab-b',
        draftVersion: 'ver-tab-b',
      }),
      true,
    );
    assert.equal(env.loadDraft('home-composer').text, '');
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { value: prevLocal, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: prevSession, configurable: true });
  }
});

test('fail-closed /api/access failure never falls back to default admin namespace and uses isolated ephemeral memory', () => {
  const local = createMemoryStorage();
  const legacy = createMemoryStorage();
  let accountScope = '';
  const store = createDraftStore({
    storage: local,
    legacyStorage: legacy,
    getAccountScope: () => accountScope,
    onDiscardImages: () => {},
  });

  // Authoritative local admin keeps stable persistent namespace
  assert.equal(
    resolveAuthenticatedDraftScope({
      access: { id: 'admin', role: 'admin' },
      workspaceId: undefined,
      unverifiedScopeId: 'ephem-1',
    }),
    '',
  );
  assert.equal(
    resolveAuthenticatedDraftScope({
      access: { id: 'admin', role: 'admin' },
      workspaceId: 'hub-1',
      unverifiedScopeId: 'ephem-1',
    }),
    'hub-1/admin:admin',
  );

  // Seed default admin draft in localStorage
  accountScope = '';
  store.saveDraft('home-composer', {
    text: '管理员机密首页草稿',
    images: [makeImage('img-admin-secret')],
  });

  // Simulate /api/access 500/network error (access === undefined) or missing principal id
  const unverifiedFromError = resolveAuthenticatedDraftScope({
    access: undefined,
    workspaceId: 'hub-1',
    unverifiedScopeId: 'rand-err-1',
  });
  assert.equal(isEphemeralDraftAccountScope(unverifiedFromError), true);
  assert.equal(unverifiedFromError, 'unverified:rand-err-1');

  const unverifiedMissingId = resolveAuthenticatedDraftScope({
    access: { role: 'user' },
    workspaceId: 'hub-1',
    unverifiedScopeId: 'rand-err-2',
  });
  assert.equal(unverifiedMissingId, 'unverified:rand-err-2');

  // Switch into ephemeral unverified scope: NEVER reads admin drafts and NEVER writes to localStorage
  accountScope = unverifiedFromError;
  assert.equal(store.loadDraft('home-composer').text, '');
  assert.equal(store.loadDraft('home-composer').images, undefined);
  store.saveDraft('home-composer', { text: '降级态临时输入' });
  assert.equal(store.loadDraft('home-composer').text, '降级态临时输入');
  assert.equal(
    Object.keys(local.dump()).some((k) => k.includes('unverified')),
    false,
    'ephemeral unverified scope must never persist into localStorage',
  );

  // Admin draft stays intact in localStorage when authoritative admin scope resumes
  accountScope = '';
  assert.equal(store.loadDraft('home-composer').text, '管理员机密首页草稿');
});

test('in-flight account switch blocks stale async callbacks from writing drafts across accounts', async () => {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const prevLocal = globalThis.localStorage;
  const prevSession = globalThis.sessionStorage;
  const prevWindow = globalThis.window;
  Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true });
  Object.defineProperty(globalThis, 'window', {
    value: { dispatchEvent: () => true },
    configurable: true,
  });
  try {
    const env = await import('../apps/web/src/environment.ts');
    const aliceScope = formatDraftAccountScope({
      workspaceId: 'hub-1',
      principalId: 'alice',
      role: 'user',
    });
    const bobScope = formatDraftAccountScope({
      workspaceId: 'hub-1',
      principalId: 'bob',
      role: 'user',
    });

    // Alice stages a new-session submit & an in-flight reply
    setDraftAccountScope(aliceScope);
    const aliceNamespace = getDraftStorageNamespace();
    const aliceSnapshot: PendingCreation = {
      agent: 'codex',
      cwd: '/work/alice',
      text: 'Alice 正在提交的任务',
      images: [makeImage('img-alice-flight')],
      requestId: 'req-alice-flight',
      draftVersion: 'ver-alice-flight',
    };
    stageHomeCreationSubmission(draftKey, 'home-composer', aliceSnapshot);
    env.saveDraft('sess-1', { text: 'Alice 在途回复', requestId: 'req-alice-reply' });

    // Before Alice's async calls settle, user switches to Bob who has his own drafts
    setDraftAccountScope(bobScope);
    env.saveDraft('home-composer', { text: 'Bob 自己的首页草稿', draftVersion: 'ver-bob-1' });
    env.saveDraft('sess-1', { text: 'Bob 自己的回复草稿', requestId: 'req-bob-reply' });

    // 1. Alice's late failure callback attempts to persist failure -> blocked by storageNamespace!
    const persisted = persistHomeCreationFailure(
      draftKey,
      'home-composer',
      {
        ...aliceSnapshot,
        failedSend: { message: 'timeout', code: DELIVERY_UNKNOWN_CODE, at: Date.now() },
      },
      {
        requestId: 'req-alice-flight',
        draftVersion: 'ver-alice-flight',
        storageNamespace: aliceNamespace,
      },
    );
    assert.equal(persisted, false);
    assert.equal(env.loadDraft('home-composer').text, 'Bob 自己的首页草稿');
    assert.equal(
      pendingCreation(draftKey),
      undefined,
      'Bob must not receive Alice PendingCreation',
    );

    // 2. Alice's late success callback attempts finalize -> blocked by storageNamespace!
    const finalized = await finalizeHomeCreationSuccess(
      draftKey,
      'home-composer',
      {
        requestId: 'req-alice-flight',
        draftVersion: 'ver-alice-flight',
        storageNamespace: aliceNamespace,
      },
      aliceSnapshot.images,
    );
    assert.equal(finalized.clearedHome, false);
    assert.equal(env.loadDraft('home-composer').text, 'Bob 自己的首页草稿');

    // 3. Alice's late reply failure/recovery callbacks -> blocked by storageNamespace!
    recordDraftSendFailure(
      'sess-1',
      'req-bob-reply',
      new PierClientError('validation_failed', 'bad', 422),
      'zh',
      aliceNamespace,
    );
    recordRecoveredOperationFailure(
      'sess-1',
      'req-bob-reply',
      { code: 'upstream_error', message: 'fail' },
      'zh',
      aliceNamespace,
    );
    assert.equal(env.loadDraft('sess-1').text, 'Bob 自己的回复草稿');
    assert.equal(env.loadDraft('sess-1').requestId, 'req-bob-reply');
    assert.equal(env.loadDraft('sess-1').failedSend, undefined);

    // 4. Entering a share view (#share=pub-1) also changes storageNamespace and blocks in-flight writes
    const prevLocation = globalThis.location;
    try {
      setDraftAccountScope(aliceScope);
      Object.defineProperty(globalThis, 'location', {
        value: { hash: '#share=pub-1' },
        configurable: true,
      });
      assert.equal(getDraftStorageNamespace(), 'share:pub-1');
      assert.notEqual(getDraftStorageNamespace(), aliceNamespace);
      env.saveDraft('sess-1', { text: '分享页独立草稿', requestId: 'req-share-1' });
      recordDraftSendFailure(
        'sess-1',
        'req-share-1',
        new PierClientError('validation_failed', 'bad', 422),
        'zh',
        aliceNamespace,
      );
      assert.equal(env.loadDraft('sess-1').text, '分享页独立草稿');
      assert.equal(env.loadDraft('sess-1').requestId, 'req-share-1');
      assert.equal(
        persistHomeCreationFailure(
          draftKey,
          'home-composer',
          {
            ...aliceSnapshot,
            failedSend: { message: 'timeout', code: DELIVERY_UNKNOWN_CODE, at: Date.now() },
          },
          {
            requestId: 'req-alice-flight',
            draftVersion: 'ver-alice-flight',
            storageNamespace: aliceNamespace,
          },
        ),
        false,
      );
    } finally {
      Object.defineProperty(globalThis, 'location', { value: prevLocation, configurable: true });
    }
  } finally {
    setDraftAccountScope('');
    Object.defineProperty(globalThis, 'localStorage', { value: prevLocal, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: prevSession, configurable: true });
    Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
  }
});

test('late failure write preserves PendingCreation draftUpdatedAt so reload still favors newer Tab B HomeDraft', async () => {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const prevLocal = globalThis.localStorage;
  const prevSession = globalThis.sessionStorage;
  Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true });
  setDraftAccountScope('');
  try {
    const env = await import('../apps/web/src/environment.ts');
    const submittedAt = Date.now() - 10_000;
    const tabBSavedAt = Date.now() - 5_000;
    const tabASnapshot: PendingCreation = {
      agent: 'codex',
      cwd: '/work/a',
      text: 'Tab A 较早提交的任务',
      images: [],
      requestId: 'req-late-a',
      draftVersion: 'ver-late-a',
      draftUpdatedAt: submittedAt,
      updatedAt: submittedAt,
    };
    stageHomeCreationSubmission(draftKey, 'home-composer', tabASnapshot);

    // Tab B edits newer HomeDraft at tabBSavedAt (> submittedAt)
    local.setItem(
      'ai-pier.draft.home-composer',
      JSON.stringify({
        text: 'Tab B 最新草稿',
        draftVersion: 'ver-fresh-b',
        updatedAt: tabBSavedAt,
      }),
    );

    // Tab A fails later (Date.now() > tabBSavedAt) -> must preserve draftUpdatedAt = submittedAt
    persistHomeCreationFailure(
      draftKey,
      'home-composer',
      {
        ...tabASnapshot,
        failedSend: { message: 'timeout', code: DELIVERY_UNKNOWN_CODE, at: Date.now() },
        failedAt: Date.now(),
      },
      { requestId: 'req-late-a', draftVersion: 'ver-late-a' },
    );

    const storedPending = pendingCreation(draftKey);
    assert.equal(storedPending?.draftUpdatedAt, submittedAt);
    assert.ok((storedPending?.failedAt ?? 0) >= tabBSavedAt);
    const resolved = resolveInitialHomeCreationState(storedPending, env.loadDraft('home-composer'));
    assert.equal(resolved.pending, undefined, 'stale failed Tab A must not override newer Tab B');
    assert.equal(resolved.homeDraft?.text, 'Tab B 最新草稿');
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { value: prevLocal, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: prevSession, configurable: true });
  }
});

test('unverified:* scope stores/loads/discards images purely in memory with zero IndexedDB writes and defers remount while unsaved drafts exist', async () => {
  setDraftAccountScope('unverified:ephem-img-test');
  clearEphemeralImages();
  try {
    // Node has no global indexedDB; succeeding proves zero idb-keyval persistence calls.
    const file = new File([ONE_PIXEL_PNG], 'sensitive-unverified.png', { type: 'image/png' });
    const stored = await storeImages([file]);
    assert.equal(stored.length, 1);
    assert.ok(stored[0]!.key.startsWith('ephemeral-photo-'));
    assert.equal(hasEphemeralImages(), true);
    assert.equal(hasUnsavedEphemeralDrafts('unverified:ephem-img-test'), true);

    const loaded = await loadImage(stored[0]!);
    assert.equal(loaded.name, 'sensitive-unverified.png');
    assert.equal(loaded.size, file.size);

    // Recovery while unsaved ephemeral draft/image exists keeps current mount pinned (no silent wipe)
    assert.deepEqual(
      selectActiveWorkspaceScope({
        currentMountedScope: 'unverified:ephem-img-test',
        resolvedScope: 'hub-1/user:alice',
        hasUnsavedEphemeralDrafts: true,
      }),
      {
        activeScope: 'unverified:ephem-img-test',
        deferredScope: 'hub-1/user:alice',
      },
    );

    await discardImages(stored);
    assert.equal(hasEphemeralImages(), false);
    assert.equal(hasUnsavedEphemeralDrafts('unverified:ephem-img-test'), false);
    await assert.rejects(() => loadImage(stored[0]!), /浏览器已清除图片草稿/);

    // Once temporary drafts/images are cleared, recovery transitions cleanly to verified scope
    assert.deepEqual(
      selectActiveWorkspaceScope({
        currentMountedScope: 'unverified:ephem-img-test',
        resolvedScope: 'hub-1/user:alice',
        hasUnsavedEphemeralDrafts: false,
      }),
      {
        activeScope: 'hub-1/user:alice',
      },
    );
  } finally {
    clearEphemeralImages();
    setDraftAccountScope('');
  }
});

test('resolveInitialHomeCreationState preserves newer Tab B HomeDraft over stale Tab A PendingCreation on reload', () => {
  const stalePendingA: PendingCreation = {
    agent: 'codex',
    cwd: '/work/a',
    text: 'Tab A 失败旧草稿',
    images: [makeImage('img-a')],
    requestId: 'req-a',
    draftVersion: 'ver-a',
    failedSend: { message: '网关超时', code: DELIVERY_UNKNOWN_CODE, at: 1000, requestId: 'req-a' },
    updatedAt: 1000,
  };
  const newerHomeB = {
    text: 'Tab B 更新的首页草稿',
    images: [makeImage('img-b')],
    draftVersion: 'ver-b',
    updatedAt: 2000,
  };

  // Cross-tab reload: Tab B's newer independent HomeDraft wins over stale Tab A PendingCreation
  const crossTab = resolveInitialHomeCreationState(stalePendingA, newerHomeB);
  assert.equal(crossTab.pending, undefined);
  assert.equal(crossTab.homeDraft?.text, 'Tab B 更新的首页草稿');
  assert.equal(crossTab.homeDraft?.draftVersion, 'ver-b');

  // Same-tab reload: HomeDraft shares draftVersion/requestId with PendingCreation -> restores PendingCreation
  const sameTab = resolveInitialHomeCreationState(stalePendingA, {
    text: 'Tab A 失败旧草稿',
    draftVersion: 'ver-a',
    requestId: 'req-a',
    updatedAt: 1005,
  });
  assert.equal(sameTab.pending?.requestId, 'req-a');

  // PendingCreation strictly newer than an unrelated stale HomeDraft -> restores PendingCreation
  const newerPending = resolveInitialHomeCreationState(
    { ...stalePendingA, updatedAt: 3000 },
    newerHomeB,
  );
  assert.equal(newerPending.pending?.requestId, 'req-a');
});

test('TTL pruning of an expired persisted copy never deletes a fresher volatileMemory oversized draft or its images', () => {
  let clock = 1_700_000_000_000;
  const discarded: string[] = [];
  const local = createMemoryStorage();
  const store = createDraftStore({
    storage: local,
    legacyStorage: createMemoryStorage(),
    now: () => clock,
    maxSingleDraftChars: 140,
    onDiscardImages: (images) => {
      discarded.push(...images.map((i) => i.key));
    },
  });

  // t = 0: small persisted draft in localStorage
  const sharedImg = makeImage('img-shared');
  const memOnlyImg = makeImage('img-mem-only');
  store.saveDraft('sess-x', { text: '旧小草稿', images: [sharedImg] });
  assert.ok(local.getItem('ai-pier.draft.sess-x')?.includes('旧小草稿'));

  // t = 6 days: oversized draft goes to volatileMemory while stale disk copy remains at t = 0
  clock += MAX_DRAFT_AGE_MS - 24 * 60 * 60 * 1000;
  const hugeText = '超'.repeat(160);
  store.saveDraft('sess-x', { text: hugeText, images: [sharedImg, memOnlyImg] });
  assert.equal(store.loadDraft('sess-x').text, hugeText);

  // t = 8 days: disk copy is > 7d old, volatileMemory copy is only 2d old!
  // Saving another draft triggers pruneExpiredOn -> must prune stale disk copy ONLY, keeping fresh volatileMemory!
  clock += 2 * 24 * 60 * 60 * 1000;
  store.saveDraft('sess-other', { text: '触发过期清理' });

  assert.equal(local.getItem('ai-pier.draft.sess-x'), null, 'stale disk copy is pruned');
  assert.equal(
    store.loadDraft('sess-x').text,
    hugeText,
    'fresher volatileMemory draft must survive stale disk copy TTL prune',
  );
  assert.deepEqual(
    discarded,
    [],
    'images still referenced by volatileMemory must not be discarded',
  );

  // t = 14 days (8 days after volatileMemory write): now volatileMemory itself expires and orphans are discarded
  clock += MAX_DRAFT_AGE_MS;
  store.saveDraft('sess-other-2', { text: '再次触发清理' });
  assert.equal(store.loadDraft('sess-x').text, '');
  assert.deepEqual(discarded.sort(), ['img-mem-only', 'img-shared']);
});

test('draft persistence falls back to in-memory Map in restricted privacy modes without throwing', () => {
  for (const mode of ['null', 'security', 'quota'] as const) {
    const storage =
      mode === 'null'
        ? null
        : createMemoryStorage({ rejectAll: mode === 'security' ? 'security' : 'quota' });
    const store = createDraftStore({
      storage,
      legacyStorage: null,
      onDiscardImages: () => {},
    });
    store.saveDraft('sess-private', {
      text: '隐私模式草稿',
      failedSend: { message: '网络中断', at: Date.now() },
    });
    assert.equal(store.isUsingMemoryFallback(), true, `mode=${mode} must enter memory fallback`);
    const restored = store.loadDraft('sess-private');
    assert.equal(restored.text, '隐私模式草稿');
    assert.equal(restored.failedSend?.message, '网络中断');
  }
});

test('draft persistence isolates share-scoped drafts from workspace drafts', () => {
  let shareScope = '';
  const local = createMemoryStorage();
  const store = createDraftStore({
    storage: local,
    legacyStorage: createMemoryStorage(),
    getScope: () => shareScope,
    onDiscardImages: () => {},
  });

  store.saveDraft('sess-1', { text: '主工作区草稿' });
  shareScope = 'share-token-abc';
  assert.equal(store.loadDraft('sess-1').text, '', 'share page never reads workspace draft');
  store.saveDraft('sess-1', { text: '分享页草稿' });
  assert.ok(local.getItem('ai-pier.draft.share:share-token-abc:sess-1')?.includes('分享页草稿'));

  shareScope = 'share-token-xyz';
  assert.equal(store.loadDraft('sess-1').text, '', 'different shares stay isolated');

  shareScope = '';
  assert.equal(store.loadDraft('sess-1').text, '主工作区草稿');
});

test('storeToken rotation preserves drafts and clears only ephemeral card/question keys', async () => {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const prevLocal = globalThis.localStorage;
  const prevSession = globalThis.sessionStorage;
  Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true });
  try {
    const env = await import('../apps/web/src/environment.ts');
    session.setItem('ai-pier.token', 'token-old');
    session.setItem('ai-pier.card.c1', '{"a":1}');
    session.setItem('ai-pier.question.q1', 'req-q1');
    env.saveDraft('sess-rotate', {
      text: '重启后不能丢的消息',
      images: [makeImage('img-keep')],
      failedSend: { message: '服务暂不可用', code: 'server_error', at: Date.now() },
    });

    env.storeToken('token-new');

    assert.equal(env.readToken(), 'token-new');
    assert.equal(session.getItem('ai-pier.token'), null);
    assert.equal(session.getItem('ai-pier.card.c1'), null);
    assert.equal(session.getItem('ai-pier.question.q1'), null);
    const after = env.loadDraft('sess-rotate');
    assert.equal(after.text, '重启后不能丢的消息');
    assert.equal(after.images?.[0]?.key, 'img-keep');
    assert.equal(after.failedSend?.message, '服务暂不可用');
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { value: prevLocal, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: prevSession, configurable: true });
  }
});

async function assertBannerLayoutClean(page: Page, label: string) {
  const issues = await page.evaluate(() => {
    const out: string[] = [];
    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      out.push(`scrollWidth ${document.documentElement.scrollWidth} > ${window.innerWidth}`);
    }
    const banner = document.querySelector<HTMLElement>('[data-testid="failed-send-banner"]');
    if (!banner) {
      out.push('missing failed-send-banner');
    } else {
      const rect = banner.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) out.push('banner has zero size');
      if (rect.left < -1 || rect.right > window.innerWidth + 1) {
        out.push(`banner horizontal overflow ${Math.round(rect.left)}..${Math.round(rect.right)}`);
      }
      const retry = banner.querySelector<HTMLElement>('[data-testid="failed-send-retry"]');
      const dismiss = banner.querySelector<HTMLElement>('[data-testid="failed-send-dismiss"]');
      for (const [name, btn] of [
        ['retry', retry],
        ['dismiss', dismiss],
      ] as const) {
        if (!btn) {
          out.push(`missing ${name} button`);
          continue;
        }
        const b = btn.getBoundingClientRect();
        if (b.left < -1 || b.right > window.innerWidth + 1) {
          out.push(`${name} button overflow ${Math.round(b.left)}..${Math.round(b.right)}`);
        }
      }
    }
    return out;
  });
  assert.deepEqual(issues, [], `${label}: ${issues.join('; ')}`);
}

test(
  'Chromium E2E: failed sends survive reload & daemon restart token rotation, isolate per session, handle delivery_unknown, reconcile delivered requestId, and cover new-session creation',
  { timeout: 120_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-draft-recovery-'));
    const project = join(root, 'workspace');
    await mkdir(project, { recursive: true });
    const stateA = join(root, 'state-1');
    const stateB = join(root, 'state-2');
    const webRoot = fileURLToPath(new URL('../apps/web/dist/', import.meta.url));

    const nativeA = 'aaaaaaaa-1111-4111-8111-111111111111';
    const nativeB = 'bbbbbbbb-2222-4222-8222-222222222222';
    const createdSessions: NativeSession[] = [];
    const histories = new Map<string, Message[]>([
      [nativeA, [{ id: 'a-init', role: 'assistant', text: '会话 A 已就绪。' }]],
      [nativeB, [{ id: 'b-init', role: 'assistant', text: '会话 B 已就绪。' }]],
    ]);
    const sessions: NativeSession[] = [
      {
        nativeId: nativeA,
        cwd: project,
        title: '会话 A 持久化验证',
        updatedAt: '2026-12-20T10:00:00Z',
      },
      {
        nativeId: nativeB,
        cwd: project,
        title: '会话 B 隔离验证',
        updatedAt: '2026-12-20T09:00:00Z',
      },
    ];

    let sendBehavior: 'ok' | 'fail-500' | 'fail-422' | 'delivery-unknown' = 'ok';
    let createShouldFail = false;
    const deliveredSends: Array<{
      nativeId: string;
      text: string;
      images: number;
      requestId?: string;
    }> = [];

    const adapter: Adapter = {
      agent: 'codex',
      supportsImageInput: true,
      async list() {
        return [...sessions, ...createdSessions];
      },
      async lookup(id) {
        const found = [...sessions, ...createdSessions].find((s) => s.nativeId === id);
        if (!found) throw new Error('not found');
        return found;
      },
      async read(id) {
        const session = await this.lookup(id);
        return {
          session,
          access: { mode: 'reply' },
          canConfigureReply: true,
          messages: (histories.get(id) ?? []).slice(),
        };
      },
      async create(cwd, text, images = []) {
        if (createShouldFail) {
          throw new PierError('create_rejected', '创建网关临时不可用', 500);
        }
        const nativeId = randomUUID();
        const created: NativeSession = {
          nativeId,
          cwd,
          title: text.slice(0, 24) || '新建会话',
          updatedAt: new Date().toISOString(),
        };
        createdSessions.push(created);
        histories.set(nativeId, [{ id: 'new-1', role: 'user', text }]);
        deliveredSends.push({ nativeId, text, images: images.length });
        return { nativeId };
      },
      async send(id, text, images, _settings, context) {
        if (sendBehavior === 'fail-500') {
          throw new PierError('upstream_error', '上游模型服务繁忙，请稍后重试', 500);
        }
        if (sendBehavior === 'fail-422') {
          throw new PierError('validation_failed', '参数校验未通过', 422);
        }
        if (sendBehavior === 'delivery-unknown') {
          throw new PierError('delivery_unknown', '未收到原生回执', 502);
        }
        deliveredSends.push({
          nativeId: id,
          text,
          images: images?.length ?? 0,
          requestId: context?.requestId,
        });
        const list = histories.get(id) ?? [];
        list.push({
          id: 'u-' + randomUUID(),
          role: 'user',
          text,
          sourceMessageId: context?.requestId,
        });
        histories.set(id, list);
        return { nativeId: id, turnId: 'turn-' + randomUUID() };
      },
    };

    const startServer = async (stateDir: string, port = 0) => {
      const journal = new SendJournal(stateDir);
      const service = new PierService([{ adapter, source: 'draft-e2e' }], () => true);
      const server = buildServer({ journal, service, webRoot });
      const address = await server.listen({ host: '127.0.0.1', port });
      return { journal, server, address, port: Number(new URL(address).port) };
    };

    let daemon = await startServer(stateA);
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(async () => {
      await browser.close();
      await daemon.server.close();
      await rm(root, { recursive: true, force: true });
    });

    // ---- 1. Desktop (dark): failed send (500/422) -> reload + daemon restart token rotation -> session isolation -> 1-click retry ----
    {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 860 },
        locale: 'zh-CN',
      });
      page.setDefaultTimeout(12_000);
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.addInitScript(() => {
        localStorage.setItem('ai-pier.theme', 'dark');
      });
      await page.goto(`${daemon.address}/#token=${encodeURIComponent(daemon.journal.token)}`);
      await page.locator('html[data-theme="dark"]').waitFor();

      const rowA = page.getByTestId('session-row').filter({ hasText: '会话 A 持久化验证' });
      const rowB = page.getByTestId('session-row').filter({ hasText: '会话 B 隔离验证' });
      await rowA.click();
      await page.getByText('会话 A 已就绪。', { exact: true }).waitFor();
      const sessionAId = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('session')!;
      assert.ok(sessionAId);

      const longText =
        '这是一段非常长的重要排查结论与修复要求，用户花费了很长时间输入，发送失败后刷新或重启绝对不能丢失。';
      const input = page.getByTestId('reply-input');
      await input.fill(longText);
      await page.getByLabel('选择图片或文件').setInputFiles({
        name: 'evidence-a.png',
        mimeType: 'image/png',
        buffer: ONE_PIXEL_PNG,
      });
      await page.getByAltText('evidence-a.png', { exact: true }).waitFor();

      // Trigger HTTP 500 failure
      sendBehavior = 'fail-500';
      await page.getByTestId('send').click();
      const banner = page.getByTestId('failed-send-banner');
      await banner.waitFor();
      assert.match(await banner.innerText(), /上游模型服务繁忙，请稍后重试/);
      assert.match(await banner.innerText(), /内容已自动暂存/);
      assert.equal(await editorValue(input), longText);
      await page.getByAltText('evidence-a.png', { exact: true }).waitFor();
      await assertBannerLayoutClean(page, 'desktop-dark-500');

      // Reload page directly
      await page.reload();
      await banner.waitFor();
      assert.equal(await editorValue(input), longText);
      await page.getByAltText('evidence-a.png', { exact: true }).waitFor();
      assert.match(await banner.innerText(), /上游模型服务繁忙，请稍后重试/);

      // Simulate daemon restart on the same port with a brand-new token (storeToken rotation)
      const oldToken = daemon.journal.token;
      const port = daemon.port;
      await daemon.server.close();
      daemon = await startServer(stateB, port);
      assert.notEqual(daemon.journal.token, oldToken);
      await page.goto(
        `${daemon.address}/#token=${encodeURIComponent(daemon.journal.token)}&session=${encodeURIComponent(sessionAId)}`,
      );
      await banner.waitFor();
      assert.equal(
        await page.evaluate(() => sessionStorage.getItem('ai-pier.token')),
        null,
        'access token must stay strictly in memory instead of plaintext sessionStorage',
      );
      assert.equal(
        await editorValue(input),
        longText,
        'draft text survives daemon restart token rotation',
      );
      await page.getByAltText('evidence-a.png', { exact: true }).waitFor();
      assert.match(await banner.innerText(), /上游模型服务繁忙，请稍后重试/);

      // Switch to session B, simulate network abort failure (SDK maps transport abort to delivery_unknown),
      // reload (operation_not_found on server), verify persistedUnknown keeps draft & recovery alert intact
      await rowB.click();
      await page.getByText('会话 B 隔离验证').first().waitFor();
      await page.getByText('会话 B 已就绪。', { exact: true }).waitFor();
      assert.equal(await banner.count(), 0, 'session B starts clean without session A banner');
      assert.equal(await editorValue(input), '');
      await input.fill('会话 B 的独立草稿（断网发送失败）');
      await page.route('**/api/sessions/*/messages', (route) => route.abort('failed'), {
        times: 1,
      });
      await page.getByTestId('send').click();
      const recoveryB = page.getByTestId('recovery-alert');
      await recoveryB.waitFor();
      assert.match(await recoveryB.innerText(), /未收到投递回执/);
      await page.reload();
      await recoveryB.waitFor();
      assert.equal(await editorValue(input), '会话 B 的独立草稿（断网发送失败）');
      await recoveryB.getByRole('button', { name: '已核对未送达，重新编辑' }).click();
      await recoveryB.waitFor({ state: 'detached' });
      assert.equal(await editorValue(input), '会话 B 的独立草稿（断网发送失败）');

      // Switch back to session A -> session A draft, image, and 500 failure banner are untouched
      await rowA.click();
      await banner.waitFor();
      assert.equal(await editorValue(input), longText);
      await page.getByAltText('evidence-a.png', { exact: true }).waitFor();
      assert.match(await banner.innerText(), /上游模型服务繁忙，请稍后重试/);

      // Switch back to session B once more to confirm session B draft stayed isolated from session A
      await rowB.click();
      await page.getByText('会话 B 已就绪。', { exact: true }).waitFor();
      assert.equal(await editorValue(input), '会话 B 的独立草稿（断网发送失败）');
      assert.equal(await banner.count(), 0);
      await rowA.click();
      await banner.waitFor();

      // Also verify 422 failure updates the persisted reason cleanly
      sendBehavior = 'fail-422';
      await page.getByTestId('failed-send-retry').click();
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="failed-send-banner"]')
          ?.textContent?.includes('参数校验未通过'),
      );

      // Click 1-click retry with server healthy -> delivers message and clears draft cache
      sendBehavior = 'ok';
      await page.getByTestId('failed-send-retry').click();
      await page.getByTestId('transcript').getByText(longText, { exact: true }).waitFor();
      await banner.waitFor({ state: 'detached' });
      assert.equal(await editorValue(input), '');
      assert.equal(
        await page.evaluate((id) => localStorage.getItem('ai-pier.draft.' + id), sessionAId),
        null,
        'settled draft is removed from localStorage',
      );
      assert.equal(deliveredSends.at(-1)?.images, 1);

      // Cross-tab storage event syncs draft updates immediately
      await page.evaluate((id) => {
        const key = 'ai-pier.draft.' + id;
        const val = JSON.stringify({ text: '来自另一标签页的实时草稿', updatedAt: Date.now() });
        localStorage.setItem(key, val);
        window.dispatchEvent(
          new StorageEvent('storage', { key, newValue: val, storageArea: localStorage }),
        );
      }, sessionAId);
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="reply-input"]')
          ?.textContent?.includes('来自另一标签页的实时草稿'),
      );
      // Clear synced draft before next tests
      await input.fill('');

      assert.deepEqual(pageErrors, []);
      await page.close();
    }

    // ---- 2. Mobile 390x844 (light & dark): failed-send layout + 502 delivery_unknown -> reload -> unlock & resend ----
    {
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 },
        locale: 'zh-CN',
      });
      page.setDefaultTimeout(12_000);
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.addInitScript(() => {
        localStorage.setItem('ai-pier.theme', 'light');
      });
      await page.goto(`${daemon.address}/#token=${encodeURIComponent(daemon.journal.token)}`);
      await openMobileSessionList(page);
      await page.getByTestId('session-row').filter({ hasText: '会话 A 持久化验证' }).click();
      const input = page.getByTestId('reply-input');
      await input.waitFor();

      // Verify mobile light/dark banner layout with no horizontal overflow + dismiss keeps draft
      sendBehavior = 'fail-500';
      await input.fill('移动端窄屏失败恢复验证消息');
      await page.getByTestId('send').click();
      await page.getByTestId('failed-send-banner').waitFor();
      await assertBannerLayoutClean(page, 'mobile-390-light');
      await page.evaluate(() => {
        document.documentElement.dataset.theme = 'dark';
      });
      await assertBannerLayoutClean(page, 'mobile-390-dark');
      await page.getByTestId('failed-send-dismiss').click();
      await page.getByTestId('failed-send-banner').waitFor({ state: 'detached' });
      assert.equal(
        await editorValue(input),
        '移动端窄屏失败恢复验证消息',
        'dismiss keeps draft text',
      );

      // Now test 502 delivery_unknown with text + image across reload
      sendBehavior = 'delivery-unknown';
      const unknownText = '待核对送达结果的重要消息';
      await input.fill(unknownText);
      await page.getByLabel('选择图片或文件').setInputFiles({
        name: 'unknown-photo.png',
        mimeType: 'image/png',
        buffer: ONE_PIXEL_PNG,
      });
      await page.getByAltText('unknown-photo.png', { exact: true }).waitFor();
      const countBeforeUnknown = deliveredSends.length;
      await page.getByTestId('send').click();
      const recoveryAlert = page.getByTestId('recovery-alert');
      await recoveryAlert.waitFor();
      assert.match(await recoveryAlert.innerText(), /未收到原生回执/);

      await page.reload();
      await recoveryAlert.waitFor();
      assert.equal(await editorValue(input), unknownText);
      await page.getByAltText('unknown-photo.png', { exact: true }).waitFor();
      const confirmUndelivered = recoveryAlert.getByRole('button', {
        name: '已核对未送达，重新编辑',
      });
      await confirmUndelivered.waitFor();
      await confirmUndelivered.click();
      await recoveryAlert.waitFor({ state: 'detached' });
      assert.equal(await editorValue(input), unknownText);
      await page.getByAltText('unknown-photo.png', { exact: true }).waitFor();
      assert.equal(deliveredSends.length, countBeforeUnknown, 'unlocking must not auto-resend');

      // Resend after unlocking succeeds cleanly
      sendBehavior = 'ok';
      await page.getByTestId('send').click();
      await page.getByTestId('transcript').getByText(unknownText, { exact: true }).waitFor();
      assert.equal(await editorValue(input), '');
      assert.equal(deliveredSends.length, countBeforeUnknown + 1);
      assert.equal(deliveredSends.at(-1)?.images, 1);

      // ---- 3. Reconcile delivered requestId after reload (both pending requestId and failedSend.requestId) ----
      const sessionAId = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('session')!;
      const deliveredReq1 = 'req-already-on-server-1';
      const deliveredReq2 = 'req-already-on-server-2';
      histories.get(nativeA)!.push(
        {
          id: 'srv-u1',
          role: 'user',
          text: '服务端已送达消息 1',
          sourceMessageId: deliveredReq1,
        },
        {
          id: 'srv-u2',
          role: 'user',
          text: '服务端已送达消息 2',
          sourceMessageId: deliveredReq2,
        },
      );

      // 3a: pending draft with requestId already in transcript
      await page.evaluate(
        ({ id, reqId }) => {
          localStorage.setItem(
            'ai-pier.draft.' + id,
            JSON.stringify({
              text: '服务端已送达消息 1',
              requestId: reqId,
              updatedAt: Date.now(),
            }),
          );
        },
        { id: sessionAId, reqId: deliveredReq1 },
      );
      await page.reload();
      await page
        .getByTestId('transcript')
        .getByText('服务端已送达消息 1', { exact: true })
        .waitFor();
      await page.waitForFunction(
        (id) => localStorage.getItem('ai-pier.draft.' + id) === null,
        sessionAId,
      );
      assert.equal(await editorValue(input), '');
      assert.equal(await page.getByTestId('failed-send-banner').count(), 0);
      assert.equal(await page.getByTestId('recovery-alert').count(), 0);

      // 3b: draft with failedSend.requestId already in transcript
      await page.evaluate(
        ({ id, reqId }) => {
          localStorage.setItem(
            'ai-pier.draft.' + id,
            JSON.stringify({
              text: '服务端已送达消息 2',
              failedSend: {
                message: '网络连接中断，请检查网络后重试',
                at: Date.now(),
                requestId: reqId,
              },
              updatedAt: Date.now(),
            }),
          );
        },
        { id: sessionAId, reqId: deliveredReq2 },
      );
      await page.reload();
      await page
        .getByTestId('transcript')
        .getByText('服务端已送达消息 2', { exact: true })
        .waitFor();
      await page.waitForFunction(
        (id) => localStorage.getItem('ai-pier.draft.' + id) === null,
        sessionAId,
      );
      assert.equal(await editorValue(input), '');
      assert.equal(await page.getByTestId('failed-send-banner').count(), 0);

      // ---- 4. New-session creation failure persists across reload & token rotation, then 1-click retry succeeds ----
      await openMobileCompose(page);
      const home = page.getByTestId('home-composer');
      const homePrompt = home.getByTestId('home-prompt');
      await homePrompt.fill('新建会话失败后需要跨刷新保留的首条任务');
      await home.locator('input[type="file"]').setInputFiles({
        name: 'new-session-pic.png',
        mimeType: 'image/png',
        buffer: ONE_PIXEL_PNG,
      });
      await home.locator('.new-session-photos').getByText('new-session-pic.png').waitFor();

      createShouldFail = true;
      await home.getByTestId('home-send').click();
      const homeBanner = home.getByTestId('failed-send-banner');
      await homeBanner.waitFor();
      assert.match(await homeBanner.innerText(), /创建网关临时不可用/);
      await assertBannerLayoutClean(page, 'mobile-home-failed-create');

      await page.reload();
      await home.waitFor();
      await homeBanner.waitFor();
      assert.equal(await editorValue(homePrompt), '新建会话失败后需要跨刷新保留的首条任务');
      await home.locator('.new-session-photos').getByText('new-session-pic.png').waitFor();

      createShouldFail = false;
      await homeBanner.getByTestId('failed-send-retry').click();
      await page
        .getByTestId('transcript')
        .getByText('新建会话失败后需要跨刷新保留的首条任务', { exact: true })
        .waitFor();

      // Returning to new session confirms draft and failure state are cleared
      await openMobileCompose(page);
      assert.equal(await editorValue(home.getByTestId('home-prompt')), '');
      assert.equal(await home.getByTestId('failed-send-banner').count(), 0);

      assert.deepEqual(pageErrors, []);
      await page.close();
    }
  },
);

test(
  'Chromium E2E: authenticated principal isolation preserves drafts across same-account token rotation and isolates drafts/attachments across accounts',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-draft-account-iso-'));
    const project = join(root, 'workspace');
    await mkdir(project, { recursive: true });
    const webRoot = fileURLToPath(new URL('../apps/web/dist/', import.meta.url));

    const adapter: Adapter = {
      agent: 'codex',
      supportsImageInput: true,
      async list() {
        return [];
      },
      async lookup() {
        throw new Error('not found');
      },
      async read() {
        throw new Error('not found');
      },
      async create(cwd, text) {
        return { nativeId: randomUUID(), cwd, title: text } as unknown as { nativeId: string };
      },
      async send(id) {
        return { nativeId: id };
      },
    };
    const journal = new SendJournal(root);
    const server = buildServer({
      journal,
      service: new PierService([{ adapter, source: 'account-iso-e2e' }], () => true),
      webRoot,
      policy: {
        resolvePrincipal(req) {
          const auth = req.headers.authorization;
          if (auth === 'Bearer alice-tok-1' || auth === 'Bearer alice-tok-2') {
            return { id: 'alice', role: 'admin' };
          }
          if (auth === 'Bearer bob-tok-1') {
            return { id: 'bob', role: 'admin' };
          }
          return undefined;
        },
      },
    });
    const address = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(root, { recursive: true, force: true });
    });

    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
      locale: 'zh-CN',
    });
    page.setDefaultTimeout(12_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // 1. Alice signs in and writes a home draft + attaches an image
    await page.goto(`${address}/#token=alice-tok-1`);
    const home = page.getByTestId('home-composer');
    const prompt = home.getByTestId('home-prompt');
    await prompt.waitFor();
    await prompt.fill('Alice 专属首页草稿内容');
    await home.locator('input[type="file"]').setInputFiles({
      name: 'alice-secret.png',
      mimeType: 'image/png',
      buffer: ONE_PIXEL_PNG,
    });
    await home.locator('.new-session-photos').getByText('alice-secret.png').waitFor();

    // 2. Alice rotates token (same account) -> draft and attachment are 100% preserved
    await page.goto('about:blank');
    await page.goto(`${address}/#token=alice-tok-2`);
    await prompt.waitFor();
    assert.equal(await editorValue(prompt), 'Alice 专属首页草稿内容');
    await home.locator('.new-session-photos').getByText('alice-secret.png').waitFor();

    // 3. Switch to Bob on the exact same origin -> Bob sees zero drafts or attachments from Alice
    await page.goto('about:blank');
    await page.goto(`${address}/#token=bob-tok-1`);
    await prompt.waitFor();
    assert.equal(await editorValue(prompt), '', 'Bob must never receive Alice home draft');
    assert.equal(
      await home.locator('.new-session-photos').getByText('alice-secret.png').count(),
      0,
      'Bob must never receive Alice attachments',
    );

    // 4. Switch back to Alice -> Alice's draft and attachment are still intact
    await page.goto('about:blank');
    await page.goto(`${address}/#token=alice-tok-2`);
    await prompt.waitFor();
    assert.equal(await editorValue(prompt), 'Alice 专属首页草稿内容');
    await home.locator('.new-session-photos').getByText('alice-secret.png').waitFor();

    // 5. Fail-closed: if /api/access fails with 500, user must NEVER see default admin drafts,
    //    and recovering /api/access on window refocus must NOT silently remount and wipe unsaved typing!
    await page.evaluate(() => {
      localStorage.setItem(
        'ai-pier.draft.home-composer',
        JSON.stringify({ text: '本地默认管理员机密草稿', updatedAt: Date.now() }),
      );
    });
    let accessFailCount = 0;
    let accessRecovered = false;
    await page.route('**/api/access', (route) => {
      if (accessFailCount === 0) {
        accessFailCount += 1;
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'internal_error', message: 'transient 500' } }),
        });
      }
      accessRecovered = true;
      return route.continue();
    });
    await page.goto('about:blank');
    await page.goto(`${address}/#token=bob-tok-1`);
    await prompt.waitFor();
    assert.equal(
      await editorValue(prompt),
      '',
      '/api/access 500 must fail-closed and never expose default admin draft',
    );
    await prompt.fill('降级期间刚输入的未发送临时草稿');
    await page.evaluate(() => {
      window.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    await page.waitForTimeout(300);
    assert.equal(accessRecovered, true, '/api/access should refetch and recover on refocus');
    assert.equal(
      await editorValue(prompt),
      '降级期间刚输入的未发送临时草稿',
      '/api/access recovery must never silently remount and wipe unsaved temporary draft',
    );
    // Clearing the temporary draft releases the deferred transition into Bob's verified scope
    await prompt.fill('');
    await page.waitForTimeout(150);
    await prompt.fill('恢复后写入 Bob 持久化草稿');
    await page.waitForTimeout(150);
    const bobPersistedAfterRecovery = await page.evaluate(() => {
      const prefix = 'ai-pier.draft.acct:' + encodeURIComponent('admin:bob') + ':';
      return JSON.parse(localStorage.getItem(prefix + 'home-composer') ?? '{}') as {
        text?: string;
      };
    });
    assert.equal(
      bobPersistedAfterRecovery.text,
      '恢复后写入 Bob 持久化草稿',
      'clearing temporary draft should transition into verified account persistence',
    );
    await page.unroute('**/api/access');

    // 6. Cross-tab reload: newer HomeDraft (Tab B) is not overwritten by stale PendingCreation (Tab A)
    await page.goto('about:blank');
    await page.goto(`${address}/#token=bob-tok-1`);
    await prompt.waitFor();
    await page.evaluate(() => {
      const prefix = 'ai-pier.draft.acct:' + encodeURIComponent('admin:bob') + ':';
      localStorage.setItem(
        prefix + 'new-session',
        JSON.stringify({
          agent: 'codex',
          cwd: '/tmp/tab-a',
          text: 'Tab A 过时的失败创建',
          images: [],
          requestId: 'req-stale-a',
          draftVersion: 'ver-stale-a',
          failedSend: { message: 'timeout', code: 'delivery_unknown', at: 1000 },
          updatedAt: Date.now() - 60_000,
        }),
      );
      localStorage.setItem(
        prefix + 'home-composer',
        JSON.stringify({
          text: 'Tab B 最新编辑内容',
          draftVersion: 'ver-fresh-b',
          updatedAt: Date.now(),
        }),
      );
    });
    await page.goto('about:blank');
    await page.goto(`${address}/#token=bob-tok-1`);
    await prompt.waitFor();
    assert.equal(await editorValue(prompt), 'Tab B 最新编辑内容');
    assert.equal(await home.getByTestId('failed-send-banner').count(), 0);
    const persistedAfterReload = await page.evaluate(() => {
      const prefix = 'ai-pier.draft.acct:' + encodeURIComponent('admin:bob') + ':';
      return JSON.parse(localStorage.getItem(prefix + 'home-composer') ?? '{}') as {
        text?: string;
      };
    });
    assert.equal(persistedAfterReload.text, 'Tab B 最新编辑内容');

    assert.deepEqual(pageErrors, []);
    await page.close();
  },
);

test('R4 P2 regressions: clearing ephemeral draft notifies subscribers and ephemeral images are isolated per unverified scope', async () => {
  const { createDraftStore, setDraftAccountScope, hasUnsavedEphemeralDrafts } =
    await import('../apps/web/src/draft-persistence.ts');
  const { storeImages, clearEphemeralImages, hasEphemeralImages } =
    await import('../apps/web/src/draft-images.ts');

  try {
    setDraftAccountScope('unverified:scope-a');
    let notifications = 0;
    const store = createDraftStore();
    const unsub = store.subscribeEphemeralChange(() => {
      notifications++;
    });

    store.saveDraft('sess-ephem', { text: '临时内容' });
    const afterSave = notifications;
    assert.ok(afterSave >= 1);
    store.saveDraft('sess-ephem', { text: '' });
    assert.ok(
      notifications > afterSave,
      'clearing ephemeral draft via saveDraft must notify subscribers even when primary === memory',
    );

    store.writeScopedRaw('raw-ephem', JSON.stringify({ text: 'raw', updatedAt: Date.now() }));
    const afterRaw = notifications;
    store.removeScopedRaw('raw-ephem');
    assert.ok(
      notifications > afterRaw,
      'removeScopedRaw on ephemeral scope must notify subscribers',
    );
    unsub();

    // Ephemeral images stored under unverified:scope-a must not leak into unverified:scope-b
    await storeImages([new File([ONE_PIXEL_PNG], 'a.png', { type: 'image/png' })]);
    assert.equal(hasEphemeralImages('unverified:scope-a'), true);
    assert.equal(hasEphemeralImages('unverified:scope-b'), false);
    assert.equal(hasUnsavedEphemeralDrafts('unverified:scope-a'), true);
    assert.equal(hasUnsavedEphemeralDrafts('unverified:scope-b'), false);
  } finally {
    clearEphemeralImages();
    setDraftAccountScope('');
  }
});
