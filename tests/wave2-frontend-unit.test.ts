import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { PierClientError } from '../packages/sdk/src/index.ts';
import { deriveComposerRecovery } from '../apps/web/src/composer-recovery.ts';
import {
  createBeforeSendController,
  runComposerBeforeSend,
} from '../apps/web/src/composer-before-send.ts';
import { writeComposerDraft } from '../apps/web/src/composer-draft.ts';
import type { Draft } from '../apps/web/src/draft-schema.ts';
import { loadDraft } from '../apps/web/src/environment.ts';
import { deriveComposerSendDisabled } from '../apps/web/src/composer-send-state.ts';
import { readOnlyReason } from '../apps/web/src/composer-access.ts';
import { deriveSettingsConflict } from '../apps/web/src/composer-conflict.ts';
import { shouldRotateForkRequestId } from '../apps/web/src/fork-request-id.ts';
import { streamConnectionState, deriveConnectionStatus } from '../apps/web/src/usePierEvents.ts';
import { resolvePreviewWsUrl } from '../plugins/preview/src/web/ws-url.ts';

test('U6 recovery: 503/500 lookup error is a hard error that does not masquerade as not-found', () => {
  // After a refresh the in-memory mutation state is gone, so there is no local attempt.
  const hard = deriveComposerRecovery({
    hasRequestId: true,
    delivered: false,
    hasLocalAttempt: false,
    localUnknown: false,
    lookupCode: 'operation_unavailable',
    recoveryIsError: true,
    recoveryIsFetching: false,
    stale: false,
  });
  assert.equal(hard.hardLookupError, true);
  assert.equal(hard.awaitingReceipt, true);
  assert.equal(hard.locked, true);
  assert.equal(hard.needsVerification, false);
  assert.equal(hard.canConfirmUndelivered, false);
});

test('U6 recovery: network error without a Pier code is also a hard lookup error', () => {
  const network = deriveComposerRecovery({
    hasRequestId: true,
    delivered: false,
    hasLocalAttempt: false,
    localUnknown: false,
    lookupCode: undefined,
    recoveryIsError: true,
    recoveryIsFetching: false,
    stale: false,
  });
  assert.equal(network.hardLookupError, true);
});

test('U6 recovery: operation_not_found stays on the verification path, not the hard-error path', () => {
  const notFound = deriveComposerRecovery({
    hasRequestId: true,
    delivered: false,
    hasLocalAttempt: false,
    localUnknown: true,
    lookupCode: 'operation_not_found',
    recoveryIsError: true,
    recoveryIsFetching: false,
    stale: false,
  });
  assert.equal(notFound.hardLookupError, false);
  assert.equal(notFound.needsVerification, true);
  assert.equal(notFound.canConfirmUndelivered, true);
});

test('U6 recovery: completed/failed records settle and unlock', () => {
  for (const recordedState of ['completed', 'failed'] as const) {
    const state = deriveComposerRecovery({
      hasRequestId: true,
      delivered: false,
      hasLocalAttempt: true,
      localUnknown: false,
      recordedState,
      lookupCode: undefined,
      recoveryIsError: false,
      recoveryIsFetching: false,
      stale: false,
    });
    assert.equal(state.settled, true);
    assert.equal(state.awaitingReceipt, false);
    assert.equal(state.locked, false);
  }
});

test('N1 recovery: stale disables the query with no conclusion and must not lock the composer', () => {
  // Persisted requestId survives a refresh; the in-memory mutation is gone
  // and the session detail is stale (daemon restart / device offline), so the
  // recovery query is never enabled: no record, no error, not fetching.
  const staleUnqueried = deriveComposerRecovery({
    hasRequestId: true,
    delivered: false,
    hasLocalAttempt: false,
    localUnknown: false,
    recordedState: undefined,
    lookupCode: undefined,
    recoveryIsError: false,
    recoveryIsFetching: false,
    stale: true,
  });
  assert.equal(staleUnqueried.staleUnqueried, true);
  assert.equal(staleUnqueried.hardLookupError, false);
  assert.equal(staleUnqueried.awaitingReceipt, false);
  assert.equal(staleUnqueried.locked, false);
  assert.equal(staleUnqueried.canConfirmUndelivered, false);
});

