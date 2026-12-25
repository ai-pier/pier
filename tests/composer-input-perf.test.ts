import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import {
  createDraftStore,
  defaultDraftStore,
  flushPendingDrafts,
  loadDraftSnapshot,
  MAX_DRAFT_SESSIONS,
  setDraftAccountScope,
  type StorageLike,
} from '../apps/web/src/draft-persistence.ts';
import {
  subscribeComposerDraft,
  subscribeSentDrafts,
  writeComposerDraft,
} from '../apps/web/src/draft-events.ts';
import { findActiveMentionQuery } from '../apps/web/src/mention-candidates.ts';

interface InstrumentedStorage extends StorageLike {
  counts: {
    getItem: number;
    setItem: number;
    removeItem: number;
    key: number;
  };
  resetCounts(): void;
  clear(): void;
  dump(): Record<string, string>;
}

function createInstrumentedStorage(options?: {
  maxBytes?: number;
  throwSecurityOnGet?: () => boolean;
}): InstrumentedStorage {
  const map = new Map<string, string>();
  const counts = { getItem: 0, setItem: 0, removeItem: 0, key: 0 };
  const totalBytes = () => {
    let bytes = 0;
    for (const [k, v] of map) bytes += k.length + v.length;
    return bytes;
  };
  return {
    counts,
    resetCounts() {
      counts.getItem = 0;
      counts.setItem = 0;
      counts.removeItem = 0;
      counts.key = 0;
    },
    clear() {
      map.clear();
    },
    get length() {
      return map.size;
    },
    key(index: number) {
      counts.key += 1;
      return [...map.keys()][index] ?? null;
    },
    getItem(key: string) {
      counts.getItem += 1;
      if (options?.throwSecurityOnGet?.()) {
        throw new DOMException('Blocked by privacy policy', 'SecurityError');
      }
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      counts.setItem += 1;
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
      counts.removeItem += 1;
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map);
    },
  };
}

function createFakeEventTarget() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  return {
    addEventListener(type: string, listener: (event: unknown) => void) {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(listener);
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: { type: string; [key: string]: unknown }) {
      const bucket = listeners.get(event.type);
      if (!bucket) return true;
      for (const listener of [...bucket]) listener(event);
      return true;
    },
  };
}

test('deferPersist typing hot path performs zero sync storage writes or key scans with 50x10KB drafts, then flushes once', async () => {
  let clock = 1_750_000_000_000;
  const local = createInstrumentedStorage();
  const legacy = createInstrumentedStorage();
  const payload10KB = 'x'.repeat(10 * 1024);
  for (let i = 0; i < MAX_DRAFT_SESSIONS; i++) {
    local.setItem(
      `ai-pier.draft.seed-${i}`,
      JSON.stringify({
        text: `${i}:${payload10KB}`,
        updatedAt: clock - (MAX_DRAFT_SESSIONS - i) * 1000,
      }),
    );
  }
  const store = createDraftStore({
    storage: local,
    legacyStorage: legacy,
    now: () => clock,
    deferPersistMs: 30,
    onDiscardImages: () => {},
  });

  // Prime snapshot once (simulates initial mount of Composer).
  assert.equal(store.loadDraftSnapshot('sess-hot').text, '');
  local.resetCounts();
  legacy.resetCounts();

  const start = performance.now();
  let typed = '';
  for (let i = 0; i < 200; i++) {
    clock += 10;
    typed += 'a';
    store.saveDraft('sess-hot', { text: typed }, { deferPersist: true });
    const snap = store.loadDraftSnapshot('sess-hot');
    assert.equal(snap.text, typed);
    assert.equal(
      Object.is(snap, store.loadDraftSnapshot('sess-hot')),
      true,
      'getSnapshot must satisfy Object.is stability without changes',
    );
  }
  const elapsedMs = performance.now() - start;

  assert.equal(local.counts.setItem, 0, '0 synchronous localStorage.setItem during 200 keystrokes');
  assert.equal(local.counts.getItem, 0, '0 synchronous localStorage.getItem during 200 keystrokes');
  assert.equal(local.counts.key, 0, '0 synchronous localStorage.key() scans during 200 keystrokes');
  assert.equal(
    legacy.counts.removeItem,
    0,
    '0 synchronous sessionStorage.removeItem during 200 keystrokes',
  );
  assert.ok(
    elapsedMs < 100,
    `200 deferred keystrokes should finish well under 100ms, took ${elapsedMs.toFixed(2)}ms`,
  );

  // Wait for trailing debounce timer to flush once.
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(local.counts.setItem, 1, 'trailing debounce flushes to localStorage exactly once');
  const persisted = JSON.parse(local.getItem('ai-pier.draft.sess-hot')!) as { text: string };
  assert.equal(persisted.text, typed);
});

