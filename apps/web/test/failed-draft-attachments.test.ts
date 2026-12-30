import assert from 'node:assert/strict';
import test from 'node:test';
import { toPersistedDraftAttachments, type DraftAttachment } from '../src/draft-attachments.ts';
import {
  FAILED_DRAFT_ATTACHMENTS_MAX_SCOPES,
  clearFailedDraftAttachments,
  loadFailedDraftAttachments,
  removeFailedDraftAttachment,
  resetFailedDraftAttachmentsForTests,
  saveFailedDraftAttachment,
} from '../src/failed-draft-attachments.ts';

function makeMockSessionStorage() {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    key(i: number) {
      return [...store.keys()][i] ?? null;
    },
    getItem(k: string) {
      return store.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      store.set(k, v);
    },
    removeItem(k: string) {
      store.delete(k);
    },
  };
}

function makeFailedItem(key: string, name: string): DraftAttachment {
  return {
    key,
    name,
    size: 3,
    mediaType: 'application/pdf',
    status: 'error',
    error: 'node_upgrade_required: 当前节点不支持附件上传，请升级节点',
  };
}

test('QA1-D004: failed draft attachments survive scope switch S->T->S, isolate across scopes, and never pollute ready payloads', () => {
  resetFailedDraftAttachmentsForTests();
  const scopeS = 'session:s-1';
  const scopeT = 'session:t-1';

  const file = new File([new Uint8Array([1, 2, 3])], 'qa26-unsupported.pdf', {
    type: 'application/pdf',
  });
  const failedItem = makeFailedItem('att-501', 'qa26-unsupported.pdf');

  saveFailedDraftAttachment(scopeS, failedItem, file);

  // Scope T is completely isolated.
  assert.deepEqual(loadFailedDraftAttachments(scopeT), []);

  // Returning to Scope S restores the failed item, error reason, and original File handle for retry.
  const restored = loadFailedDraftAttachments(scopeS);
  assert.equal(restored.length, 1);
  assert.equal(restored[0]?.item.name, 'qa26-unsupported.pdf');
  assert.equal(restored[0]?.item.status, 'error');
  assert.match(restored[0]?.item.error ?? '', /node_upgrade_required/);
  assert.equal(restored[0]?.file, file);

  // Failed items NEVER enter ready persisted draft attachments / send payloads.
  assert.equal(toPersistedDraftAttachments([restored[0]!.item]), undefined);

  // Removing or clearing cleans up the scope.
  removeFailedDraftAttachment(scopeS, 'att-501');
  assert.deepEqual(loadFailedDraftAttachments(scopeS), []);

  saveFailedDraftAttachment(scopeS, failedItem, file);
  clearFailedDraftAttachments(scopeS);
  assert.deepEqual(loadFailedDraftAttachments(scopeS), []);
});

test('QA1-D004: memory and sessionStorage share identical 64-scope LRU recency and eviction order', () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const storage = makeMockSessionStorage();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: { sessionStorage: storage },
  });

  try {
    resetFailedDraftAttachmentsForTests();
    // Fill 64 scopes: scope-0 (oldest) .. scope-63 (newest).
    for (let i = 0; i < FAILED_DRAFT_ATTACHMENTS_MAX_SCOPES; i += 1) {
      saveFailedDraftAttachment(`session:scope-${i}`, makeFailedItem(`att-${i}`, `file-${i}.pdf`));
    }
    // Touch scope-0 so it becomes MRU; scope-1 is now the oldest.
    saveFailedDraftAttachment('session:scope-0', makeFailedItem('att-0-updated', 'file-0b.pdf'));
    // Add 65th scope -> BOTH memory and sessionStorage must evict scope-1, keeping scope-0!
    saveFailedDraftAttachment('session:scope-64', makeFailedItem('att-64', 'file-64.pdf'));

    const raw = storage.getItem('ai-pier:failed-draft-attachments:v1');
    assert.ok(raw);
    const persistedObj = JSON.parse(raw) as Record<string, unknown[]>;
    const persistedKeys = Object.keys(persistedObj);
    assert.equal(persistedKeys.length, FAILED_DRAFT_ATTACHMENTS_MAX_SCOPES);
    assert.equal(persistedKeys.includes('session:scope-0'), true);
    assert.equal(persistedKeys.includes('session:scope-64'), true);
    assert.equal(persistedKeys.includes('session:scope-1'), false);

    // Memory matches storage strictly: scope-1 is evicted, scope-0 and scope-64 are present.
    assert.equal(loadFailedDraftAttachments('session:scope-1').length, 0);
    assert.equal(loadFailedDraftAttachments('session:scope-0').length, 2);
    assert.equal(loadFailedDraftAttachments('session:scope-64').length, 1);
  } finally {
    resetFailedDraftAttachmentsForTests();
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: prevWindow,
      });
    }
  }
});

