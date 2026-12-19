import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { PierClientError } from '../packages/sdk/src/index.ts';
import { deriveComposerRecovery } from '../apps/web/src/composer-recovery.ts';
import { deriveComposerSendDisabled } from '../apps/web/src/composer-send-state.ts';
import { shouldRotateForkRequestId } from '../apps/web/src/fork-request-id.ts';
import { shouldRetryOnVisibility, deriveConnectionStatus } from '../apps/web/src/usePierEvents.ts';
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

test('U17: visibility retry only when visible and stream not connected', () => {
  assert.equal(shouldRetryOnVisibility('visible', 'closed'), true);
  assert.equal(shouldRetryOnVisibility('visible', 'reconnecting'), true);
  assert.equal(shouldRetryOnVisibility('visible', 'connecting'), true);
  assert.equal(shouldRetryOnVisibility('visible', 'connected'), false);
  assert.equal(shouldRetryOnVisibility('hidden', 'closed'), false);
  assert.equal(deriveConnectionStatus(true, 'closed'), 'reconnecting');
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
  assert.ok(composer.includes('data-testid="recovery-retry-query"'));
  assert.ok(composer.includes('data-testid="recovery-unlock-edit"'));
  assert.ok(composer.includes('onClick={() => retryRecovery()}'));
  assert.ok(composer.includes('onClick={() => unlockRecovery()}'));
  // N1: the unlock exit must be mounted for every receipt lock with a persisted
  // requestId, not only inside the recoveryHardError branch (the stale,
  // query-disabled branch has isError=false). Exactly one instance avoids
  // duplicate testids when the hard-error branch also renders it.
  assert.match(
    composer,
    /\{awaitingReceipt && draft\.requestId && \([\s\S]*?data-testid="recovery-unlock-edit"/,
  );
  assert.equal(composer.match(/data-testid="recovery-unlock-edit"/g)?.length ?? 0, 1);
  const hook = await readFile(resolve('apps/web/src/useReplyComposer.ts'), 'utf8');
  assert.match(hook, /function retryRecovery\(\)/);
  assert.match(hook, /function unlockRecovery\(\)/);
  // Unlock must guard against a stale draft identity.
  assert.ok(hook.includes('if (current.requestId !== draft.requestId) return;'));
});

test('U12 wiring: fork requestId rotates on deterministic rejection and Esc waits for pending', async () => {
  const dialog = await readFile(resolve('apps/web/src/ForkProviderDialog.tsx'), 'utf8');
  assert.match(dialog, /if \(event\.key === 'Escape'[\s\S]*?!forkMutation\.isPending/);
  assert.ok(dialog.includes('if (shouldRotateForkRequestId(cause)) rotateRequestId();'));
  // Model and text edits rotate the id so a stale requestId cannot 409.
  const rotateCalls = dialog.match(/rotateRequestId\(\)/g) ?? [];
  assert.ok(rotateCalls.length >= 3, `expected edit/error rotations, got ${rotateCalls.length}`);
});

test('U13 wiring: disconnect disables Approvals actions through a single disabled prop', async () => {
  const approvals = await readFile(resolve('apps/web/src/Approvals.tsx'), 'utf8');
  assert.match(approvals, /disabled\s*=\s*false/);
  assert.ok((approvals.match(/disabled=\{busy \|\| disabled\}/g) ?? []).length >= 2);
  const thread = await readFile(resolve('apps/web/src/SessionThreadPane.tsx'), 'utf8');
  assert.ok(
    thread.includes('<Approvals session={current.session} client={api} disabled={disconnected} />'),
  );
});

test('U17 wiring: SharedSessionPage retries on online and visible-when-disconnected', async () => {
  const page = await readFile(resolve('apps/web/src/SharedSessionPage.tsx'), 'utf8');
  assert.ok(page.includes("addEventListener('visibilitychange'"));
  assert.ok(page.includes('sseDisconnectedRef.current'));
  assert.ok(page.includes("addEventListener('online'"));
});