test('flushPendingDrafts, pagehide, visibilitychange(hidden), requestId send, and clear all persist synchronously', () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const fakeWindow = createFakeEventTarget();
  const fakeDocument = Object.assign(createFakeEventTarget(), { visibilityState: 'visible' });
  Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: fakeDocument, configurable: true });

  try {
    const local = createInstrumentedStorage();
    const legacy = createInstrumentedStorage();
    const store = createDraftStore({
      storage: local,
      legacyStorage: legacy,
      deferPersistMs: 60_000,
      onDiscardImages: () => {},
    });

    // 1. Explicit flushPendingDrafts()
    store.saveDraft('s1', { text: 'unsaved-1' }, { deferPersist: true });
    assert.equal(local.getItem('ai-pier.draft.s1'), null);
    store.flushPendingDrafts();
    assert.ok(local.getItem('ai-pier.draft.s1')?.includes('unsaved-1'));

    // 2. pagehide event flushes immediately
    store.saveDraft('s2', { text: 'unsaved-pagehide' }, { deferPersist: true });
    assert.equal(local.getItem('ai-pier.draft.s2'), null);
    fakeWindow.dispatchEvent({ type: 'pagehide' });
    assert.ok(local.getItem('ai-pier.draft.s2')?.includes('unsaved-pagehide'));

    // 3. visibilitychange (hidden) flushes immediately
    store.saveDraft('s3', { text: 'unsaved-hidden' }, { deferPersist: true });
    assert.equal(local.getItem('ai-pier.draft.s3'), null);
    fakeDocument.visibilityState = 'hidden';
    fakeDocument.dispatchEvent({ type: 'visibilitychange' });
    assert.ok(local.getItem('ai-pier.draft.s3')?.includes('unsaved-hidden'));

    // 4. Critical state change (requestId on send) bypasses deferPersist and persists immediately
    store.saveDraft('s4', { text: 'typing' }, { deferPersist: true });
    assert.equal(local.getItem('ai-pier.draft.s4'), null);
    store.saveDraft('s4', { text: 'typing', requestId: 'req-sync-1' }, { deferPersist: true });
    const sentRecord = JSON.parse(local.getItem('ai-pier.draft.s4')!) as { requestId?: string };
    assert.equal(sentRecord.requestId, 'req-sync-1');

    // 5. Clearing draft bypasses deferPersist and removes synchronously
    store.saveDraft('s4', { text: '' }, { deferPersist: true });
    assert.equal(local.getItem('ai-pier.draft.s4'), null);
  } finally {
    Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true });
  }
});

