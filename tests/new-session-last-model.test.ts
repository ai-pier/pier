import assert from 'node:assert/strict';
import test from 'node:test';
import { nativeProviderId, type ReplyModels } from '../packages/core/src/index.ts';
import {
  readLastUsedModel,
  rememberCreatedSessionDefaults,
  resolveRememberedModelSettings,
  saveLastUsedModel,
} from '../apps/web/src/new-session-draft.ts';

function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  const fake: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
  const previous = globalThis.localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    value: fake,
    configurable: true,
    writable: true,
  });
  return {
    store,
    restore() {
      if (previous === undefined) {
        delete (globalThis as { localStorage?: Storage }).localStorage;
      } else {
        Object.defineProperty(globalThis, 'localStorage', {
          value: previous,
          configurable: true,
          writable: true,
        });
      }
    },
  };
}

test('readLastUsedModel and saveLastUsedModel isolate agents and providers and clear on reset', (t) => {
  const storage = installMemoryLocalStorage();
  t.after(() => storage.restore());

  saveLastUsedModel('agy', { model: 'gemini-4-neon', effort: 'xhigh' });
  saveLastUsedModel('codex', { model: 'gpt-5.4', effort: 'high' });
  saveLastUsedModel('codex', { model: 'proxy-model', effort: 'medium' }, 'gateway-1');

  assert.deepEqual(readLastUsedModel('agy'), { model: 'gemini-4-neon', effort: 'xhigh' });
  assert.deepEqual(readLastUsedModel('codex', nativeProviderId), {
    model: 'gpt-5.4',
    effort: 'high',
  });
  assert.deepEqual(readLastUsedModel('codex', 'gateway-1'), {
    model: 'proxy-model',
    effort: 'medium',
  });

  // Effort-only override (using native default model) persists cleanly.
  saveLastUsedModel('agy', { effort: 'xhigh' });
  assert.deepEqual(readLastUsedModel('agy'), { effort: 'xhigh' });

  // Resetting clears the persisted key without touching other providers/agents.
  saveLastUsedModel('agy', undefined);
  assert.equal(readLastUsedModel('agy'), undefined);
  assert.deepEqual(readLastUsedModel('codex'), { model: 'gpt-5.4', effort: 'high' });

  // Malformed values and invalid agent ids fail closed.
  storage.store.set('ai-pier.last-model.agy', '{not-json');
  assert.equal(readLastUsedModel('agy'), undefined);
  assert.equal(readLastUsedModel('../bad'), undefined);
});

test('resolveRememberedModelSettings drops obsolete native models and unsupported efforts', () => {
  const nativeCatalog: ReplyModels = {
    controls: { model: true, effort: true },
    current: { model: 'gemini-4-neon', effort: 'high' },
    models: [
      {
        id: 'gemini-4-neon',
        name: 'Gemini Neon',
        defaultEffort: 'high',
        efforts: [
          { id: 'low', description: '' },
          { id: 'high', description: '' },
          { id: 'xhigh', description: '' },
        ],
      },
      {
        id: 'orchestrator-neon',
        name: 'Orchestrator (Neon)',
        efforts: [],
      },
    ],
  };

  // Cold start without catalog preserves remembered values as-is.
  assert.deepEqual(
    resolveRememberedModelSettings({
      remembered: { model: 'gemini-4-neon', effort: 'xhigh' },
      isProxy: false,
    }),
    { model: 'gemini-4-neon', effort: 'xhigh' },
  );

  // Valid native model + valid effort passes through.
  assert.deepEqual(
    resolveRememberedModelSettings({
      remembered: { model: 'gemini-4-neon', effort: 'xhigh' },
      catalog: nativeCatalog,
      isProxy: false,
    }),
    { model: 'gemini-4-neon', effort: 'xhigh' },
  );

  // Obsolete native model is dropped; effort still valid for current default model is kept.
  assert.deepEqual(
    resolveRememberedModelSettings({
      remembered: { model: 'gemini-retired', effort: 'xhigh' },
      catalog: nativeCatalog,
      isProxy: false,
    }),
    { effort: 'xhigh' },
  );

  // Obsolete native model + unsupported effort clears completely.
  assert.equal(
    resolveRememberedModelSettings({
      remembered: { model: 'gemini-retired', effort: 'ultra' },
      catalog: nativeCatalog,
      isProxy: false,
    }),
    undefined,
  );

  // Valid native model that does not support reasoning strips stale effort.
  assert.deepEqual(
    resolveRememberedModelSettings({
      remembered: { model: 'orchestrator-neon', effort: 'xhigh' },
      catalog: nativeCatalog,
      isProxy: false,
    }),
    { model: 'orchestrator-neon' },
  );

  // Proxy mode keeps custom model names not listed in catalog, while stripping unsupported effort.
  const proxyCatalog: ReplyModels = {
    controls: { model: true, effort: true },
    models: [
      {
        id: 'known-plain',
        name: 'Plain',
        efforts: [],
      },
    ],
  };
  assert.deepEqual(
    resolveRememberedModelSettings({
      remembered: { model: 'known-plain', effort: 'xhigh' },
      catalog: proxyCatalog,
      isProxy: true,
    }),
    { model: 'known-plain' },
  );
  assert.deepEqual(
    resolveRememberedModelSettings({
      remembered: { model: 'custom-proxy-model', effort: 'high' },
      catalog: proxyCatalog,
      isProxy: true,
    }),
    { model: 'custom-proxy-model' },
  );
});

test('rememberCreatedSessionDefaults persists and resets last used model/effort', (t) => {
  const storage = installMemoryLocalStorage();
  t.after(() => storage.restore());

  rememberCreatedSessionDefaults({
    demo: false,
    agent: 'agy',
    deviceId: '',
    cwd: '/tmp/work',
    providerId: nativeProviderId,
    effectivePermissionMode: 'full-access',
    permissionTouched: true,
    modelTouched: true,
    sessionId: 'agy.local.1',
    effectiveSettings: { model: 'gemini-4-neon', effort: 'xhigh', permissionMode: 'full-access' },
    usingProxy: false,
  });
  assert.deepEqual(readLastUsedModel('agy'), { model: 'gemini-4-neon', effort: 'xhigh' });

  // Demo mode must never overwrite persisted defaults.
  rememberCreatedSessionDefaults({
    demo: true,
    agent: 'agy',
    deviceId: '',
    cwd: '/tmp/work',
    providerId: nativeProviderId,
    permissionTouched: false,
    modelTouched: true,
    sessionId: 'agy.local.demo',
    effectiveSettings: { model: 'other', effort: 'low' },
    usingProxy: false,
  });
  assert.deepEqual(readLastUsedModel('agy'), { model: 'gemini-4-neon', effort: 'xhigh' });

  // Explicitly resetting model back to native default clears persisted model/effort on create.
  rememberCreatedSessionDefaults({
    demo: false,
    agent: 'agy',
    deviceId: '',
    cwd: '/tmp/work',
    providerId: nativeProviderId,
    permissionTouched: false,
    modelTouched: true,
    sessionId: 'agy.local.2',
    effectiveSettings: undefined,
    usingProxy: false,
  });
  assert.equal(readLastUsedModel('agy'), undefined);
});