test('N1 recovery: stale while a fetch is in flight keeps the receipt lock', () => {
  const fetching = deriveComposerRecovery({
    hasRequestId: true,
    delivered: false,
    hasLocalAttempt: false,
    localUnknown: false,
    recordedState: undefined,
    lookupCode: undefined,
    recoveryIsError: false,
    recoveryIsFetching: true,
    stale: true,
  });
  assert.equal(fetching.staleUnqueried, false);
  assert.equal(fetching.awaitingReceipt, true);
  assert.equal(fetching.locked, true);
});

test('N1 recovery: stale with a cached non-settled conclusion still locks', () => {
  const submitted = deriveComposerRecovery({
    hasRequestId: true,
    delivered: false,
    hasLocalAttempt: false,
    localUnknown: false,
    recordedState: 'submitted',
    lookupCode: undefined,
    recoveryIsError: false,
    recoveryIsFetching: false,
    stale: true,
  });
  assert.equal(submitted.staleUnqueried, false);
  assert.equal(submitted.awaitingReceipt, true);
  assert.equal(submitted.locked, true);

  const unknown = deriveComposerRecovery({
    hasRequestId: true,
    delivered: false,
    hasLocalAttempt: false,
    localUnknown: false,
    recordedState: 'unknown',
    lookupCode: undefined,
    recoveryIsError: false,
    recoveryIsFetching: false,
    stale: true,
  });
  assert.equal(unknown.staleUnqueried, false);
  assert.equal(unknown.locked, true);
  // Stale blocks the one-click confirmation; the universal unlock exit covers it.
  assert.equal(unknown.canConfirmUndelivered, false);
});

test('N1 recovery: stale plus a real lookup error stays a hard error', () => {
  const hard = deriveComposerRecovery({
    hasRequestId: true,
    delivered: false,
    hasLocalAttempt: false,
    localUnknown: false,
    lookupCode: 'operation_unavailable',
    recoveryIsError: true,
    recoveryIsFetching: false,
    stale: true,
  });
  assert.equal(hard.staleUnqueried, false);
  assert.equal(hard.hardLookupError, true);
  assert.equal(hard.locked, true);
});

test('U13: disconnected link disables send even with payload and no other blocker', () => {
  const base = {
    voiceActive: false,
    hasPayload: true,
    stale: false,
    busy: false,
    locked: false,
    occupied: false,
    choosing: false,
    connectionDisconnected: false,
    imagesNotAccepted: false,
  };
  assert.equal(deriveComposerSendDisabled(base), false);
  assert.equal(deriveComposerSendDisabled({ ...base, connectionDisconnected: true }), true);
});

test('U13: disconnect alone is not an editor lock (editing stays allowed)', () => {
  // The editor disabled flag is driven by `locked`; disconnect only feeds the
  // send predicate. Assert the two concerns stay separable.
  const recovery = deriveComposerRecovery({
    hasRequestId: false,
    delivered: false,
    hasLocalAttempt: false,
    localUnknown: false,
    recoveryIsError: false,
    recoveryIsFetching: false,
    stale: false,
  });
  assert.equal(recovery.locked, false);
  assert.equal(
    deriveComposerSendDisabled({
      voiceActive: false,
      hasPayload: true,
      stale: false,
      busy: false,
      locked: false,
      occupied: false,
      choosing: false,
      connectionDisconnected: true,
      imagesNotAccepted: false,
    }),
    true,
  );
});

test('U12: deterministic 4xx fork rejection rotates requestId; delivery_unknown keeps it', () => {
  const conflict = new PierClientError('request_conflict', 'conflict', 409);
  assert.equal(shouldRotateForkRequestId(conflict), true);
  const badRequest = new PierClientError('invalid_request', 'bad', 400);
  assert.equal(shouldRotateForkRequestId(badRequest), true);
  const denied = new PierClientError('session_access_denied', 'no', 403);
  assert.equal(shouldRotateForkRequestId(denied), true);
  const unknown = new PierClientError('delivery_unknown', 'maybe', 502);
  assert.equal(shouldRotateForkRequestId(unknown), false);
  assert.equal(shouldRotateForkRequestId(new TypeError('fetch failed')), false);
});

test('U9: preview WS URL keeps Hub origin and reverse-proxy subpath from import.meta.url', () => {
  const moduleUrl = 'https://hub.example.com/pier/api/plugins/preview/web/entry.js';
  const url = resolvePreviewWsUrl('/api/plugins/preview/ws', 'tok 123', moduleUrl);
  assert.equal(url, 'wss://hub.example.com/pier/api/plugins/preview/ws?ticket=tok%20123');
});