test('P0-1: unmounting all subscribers then mutating/clearing storage from another tab never resurrects stale draft on remount', () => {
  const prevLocal = globalThis.localStorage;
  const prevSession = globalThis.sessionStorage;
  const prevWindow = globalThis.window;
  const local = createInstrumentedStorage();
  const session = createInstrumentedStorage();
  const fakeWindow = createFakeEventTarget();
  Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true });
  Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true });

  try {
    // Mount subscriber for sess-x and populate hot cache.
    const unsub1 = subscribeComposerDraft(() => {}, 'sess-x');
    writeComposerDraft('sess-x', { text: 'old-draft' });
    assert.equal(loadDraftSnapshot('sess-x').text, 'old-draft');

    // Unmount all subscribers (e.g. navigate back to home) -> storage listener detached.
    unsub1();

    // Another tab deletes sess-x from localStorage while 0 subscribers exist.
    local.removeItem('ai-pier.draft.sess-x');

    // Remount: getSnapshot BEFORE subscribe AND AFTER subscribe must never see 'old-draft'.
    assert.equal(loadDraftSnapshot('sess-x').text, '', 'pre-subscribe snapshot must not resurrect');
    const unsub2 = subscribeComposerDraft(() => {}, 'sess-x');
    assert.equal(loadDraftSnapshot('sess-x').text, '', 'post-subscribe snapshot must stay empty');

    // Typing a new character must NOT resurrect 'old-draft'.
    writeComposerDraft(
      'sess-x',
      { ...loadDraftSnapshot('sess-x'), text: 'new-char' },
      { deferPersist: true },
    );
    flushPendingDrafts();
    assert.equal(
      (JSON.parse(local.getItem('ai-pier.draft.sess-x')!) as { text: string }).text,
      'new-char',
    );

    // Repeat with external overwrite while unsubscribed.
    unsub2();
    local.setItem(
      'ai-pier.draft.sess-x',
      JSON.stringify({ text: 'other-tab-edit', updatedAt: Date.now() }),
    );
    const unsub3 = subscribeComposerDraft(() => {}, 'sess-x');
    assert.equal(loadDraftSnapshot('sess-x').text, 'other-tab-edit');
    unsub3();
  } finally {
    defaultDraftStore.invalidateCache();
    Object.defineProperty(globalThis, 'localStorage', { value: prevLocal, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: prevSession, configurable: true });
    Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
  }
});

test('P1-1: LRU cap and QuotaExceededError eviction never evict an active dirty draft, and dual-dirty clear+flush preserves only surviving draft', () => {
  let clock = 1_750_000_000_000;
  const local = createInstrumentedStorage();
  const store = createDraftStore({
    storage: local,
    legacyStorage: createInstrumentedStorage(),
    now: () => clock,
    deferPersistMs: 60_000,
    onDiscardImages: () => {},
  });

  // Seed MAX_DRAFT_SESSIONS drafts; sess-0 is the oldest on disk, sess-1 is second oldest.
  for (let i = 0; i < MAX_DRAFT_SESSIONS; i++) {
    clock += 100;
    store.saveDraft(`sess-${i}`, { text: `seed-${i}` });
  }

  // User starts typing in oldest sess-0 (dirty in memory; disk still has oldest updatedAt).
  clock += 100;
  store.saveDraft('sess-0', { text: 'actively-typing-in-sess-0' }, { deferPersist: true });

  // Another session writes immediately, triggering LRU enforcement.
  clock += 100;
  store.saveDraft('sess-50', { text: 'new-session-50' });

  // sess-0 MUST survive (not evicted!), while oldest non-dirty sess-1 IS evicted.
  assert.equal(store.loadDraftSnapshot('sess-0').text, 'actively-typing-in-sess-0');
  assert.equal(store.loadDraft('sess-1').text, '', 'oldest non-dirty draft is evicted instead');
  store.flushPendingDrafts();
  assert.ok(local.getItem('ai-pier.draft.sess-0')?.includes('actively-typing-in-sess-0'));

  // QuotaExceededError eviction must also skip active dirty drafts.
  const tight = createInstrumentedStorage({ maxBytes: 420 });
  const quotaStore = createDraftStore({
    storage: tight,
    legacyStorage: createInstrumentedStorage(),
    now: () => clock,
    deferPersistMs: 60_000,
    onDiscardImages: () => {},
  });
  clock += 100;
  quotaStore.saveDraft('q-dirty', { text: 'D'.repeat(80) });
  clock += 100;
  quotaStore.saveDraft('q-clean', { text: 'C'.repeat(80) });
  clock += 100;
  // Make q-dirty actively dirty in memory while its disk updatedAt is oldest.
  quotaStore.saveDraft('q-dirty', { text: 'D'.repeat(82) }, { deferPersist: true });
  clock += 100;
  // Trigger quota pressure: q-clean (non-dirty) must be evicted, q-dirty stays intact!
  quotaStore.saveDraft('q-new', { text: 'N'.repeat(110) });
  assert.equal(quotaStore.loadDraftSnapshot('q-dirty').text, 'D'.repeat(82));
  assert.equal(quotaStore.loadDraft('q-clean').text, '');

  // Dual-dirty: edit A & B, clear A, flush -> A stays empty, B persists.
  const local2 = createInstrumentedStorage();
  const dualStore = createDraftStore({
    storage: local2,
    legacyStorage: createInstrumentedStorage(),
    now: () => clock,
    deferPersistMs: 60_000,
    onDiscardImages: () => {},
  });
  dualStore.saveDraft('dual-a', { text: 'draft-a' }, { deferPersist: true });
  dualStore.saveDraft('dual-b', { text: 'draft-b' }, { deferPersist: true });
  dualStore.saveDraft('dual-a', { text: '' }, { deferPersist: true });
  dualStore.flushPendingDrafts();
  assert.equal(local2.getItem('ai-pier.draft.dual-a'), null, 'cleared draft A stays absent');
  assert.ok(local2.getItem('ai-pier.draft.dual-b')?.includes('draft-b'), 'draft B persists');
});