test('P1-5: partial removal on oldest scope refreshes both memory and sessionStorage LRU so adding 65th scope keeps exactly 64 synchronized scopes', () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const storage = makeMockSessionStorage();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: { sessionStorage: storage },
  });

  try {
    resetFailedDraftAttachmentsForTests();
    // Oldest scope-0 has 2 failed attachments; scopes 1..63 each have 1.
    saveFailedDraftAttachment('session:scope-0', makeFailedItem('att-0a', 'file-0a.pdf'));
    saveFailedDraftAttachment('session:scope-0', makeFailedItem('att-0b', 'file-0b.pdf'));
    for (let i = 1; i < FAILED_DRAFT_ATTACHMENTS_MAX_SCOPES; i += 1) {
      saveFailedDraftAttachment(`session:scope-${i}`, makeFailedItem(`att-${i}`, `file-${i}.pdf`));
    }

    // Partially remove 1 of 2 items from oldest scope-0 -> refreshes scope-0 to MRU in BOTH layers.
    removeFailedDraftAttachment('session:scope-0', 'att-0a');

    // Add 65th scope -> BOTH memory and sessionStorage must evict scope-1 (NOT scope-0) and keep exactly 64 scopes.
    saveFailedDraftAttachment('session:scope-64', makeFailedItem('att-64', 'file-64.pdf'));

    const raw = storage.getItem('ai-pier:failed-draft-attachments:v1');
    assert.ok(raw);
    const persistedKeys = Object.keys(JSON.parse(raw) as Record<string, unknown[]>);
    assert.equal(persistedKeys.length, FAILED_DRAFT_ATTACHMENTS_MAX_SCOPES);
    assert.equal(persistedKeys.includes('session:scope-0'), true);
    assert.equal(persistedKeys.includes('session:scope-64'), true);
    assert.equal(persistedKeys.includes('session:scope-1'), false);

    // Verify scope-0 retains its remaining item 'att-0b' and scope-1 is evicted from both layers.
    const scope0 = loadFailedDraftAttachments('session:scope-0');
    assert.equal(scope0.length, 1);
    assert.equal(scope0[0]?.item.key, 'att-0b');
    assert.equal(loadFailedDraftAttachments('session:scope-1').length, 0);
  } finally {
    resetFailedDraftAttachmentsForTests();
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: prevWindow,
      });
    }
  }
});

test('QA1-D004: throwing window.sessionStorage getter degrades gracefully to in-memory store without crashing', () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const restrictedWindow = {};
  Object.defineProperty(restrictedWindow, 'sessionStorage', {
    get() {
      throw new DOMException('Access is denied for this document.', 'SecurityError');
    },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: restrictedWindow,
  });

  try {
    resetFailedDraftAttachmentsForTests();
    const file = new File([new Uint8Array([9])], 'restricted.pdf', { type: 'application/pdf' });
    saveFailedDraftAttachment(
      'session:restricted',
      makeFailedItem('att-r1', 'restricted.pdf'),
      file,
    );
    const loaded = loadFailedDraftAttachments('session:restricted');
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]?.item.name, 'restricted.pdf');
    assert.equal(loaded[0]?.file, file);
    removeFailedDraftAttachment('session:restricted', 'att-r1');
    assert.deepEqual(loadFailedDraftAttachments('session:restricted'), []);
  } finally {
    resetFailedDraftAttachmentsForTests();
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: prevWindow,
      });
    }
  }
});