test('U9: preview WS URL uses ws: for http module origin and no prefix at root', () => {
  const url = resolvePreviewWsUrl(
    '/api/plugins/preview/ws',
    't',
    'http://127.0.0.1:4477/api/plugins/preview/web/entry.js',
  );
  assert.equal(url, 'ws://127.0.0.1:4477/api/plugins/preview/ws?ticket=t');
});

test('U9: cross-origin embed resolves WS against the bundle origin, not the page host', () => {
  const url = resolvePreviewWsUrl(
    '/api/plugins/preview/ws',
    't',
    'https://hub.internal.example/api/plugins/preview/web/entry.js',
  );
  assert.ok(url.startsWith('wss://hub.internal.example/api/plugins/preview/ws'));
});

test('U17: workspace maps shared stream wake and recovery without an initial outage', () => {
  const status = (state: Parameters<typeof streamConnectionState>[0]) =>
    deriveConnectionStatus(true, streamConnectionState(state));
  assert.equal(status('idle'), 'online');
  assert.equal(status('connecting'), 'online');
  assert.equal(status('reconnecting'), 'reconnecting');
  assert.equal(status('open'), 'online');
  assert.equal(status('closed'), 'reconnecting');
});

test('U18: undefined legacy CSS tokens are gone and standard tokens are defined', async () => {
  const files = [
    'plugins/matters/src/web/styles/escalation.css',
    'apps/web/src/workspace/navigation.css',
    'plugins/sync/src/web/style.css',
  ];
  for (const file of files) {
    const css = await readFile(resolve(file), 'utf8');
    assert.ok(!css.includes('var(--ink-2)'), `${file} still references undefined --ink-2`);
    assert.ok(
      !css.includes('var(--bg-surface)'),
      `${file} still references undefined --bg-surface`,
    );
  }
  const design = await readFile(resolve('apps/web/src/design-system.css'), 'utf8');
  assert.match(design, /--ink-secondary:\s*#4b5563/);
  assert.match(design, /--bg-subtle:\s*#f3f4f6/);
  assert.match(design, /--ink-secondary:\s*#d1d5db/);
  assert.match(design, /--bg-subtle:\s*#1d222c/);
});

test('U18: PromoteSessionModal always clears submitting via finally', async () => {
  const source = await readFile(resolve('plugins/matters/src/web/PromoteSessionModal.tsx'), 'utf8');
  assert.match(source, /finally\s*\{[\s\S]*?setSubmitting\(false\)/);
  // The old early-return-without-reset pattern must not remain in the catch.
  assert.ok(!/catch \(err\) \{[\s\S]*?setSubmitting\(false\);\s*return;/.test(source));
});

test('U4 wiring: token/error callbacks are held in refs so effect deps stay stable', async () => {
  const embed = await readFile(resolve('packages/react/src/useEmbedSession.ts'), 'utf8');
  assert.match(embed, /const onTokenExpiredRef = useRef\(onTokenExpired\)/);
  assert.ok(embed.includes('onTokenExpiredRef.current'));
  assert.ok(!/await onTokenExpired\(\)/.test(embed), 'must call the ref holder, not the prop');
  // handleAuthError must not depend on the callback identity.
  assert.match(embed, /const handleAuthError = useCallback\([\s\S]*?\[activeToken\],\s*\)/);

  for (const file of [
    'packages/react/src/SessionPicker.tsx',
    'packages/react/src/primitives/DevicesPanel.tsx',
  ]) {
    const source = await readFile(resolve(file), 'utf8');
    assert.match(source, /const onErrorRef = useRef\(onError\)/, `${file} needs onErrorRef`);
    assert.ok(source.includes('onErrorRef.current?.'), `${file} must invoke the ref holder`);
  }
});

test('U6 wiring: hard lookup error exposes retry-query and unlock actions in the composer', async () => {
  const composer = await readFile(resolve('apps/web/src/Composer.tsx'), 'utf8');
  const aux = await readFile(resolve('apps/web/src/ComposerAuxBanners.tsx'), 'utf8');
  assert.ok(composer.includes('<ComposerRecoveryAlert'));
  assert.ok(composer.includes('onRetryRecovery={() => retryRecovery()}'));
  assert.ok(composer.includes('onUnlockRecovery={() => unlockRecovery()}'));
  assert.ok(aux.includes('data-testid="recovery-retry-query"'));
  assert.ok(aux.includes('data-testid="recovery-unlock-edit"'));
  assert.ok(aux.includes('onClick={onRetryRecovery}'));
  assert.ok(aux.includes('onClick={onUnlockRecovery}'));
  // N1: the unlock exit must be mounted for every receipt lock with a persisted
  // requestId, not only inside the recoveryHardError branch (the stale,
  // query-disabled branch has isError=false). Exactly one instance avoids
  // duplicate testids when the hard-error branch also renders it.
  assert.match(
    aux,
    /\{awaitingReceipt && requestId && \([\s\S]*?data-testid="recovery-unlock-edit"/,
  );
  assert.equal(aux.match(/data-testid="recovery-unlock-edit"/g)?.length ?? 0, 1);
  const hook = await readFile(resolve('apps/web/src/useReplyComposer.ts'), 'utf8');
  const reconcileHook = await readFile(resolve('apps/web/src/usePendingReconcile.ts'), 'utf8');
  assert.match(reconcileHook, /retryRecovery:\s*\(\)\s*=>/);
  assert.match(hook, /(?:function unlockRecovery\(\)|const unlockRecovery = \(\) =>)/);
  // Unlock must guard against a stale draft identity.
  assert.ok(
    hook.includes('if (current.requestId !== draft.requestId) return;') ||
      hook.includes('if (current.requestId === draft.requestId) clearDraftLock(current);'),
  );
});

test('U12 wiring: fork requestId rotates on deterministic rejection and Esc waits for pending', async () => {
  const dialog = await readFile(resolve('apps/web/src/ForkProviderDialog.tsx'), 'utf8');
  assert.match(dialog, /if \(event\.key === 'Escape'[\s\S]*?!forkMutation\.isPending/);
  assert.ok(dialog.includes('if (shouldRotateForkRequestId(cause)) rotateRequestId();'));
  // Model and text edits rotate the id so a stale requestId cannot 409.
  const rotateCalls = dialog.match(/rotateRequestId\(\)/g) ?? [];
  assert.ok(rotateCalls.length >= 3, `expected edit/error rotations, got ${rotateCalls.length}`);
});

test('U13 wiring: disconnect disables Approvals actions and reconnect re-enables them', async () => {
  const approvals = await readFile(resolve('apps/web/src/Approvals.tsx'), 'utf8');
  // Default stays enabled for embedders that do not supply the link state.
  assert.match(approvals, /disabled\s*=\s*false/);
  // Both the manual inspect trigger and every per-choice decision button share
  // the same disabled expression, so a disconnected link blocks all decisions.
  assert.ok((approvals.match(/disabled=\{busy \|\| disabled\}/g) ?? []).length >= 2);
  // The guard must also cover the click handlers, not only the visual prop.
  assert.match(
    approvals,
    /data-testid="inspect-approvals"[\s\S]*?disabled=\{busy \|\| disabled\}[\s\S]*?onClick=\{\(\) => \{[\s\S]*?if \(!cache\.isMutating[\s\S]*?\) inspect\.mutate/,
  );
  assert.match(
    approvals,
    /data-testid=\{`approval-decision-\$\{choice\}`\}[\s\S]*?disabled=\{busy \|\| disabled\}[\s\S]*?onClick=\{\(\) => \{[\s\S]*?if \(!cache\.isMutating[\s\S]*?\) decide\.mutate/,
  );

  const thread = await readFile(resolve('apps/web/src/SessionThreadPane.tsx'), 'utf8');
  // Formatting-independent extraction of the self-closing <Approvals /> element.
  const element = thread.match(/<Approvals\b[\s\S]*?\/>/)?.[0];
  assert.ok(element, 'SessionThreadPane must render <Approvals />');
  const props = element.replace(/\s+/g, ' ');
  // The single link-state fact drives the disabled prop regardless of line breaks.
  assert.match(props, /disabled=\{disconnected\}/);
  // The live projected cards are the single source of truth passed through.
  assert.match(props, /cards=\{current\.approvals\}/);

  // Behavioral recovery truth table for the exact predicate the hook derives:
  // disconnected iff the fused connection status is not online.
  const isDisconnected = (online: boolean, sse: Parameters<typeof deriveConnectionStatus>[1]) =>
    deriveConnectionStatus(online, sse) !== 'online';
  assert.equal(isDisconnected(false, 'connected'), true, 'browser offline blocks decisions');
  assert.equal(isDisconnected(true, 'closed'), true, 'closed SSE blocks decisions');
  assert.equal(isDisconnected(true, 'reconnecting'), true, 'reconnecting blocks decisions');
  assert.equal(
    isDisconnected(true, 'connected'),
    false,
    'recovery to connected re-enables decisions',
  );
});

test('U17 wiring: SharedSessionPage retries on online and visible-when-disconnected', async () => {
  const page = await readFile(resolve('apps/web/src/SharedSessionPage.tsx'), 'utf8');
  assert.ok(page.includes("addEventListener('visibilitychange'"));
  assert.ok(page.includes('sseDisconnectedRef.current'));
  assert.ok(page.includes("addEventListener('online'"));
});

test('U14 wiring: conflict recovery reuses the single submission producer with fresh draft facts', async () => {
  const hook = await readFile(resolve('apps/web/src/useReplyComposer.ts'), 'utf8');
  // Normal send, async beforeSend fallback, and conflict recovery must share one envelope producer
  // fed by freshly loaded draft facts rather than stale render snapshots.
  assert.match(hook, /function commitSubmission\(/);
  assert.match(
    hook,
    /function submit\(\)[\s\S]*?const current = loadDraft\(id\)[\s\S]*?dispatchSubmit\(current\)/,
  );
  assert.match(
    hook,
    /function dispatchSubmit\(currentDraft[\s\S]*?commitSubmission\(currentDraft, errorCode\)/,
  );
  assert.match(
    hook,
    /beforeSend\.onFallbackRef\.current\s*=\s*\(latest\)\s*=>[\s\S]*?isSendBlocked\(latest,\s*false\)[\s\S]*?dispatchSubmit\(latest\)/,
  );
  assert.match(
    hook,
    /function resendAsInterjection\(\)[\s\S]*?beforeSend\.isIntercepting\(\)[\s\S]*?const current = loadDraft\(id\)[\s\S]*?commitSubmission\(current, SETTINGS_CONFLICT_CODE\)/,
  );
  const resendBlock =
    hook.match(/function resendAsInterjection\(\)\s*\{[\s\S]*?\n\s*\}/)?.[0] ?? '';
  assert.ok(resendBlock.length > 0, 'resendAsInterjection block must exist');
  assert.ok(
    !resendBlock.includes('tryIntercept'),
    'conflict recovery must bypass onBeforeSend interception and commit directly',
  );
  // The hook must not build its own delivery envelope anymore.
  assert.ok(
    !hook.includes('resolveCurrentDelivery'),
    'delivery resolution belongs to the resolver',
  );
  assert.ok(hook.includes("from './reply-submission.ts'"));

  const composer = await readFile(resolve('apps/web/src/Composer.tsx'), 'utf8');
  // The composer mounts one truthful recovery component fed by the pure
  // classifier decision and the structured error fact.
  assert.ok(composer.includes("from './SettingsConflictRecovery.tsx'"));
  assert.match(
    composer,
    /<SettingsConflictRecovery[\s\S]*?decision=\{conflictDecision\}[\s\S]*?error=\{errorDetail\}[\s\S]*?onRecover=\{\(\) => resendAsInterjection\(\)\}/,
  );
  assert.ok(
    composer
      .replace(/\s+/g, ' ')
      .includes(
        'const showConflict = conflictDecision && errorDetail && !!draft.requestId && !recoveryHardError && !awaitingReceipt && !canConfirmUndelivered;',
      ),
  );
  assert.ok(
    hook.includes(
      'const recoveryActionDisabled = !conflictDecision || conflictDecision.blocked || sendDisabled;',
    ),
  );

  const recovery = await readFile(resolve('apps/web/src/SettingsConflictRecovery.tsx'), 'utf8');
  // One action slot whose testid follows the classifier action; the three
  // branches (queue/interject/next-turn) are emitted by the same component.
  assert.ok(recovery.includes('data-testid="settings-conflict-actions"'));
  assert.ok(recovery.includes('data-testid={actionTestId}'));
  assert.ok(recovery.includes("'send-as-queue'"));
  assert.ok(recovery.includes("'send-as-interjection'"));
  assert.ok(recovery.includes("'send-as-next-turn'"));
  // Every recovery state carries the one short headline and inspectable raw facts.
  assert.ok(recovery.includes('这条消息没有发送。'));
  assert.ok(
    recovery.includes('data-testid="settings-conflict-details"') ||
      recovery.includes('settings-conflict-details'),
  );
  assert.match(recovery, /\{error\.code\}/);
  assert.match(recovery, /JSON\.stringify\(error\.details/);
  // A blocked decision renders no actionable button (action === 'none').
  assert.match(recovery, /decision\.action !== 'none'/);
});

test('beforeSend controller: fallback reads fresh draft after lock release and isolates session switches/unmount', async () => {
  const drafts = new Map<string, Draft>([
    ['sess-a', { text: 'initial a', requestId: 'req-conflict' }],
    ['sess-b', { text: 'initial b' }],
  ]);
  const resolvers = new Map<string, (res: { handled: boolean }) => void>();
  const fallbacks: Array<{ text: string; stillIntercepting: boolean }> = [];
  const errors: string[] = [];
  const snapshots: string[][] = [];

  const controller = createBeforeSendController({
    run: (sessionId) =>
      new Promise<{ handled: boolean }>((resolveRun) => {
        resolvers.set(sessionId, resolveRun);
      }),
    loadLatestDraft: (sessionId) => drafts.get(sessionId) ?? { text: '' },
    onInterceptingSessionsChange: (sessions) => snapshots.push([...sessions].sort()),
    onError: (msg) => errors.push(msg),
    onFallbackSubmit: (latest) => {
      fallbacks.push({
        text: latest.text,
        stillIntercepting: controller.isIntercepting(),
      });
    },
    formatError: (err) => String(err),
  });

  const noopHook = async () => ({ handled: false });
  controller.setActiveSession('sess-a');

  // 1. In-flight intercept on sess-a releases lock before invoking fallback with latest draft.
  assert.equal(
    controller.tryIntercept({
      sessionId: 'sess-a',
      hook: noopHook,
      current: drafts.get('sess-a')!,
      readyPersisted: [],
      isEn: true,
    }),
    true,
  );
  assert.equal(controller.isIntercepting('sess-a'), true);
  // Duplicate attempt on the same session stays blocked while in flight.
  assert.equal(
    controller.tryIntercept({
      sessionId: 'sess-a',
      hook: noopHook,
      current: drafts.get('sess-a')!,
      readyPersisted: [],
      isEn: true,
    }),
    true,
  );
  drafts.set('sess-a', { text: 'edited during intercept', requestId: 'req-conflict' });
  await Promise.resolve();
  resolvers.get('sess-a')!({ handled: false });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(controller.isIntercepting('sess-a'), false);
  assert.deepEqual(fallbacks, [{ text: 'edited during intercept', stillIntercepting: false }]);

  // 2. Switching to sess-b while sess-a is in flight does not block sess-b or leak fallback to sess-b.
  resolvers.clear();
  controller.tryIntercept({
    sessionId: 'sess-a',
    hook: noopHook,
    current: drafts.get('sess-a')!,
    readyPersisted: [],
    isEn: true,
  });
  controller.setActiveSession('sess-b');
  assert.equal(controller.isIntercepting('sess-b'), false);
  assert.equal(controller.isIntercepting('sess-a'), true);
  controller.tryIntercept({
    sessionId: 'sess-b',
    hook: noopHook,
    current: drafts.get('sess-b')!,
    readyPersisted: [],
    isEn: true,
  });
  assert.equal(controller.isIntercepting('sess-b'), true);
  await Promise.resolve();
  // sess-a resolves unhandled while sess-b is active: must clear sess-a only and not invoke fallback.
  resolvers.get('sess-a')!({ handled: false });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(controller.isIntercepting('sess-a'), false);
  assert.equal(controller.isIntercepting('sess-b'), true);
  assert.equal(fallbacks.length, 1);

  // Unmount before sess-b finishes: suppresses stale fallback delivery.
  controller.setMounted(false);
  resolvers.get('sess-b')!({ handled: false });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(controller.isIntercepting('sess-b'), false);
  assert.equal(fallbacks.length, 1);
  assert.equal(errors.length, 0);
  assert.ok(snapshots.length >= 2);
});

test('runComposerBeforeSend: handled intercept clears stale conflict envelope while preserving settings and concurrent edits', async () => {
  const store = new Map<string, string>();
  const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, String(value));
    },
  };
  try {
    const sid = 'codex.before-send-conflict-clear';
    const initial: Draft = {
      text: 'routed reply',
      settings: { model: 'gpt-5.4' },
      requestId: 'req-old-conflict',
      failedSend: {
        message: 'conflict',
        code: 'reply_settings_unavailable',
        at: Date.now(),
        requestId: 'req-old-conflict',
      },
    };
    writeComposerDraft(sid, initial);
    const res = await runComposerBeforeSend({
      id: sid,
      current: initial,
      readyPersisted: [],
      isEn: true,
      onBeforeSend: async (payload) => {
        assert.equal(payload.text, 'routed reply');
        return { handled: true };
      },
    });
    assert.equal(res.handled, true);
    const after = loadDraft(sid);
    assert.equal(after.text, '');
    assert.deepEqual(after.settings, { model: 'gpt-5.4' });
    assert.equal(after.requestId, undefined);
    assert.equal(after.failedSend, undefined);
  } finally {
    if (prevStorage === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
    }
  }
});

test('U14 classifier: only the settings-conflict code produces a decision', () => {
  assert.equal(
    deriveSettingsConflict({
      error: { code: 'permission_locked' },
      accessMode: 'reply',
      canSteer: false,
      canQueue: false,
    }),
    null,
  );
  assert.equal(
    deriveSettingsConflict({ accessMode: 'reply', canSteer: false, canQueue: false }),
    null,
  );
  const bare = deriveSettingsConflict({
    error: { code: 'reply_settings_unavailable' },
    accessMode: 'reply',
    canSteer: false,
    canQueue: false,
  });
  assert.ok(bare, 'the conflict code always yields a decision even without details');
  assert.equal(bare!.reason, 'unknown');
  assert.equal(bare!.action, 'next-turn');
});

test('U14 classifier: structured permission mismatch is attributed to permission, never model', () => {
  const decision = deriveSettingsConflict({
    error: {
      code: 'reply_settings_unavailable',
      status: 409,
      details: { reason: 'permission', fields: ['permission'] },
    },
    accessMode: 'reply',
    canSteer: true,
    canQueue: false,
    activityState: 'running',
    requestSettings: { permissionMode: 'full-access' },
  });
  assert.ok(decision);
  assert.equal(decision!.reason, 'permission');
  assert.deepEqual(decision!.fields, ['permissionMode']);
  assert.equal(decision!.action, 'interject');
  assert.equal(decision!.active, true);
  assert.equal(decision!.blocked, false);

  // An explicit authoritative reason wins over other settings present in the
  // request, so a permission rejection is never labelled a model conflict.
  const mixed = deriveSettingsConflict({
    error: { code: 'reply_settings_unavailable', details: { reason: 'permission' } },
    accessMode: 'reply',
    canSteer: true,
    canQueue: false,
    activityState: 'running',
    requestSettings: { permissionMode: 'full-access', model: 'gpt-x' },
  });
  assert.equal(mixed?.reason, 'permission');
});

test('U14 classifier: bare code-only permission rejection derives the field from the request', () => {
  const decision = deriveSettingsConflict({
    error: { code: 'reply_settings_unavailable', status: 409 },
    accessMode: 'reply',
    canSteer: true,
    canQueue: false,
    activityState: 'running',
    requestSettings: { permissionMode: 'plan' },
  });
  assert.ok(decision);
  assert.equal(decision!.reason, 'permission');
  assert.deepEqual(decision!.fields, ['permissionMode']);
  assert.equal(decision!.action, 'interject');
});

test('U14 classifier: field aliases and detail shapes normalize to the canonical settings keys', () => {
  for (const details of [
    { fields: ['permissionMode'] },
    { fields: ['permission'] },
    { changedFields: ['permissions'] },
    { field: 'permission-mode' },
    { setting: 'permission mode' },
  ]) {
    const decision = deriveSettingsConflict({
      error: { code: 'reply_settings_unavailable', details },
      accessMode: 'reply',
      canSteer: true,
      canQueue: false,
    });
    assert.deepEqual(decision?.fields, ['permissionMode'], JSON.stringify(details));
    assert.equal(decision?.reason, 'permission');
  }
});

test('U14 classifier: multiple distinct fields collapse to the multiple reason', () => {
  const decision = deriveSettingsConflict({
    error: { code: 'reply_settings_unavailable', details: { fields: ['model', 'effort'] } },
    accessMode: 'reply',
    canSteer: true,
    canQueue: false,
    activityState: 'running',
  });
  assert.equal(decision?.reason, 'multiple');
  assert.deepEqual(decision?.fields, ['model', 'effort']);
});

test('read-only reasons localize structured state and keep human context without exposing identifiers', () => {
  const access = { mode: 'read-only', reason: 'capability_insufficient' } as const;
  for (const reason of ['capability_insufficient', 'NEW_REASON', 'provider.offline', '']) {
    for (const isEn of [false, true])
      assert.equal(readOnlyReason({ ...access, reason }, isEn), undefined);
  }
  for (const reason of ['原执行端未连接', 'Offline', 'Native context expired.']) {
    assert.equal(readOnlyReason({ ...access, reason }, false), reason);
  }
  for (const [reasonCode, zh, en] of [
    ['session_in_use', '使用中', 'in use'],
    ['native_context_unavailable', '上下文不可用', 'context is unavailable'],
    ['ownership_unavailable', '无法确认会话归属', 'could not be verified'],
    ['ownership_conflict', '会话归属冲突', 'Conflicting session ownership'],
    ['identity_pending', '正在确认会话身份', 'verification is pending'],
  ] as const) {
    assert.ok(readOnlyReason({ ...access, reasonCode }, false)?.includes(zh));
    assert.ok(readOnlyReason({ ...access, reasonCode }, true)?.includes(en));
  }
});

test('a queue-only target takes precedence over steer preference, and only staged settings are retained', () => {
  const input = {
    error: { code: 'reply_settings_unavailable' },
    accessMode: 'read-only',
    canSteer: false,
    canQueue: true,
    preferQueue: false,
    requestSettings: { model: 'gpt-x' },
  } as const;
  const queue = deriveSettingsConflict(input);
  assert.equal(queue?.action, 'queue');
  assert.equal(queue?.holdsSettings, false);
  assert.equal(
    deriveSettingsConflict({ ...input, stagedSettings: input.requestSettings })?.holdsSettings,
    true,
  );
});

test('U14 classifier: read-only session with no steer/queue is blocked with no action', () => {
  const decision = deriveSettingsConflict({
    error: { code: 'reply_settings_unavailable', details: { reason: 'permission' } },
    accessMode: 'read-only',
    canSteer: false,
    canQueue: false,
    activityState: 'idle',
  });
  assert.ok(decision);
  assert.equal(decision!.blocked, true);
  assert.equal(decision!.action, 'none');
  assert.equal(decision!.active, false);
});

test('U14 classifier: active turn prefers queue only when a queue target exists', () => {
  const queued = deriveSettingsConflict({
    error: { code: 'reply_settings_unavailable' },
    accessMode: 'reply',
    canSteer: true,
    canQueue: true,
    preferQueue: true,
    activityState: 'running',
  });
  assert.equal(queued?.action, 'queue');
  assert.equal(queued?.active, true);

  const steer = deriveSettingsConflict({
    error: { code: 'reply_settings_unavailable' },
    accessMode: 'reply',
    canSteer: true,
    canQueue: true,
    preferQueue: false,
    activityState: 'running',
  });
  assert.equal(steer?.action, 'interject');

  // Preferring queue without a queue id falls back to interject.
  const noQueueTarget = deriveSettingsConflict({
    error: { code: 'reply_settings_unavailable' },
    accessMode: 'reply',
    canSteer: true,
    canQueue: false,
    preferQueue: true,
    activityState: 'running',
  });
  assert.equal(noQueueTarget?.action, 'interject');
});

test('U14 classifier: ended turn routes to next-turn and flags settings application', () => {
  const withSettings = deriveSettingsConflict({
    error: { code: 'reply_settings_unavailable' },
    accessMode: 'reply',
    canSteer: false,
    canQueue: false,
    activityState: 'idle',
    canConfigureReply: true,
    stagedSettings: { model: 'gpt-x' },
  });
  assert.equal(withSettings?.action, 'next-turn');
  assert.equal(withSettings?.active, false);
  assert.equal(withSettings?.appliesSettingsNextTurn, true);
  assert.deepEqual(withSettings?.requestedSettings, { model: 'gpt-x' });

  const noSettings = deriveSettingsConflict({
    error: { code: 'reply_settings_unavailable' },
    accessMode: 'reply',
    canSteer: false,
    canQueue: false,
    activityState: 'idle',
    canConfigureReply: true,
  });
  assert.equal(noSettings?.action, 'next-turn');
  assert.equal(noSettings?.appliesSettingsNextTurn, false);
});

test('U14 classifier: stale running activity without delivery ids is still active', () => {
  const decision = deriveSettingsConflict({
    error: { code: 'reply_settings_unavailable' },
    accessMode: 'reply',
    canSteer: false,
    canQueue: false,
    activityState: 'running',
    canConfigureReply: true,
  });
  assert.equal(decision?.active, true);
  assert.equal(decision?.action, 'interject');
  assert.equal(decision?.appliesSettingsNextTurn, false);
});