test('P2-1: account scope switch, #share= switch, storage fallback, and storage.clear() handle dirty drafts safely', async () => {
  const prevLocal = globalThis.localStorage;
  const prevSession = globalThis.sessionStorage;
  const prevWindow = globalThis.window;
  const local = createInstrumentedStorage();
  const session = createInstrumentedStorage();
  const fakeWindow = createFakeEventTarget();
  Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true });
  Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true });

  try {
    // 1. Account scope switch flushes to old account key and never leaks to new account key.
    setDraftAccountScope('ws/user:alice');
    writeComposerDraft('s-scope', { text: 'alice-secret' }, { deferPersist: true });
    assert.equal(local.getItem('ai-pier.draft.acct:ws%2Fuser%3Aalice:s-scope'), null);
    setDraftAccountScope('ws/user:bob');
    assert.ok(
      local.getItem('ai-pier.draft.acct:ws%2Fuser%3Aalice:s-scope')?.includes('alice-secret'),
      'account scope switch flushes dirty draft to old key',
    );
    assert.equal(
      local.getItem('ai-pier.draft.acct:ws%2Fuser%3Abob:s-scope'),
      null,
      'dirty draft must not leak into new account key',
    );
    assert.equal(loadDraftSnapshot('s-scope').text, '');
    setDraftAccountScope('');

    // 2. #share= scope switch flushes dirty draft to previous share/workspace key before switching.
    let shareScope = '';
    const shareLocal = createInstrumentedStorage();
    const shareStore = createDraftStore({
      storage: shareLocal,
      legacyStorage: createInstrumentedStorage(),
      getScope: () => shareScope,
      deferPersistMs: 60_000,
      onDiscardImages: () => {},
    });
    shareStore.saveDraft('s-share', { text: 'workspace-dirty' }, { deferPersist: true });
    assert.equal(shareLocal.getItem('ai-pier.draft.s-share'), null);
    shareScope = 'share-xyz';
    assert.equal(shareStore.loadDraftSnapshot('s-share').text, '');
    assert.ok(
      shareLocal.getItem('ai-pier.draft.s-share')?.includes('workspace-dirty'),
      'share scope switch flushes prior workspace dirty draft',
    );

    // 3. Storage SecurityError fallback preserves pending dirty draft before switching to memoryStorage.
    let throwSecurity = false;
    const flakyLocal = createInstrumentedStorage({ throwSecurityOnGet: () => throwSecurity });
    const flakyStore = createDraftStore({
      storage: flakyLocal,
      legacyStorage: null,
      deferPersistMs: 60_000,
      onDiscardImages: () => {},
    });
    flakyStore.saveDraft('s-flaky', { text: 'before-security-err' }, { deferPersist: true });
    throwSecurity = true;
    // Triggering getItem on another key causes memoryFallback = true.
    assert.equal(flakyStore.loadDraft('other-key').text, '');
    assert.equal(flakyStore.isUsingMemoryFallback(), true);
    // Next access detects primary switch (flakyLocal -> memoryStorage) and flushes dirty draft before reset.
    assert.equal(flakyStore.loadDraft('other-key').text, '');
    assert.ok(
      flakyLocal.dump()['ai-pier.draft.s-flaky']?.includes('before-security-err'),
      'dirty draft must be flushed before switching away from primary storage',
    );

    // 4. storage.clear() (storage event with key: null) cancels pending dirty timer and does not resurrect.
    const clearLocal = createInstrumentedStorage();
    Object.defineProperty(globalThis, 'localStorage', { value: clearLocal, configurable: true });
    defaultDraftStore.invalidateCache();
    const unsub = subscribeComposerDraft(() => {}, 's-clear-race');
    try {
      const fastStore = createDraftStore({
        storage: clearLocal,
        legacyStorage: createInstrumentedStorage(),
        deferPersistMs: 25,
        onDiscardImages: () => {},
      });
      fastStore.saveDraft('s-clear-race', { text: 'pending-before-clear' }, { deferPersist: true });
      clearLocal.clear();
      fastStore.invalidateCache();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(
        clearLocal.getItem('ai-pier.draft.s-clear-race'),
        null,
        'cancelled dirty timer after storage.clear() must not resurrect draft',
      );

      // Same check via defaultDraftStore + storage event { key: null }.
      writeComposerDraft('s-clear-race', { text: 'pending-default' }, { deferPersist: true });
      clearLocal.clear();
      fakeWindow.dispatchEvent({ type: 'storage', key: null });
      flushPendingDrafts();
      assert.equal(clearLocal.getItem('ai-pier.draft.s-clear-race'), null);
      assert.equal(loadDraftSnapshot('s-clear-race').text, '');
    } finally {
      unsub();
    }
  } finally {
    setDraftAccountScope('');
    defaultDraftStore.invalidateCache();
    Object.defineProperty(globalThis, 'localStorage', { value: prevLocal, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: prevSession, configurable: true });
    Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
  }
});

test('structural snapshot stability preserves mentions/images references on text-only edits and targeted subscriptions isolate sessions', () => {
  const prevLocal = globalThis.localStorage;
  const prevSession = globalThis.sessionStorage;
  const prevWindow = globalThis.window;
  const local = createInstrumentedStorage();
  const session = createInstrumentedStorage();
  const fakeWindow = createFakeEventTarget();
  Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true });
  Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true });

  try {
    const initialMentions = [
      { sessionId: 'peer-1', title: 'Peer Session', agent: 'codex' as const },
    ];
    const initialImages = [{ key: 'img-1', name: 'a.png', size: 64 }];
    writeComposerDraft('sess-a', {
      text: 'hello',
      mentions: initialMentions,
      images: initialImages,
    });
    const snap1 = loadDraftSnapshot('sess-a');
    assert.equal(snap1.mentions?.length, 1);

    let hitsA = 0;
    let hitsB = 0;
    let hitsSentA = 0;
    let hitsGlobal = 0;
    const unsubA = subscribeComposerDraft(() => {
      hitsA += 1;
    }, 'sess-a');
    const unsubB = subscribeComposerDraft(() => {
      hitsB += 1;
    }, 'sess-b');
    const unsubSentA = subscribeSentDrafts('sess-a', () => {
      hitsSentA += 1;
    });
    const unsubGlobal = subscribeComposerDraft(() => {
      hitsGlobal += 1;
    });

    try {
      // Re-prime snap1 after subscribe (0->1 clears clean cache, which is expected).
      const primed = loadDraftSnapshot('sess-a');
      writeComposerDraft(
        'sess-a',
        {
          ...primed,
          text: 'hello world',
          mentions: [{ sessionId: 'peer-1', title: 'Peer Session', agent: 'codex' }],
          images: [{ key: 'img-1', name: 'a.png', size: 64 }],
        },
        { deferPersist: true },
      );

      const snap2 = loadDraftSnapshot('sess-a');
      assert.equal(snap2.text, 'hello world');
      assert.strictEqual(
        snap2.mentions,
        primed.mentions,
        'unchanged mentions must keep === reference',
      );
      assert.strictEqual(snap2.images, primed.images, 'unchanged images must keep === reference');
      assert.equal(hitsA, 1, 'target session subscriber notified');
      assert.equal(hitsB, 0, 'unrelated session subscriber must NOT be woken');
      assert.equal(hitsSentA, 0, 'sentDrafts subscriber must NOT be woken on typing');
      assert.equal(hitsGlobal, 1, 'unscoped global subscriber notified');

      // Writing a sent draft wakes subscribeSentDrafts('sess-a') without waking sess-b.
      writeComposerDraft('sent:sess-a:req-1', { text: 'sent', requestId: 'req-1' });
      assert.equal(hitsSentA, 1, 'sentDrafts subscriber notified on sent draft write');
      assert.equal(hitsB, 0);

      // Cross-tab storage event invalidates cache and refreshes snapshot.
      flushPendingDrafts();
      local.setItem(
        'ai-pier.draft.sess-a',
        JSON.stringify({ text: 'from-other-tab', updatedAt: Date.now() }),
      );
      fakeWindow.dispatchEvent({ type: 'storage', key: 'ai-pier.draft.sess-a' });
      assert.equal(loadDraftSnapshot('sess-a').text, 'from-other-tab');
      assert.equal(hitsA, 2, 'cross-tab storage event notifies target session');
      assert.equal(hitsB, 0, 'cross-tab storage event does not wake unrelated session');
    } finally {
      unsubA();
      unsubB();
      unsubSentA();
      unsubGlobal();
      defaultDraftStore.invalidateCache();
    }
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { value: prevLocal, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: prevSession, configurable: true });
    Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
  }
});

test('P2-2: findActiveMentionQuery exits in O(1) bounded window even on 200KB plain text', () => {
  let phraseChecks = 0;
  const hugePlainText = 'a'.repeat(200 * 1024);
  const start = performance.now();
  for (let i = 0; i < 2000; i++) {
    const caret = hugePlainText.length - i;
    const range = findActiveMentionQuery(hugePlainText, caret, () => {
      phraseChecks += 1;
      return true;
    });
    assert.equal(range, null);
  }
  const elapsedMs = performance.now() - start;
  assert.equal(phraseChecks, 0, 'acceptsPhrase must never be called when no @ is in window');
  assert.ok(
    elapsedMs < 50,
    `2000 bounded-window mention checks on 200KB text should take <50ms, took ${elapsedMs.toFixed(2)}ms`,
  );

  // Verify valid @ query still works accurately.
  const active = findActiveMentionQuery('please check @backend', 'please check @backend'.length);
  assert.deepEqual(active, { start: 13, end: 21, query: 'backend' });
});

test('sentDrafts caches per-session sent keys under active storage sync with 0 localStorage.key() scans', () => {
  const local = createInstrumentedStorage();
  const session = createInstrumentedStorage();
  const now = 1_770_000_000_000;
  for (let i = 0; i < 40; i++) {
    local.setItem(
      `ai-pier.draft.other-${i}`,
      JSON.stringify({ text: 'payload', updatedAt: now - i * 100 }),
    );
  }
  const store = createDraftStore({
    storage: local,
    legacyStorage: session,
    now: () => now,
  });
  store.setStorageSyncActive(true);

  assert.deepEqual(store.sentDrafts('sess-hot'), []);
  local.resetCounts();
  session.resetCounts();
  for (let i = 0; i < 50; i++) {
    assert.deepEqual(store.sentDrafts('sess-hot'), []);
  }
  assert.equal(local.counts.key, 0, 'cached sentDrafts must not scan localStorage.key()');
  assert.equal(session.counts.key, 0, 'cached sentDrafts must not scan sessionStorage.key()');

  const sentId = store.sentDraftId('sess-hot', 'req-1');
  store.saveDraft(sentId, { text: 'hello', requestId: 'req-1', submittedAt: now });
  assert.deepEqual(store.sentDrafts('sess-hot'), [sentId]);

  store.saveDraft(sentId, { text: '' });
  assert.deepEqual(store.sentDrafts('sess-hot'), []);
});
