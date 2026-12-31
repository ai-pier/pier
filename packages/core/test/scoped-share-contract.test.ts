import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertAdapterCanSendScoped,
  assertScopedRuntimeCapability,
  canAdapterSendScoped,
  compareScopeRevisions,
  DEFAULT_SCOPED_COLLABORATOR_POLICY,
  formatScopedEventCursor,
  formatScopedShareFragment,
  hasScopedRuntimeCapability,
  isScopedChangeEventKind,
  isScopedGuestGrantActive,
  isScopedModeActionAllowed,
  isScopedShareToken,
  missingScopedRuntimeCapabilities,
  parseScopedEventCursor,
  parseScopedShareFragment,
  parseScopedShareToken,
  PierError,
  sameScopeAuthorizationVersion,
  SCOPED_SHARE_LIMITS,
  SCOPED_SHARE_TOKEN_PREFIX,
  scopedResourceActions,
  scopedRuntimeCapabilityKeys,
  scopedShareModes,
  validateScopedChangeEvent,
  validateScopedGuestGrant,
  validateScopedResourceRef,
  validateScopedSendContext,
  validateScopedShareLoginRequest,
  validateScopedShareTextSendRequest,
  validateTrustedMessageOrigin,
  type Adapter,
  type ScopedGuestGrant,
  type ScopedRuntimeCapability,
  type ScopedSendContext,
  type TrustedMessageOrigin,
} from '../src/index.ts';

const VALID_SHARE_ID = 'AbCdEfGhIjKlMnOpQrStUv';
const VALID_SECRET = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v';
const VALID_UUID = '11111111-2222-4333-8444-555555555555';

function makeFullCapability(): ScopedRuntimeCapability {
  return {
    isolatedContext: true,
    trustedMessageOrigin: true,
    restrictedTools: true,
    scopedHistory: true,
    scopedOutput: true,
  };
}

function makeValidOrigin(): TrustedMessageOrigin {
  return {
    kind: 'guest',
    subjectId: 'guest-subj-01',
    displayName: 'Alex',
    loginId: 'login-01',
    scopeRef: 'scope-ref-01',
    operationId: VALID_UUID,
    issuedAt: 1_700_000_000_000,
  };
}

function makeValidGrant(expiresAt = 2_000_000_000_000): ScopedGuestGrant {
  return {
    provider: 'workspace',
    scopeId: 'scope-123',
    shareId: VALID_SHARE_ID,
    loginId: 'login-01',
    subjectId: 'guest-subj-01',
    issuerScope: 'principal-owner-1',
    accessEpoch: '1',
    mode: 'collaborate',
    expiresAt,
    displayName: 'Alex',
  };
}

test('scoped share token and fragment helpers keep isolated namespaces from legacy single-session shares', () => {
  const token = `${SCOPED_SHARE_TOKEN_PREFIX}workspace.${VALID_SECRET}`;
  assert.equal(isScopedShareToken(token), true);
  assert.deepEqual(parseScopedShareToken(token), {
    provider: 'workspace',
    secret: VALID_SECRET,
    rawToken: token,
  });

  // Legacy 43-char session tokens and malformed tokens must never parse as scoped tokens.
  for (const bad of [
    VALID_SECRET,
    'psg_Workspace.' + VALID_SECRET,
    'psg___proto__.' + VALID_SECRET,
    'psg_workspace.short',
    'psg_workspace.' + VALID_SECRET + 'x',
    'psg_workspace',
    '',
    null,
    123,
  ]) {
    assert.equal(parseScopedShareToken(bad), undefined, String(bad));
  }

  const fragment = formatScopedShareFragment('workspace', VALID_SHARE_ID);
  assert.equal(fragment, `#workspace-share=${VALID_SHARE_ID}`);
  assert.deepEqual(parseScopedShareFragment(fragment), {
    provider: 'workspace',
    shareId: VALID_SHARE_ID,
  });
  assert.deepEqual(parseScopedShareFragment(`workspace-share=${VALID_SHARE_ID}`), {
    provider: 'workspace',
    shareId: VALID_SHARE_ID,
  });

  // Legacy #share=<id> must NOT match scoped share fragments.
  assert.equal(parseScopedShareFragment(`#share=${VALID_SHARE_ID}`), undefined);
  assert.equal(parseScopedShareFragment(`#Workspace-share=${VALID_SHARE_ID}`), undefined);
  assert.equal(parseScopedShareFragment('#workspace-share=too-short'), undefined);
  assert.throws(() => formatScopedShareFragment('BadKey', VALID_SHARE_ID), PierError);
  assert.throws(() => formatScopedShareFragment('workspace', 'short'), PierError);
});

test('scoped mode action matrix strictly blocks send-text in read-only mode', () => {
  assert.deepEqual(scopedShareModes, ['read-only', 'collaborate']);
  assert.deepEqual(scopedResourceActions, [
    'list',
    'read',
    'read-history',
    'subscribe',
    'send-text',
  ]);

  assert.equal(isScopedModeActionAllowed('read-only', 'list'), true);
  assert.equal(isScopedModeActionAllowed('read-only', 'read'), true);
  assert.equal(isScopedModeActionAllowed('read-only', 'read-history'), true);
  assert.equal(isScopedModeActionAllowed('read-only', 'subscribe'), true);
  assert.equal(isScopedModeActionAllowed('read-only', 'send-text'), false);

  for (const action of scopedResourceActions) {
    assert.equal(isScopedModeActionAllowed('collaborate', action), true);
  }
});

test('grant, resource ref, and trusted message origin validators fail closed', () => {
  const grant = makeValidGrant(1_800_000_000_000);
  assert.equal(isScopedGuestGrantActive(grant, 1_799_999_999_999), true);
  assert.equal(isScopedGuestGrantActive(grant, 1_800_000_000_000), false);
  assert.equal(isScopedGuestGrantActive({ ...grant, accessEpoch: '0' }, 1_700_000_000_000), false);
  assert.deepEqual(validateScopedGuestGrant(grant), grant);
  assert.throws(() => validateScopedGuestGrant({ ...grant, shareId: 'bad' }), PierError);
  assert.throws(() => validateScopedGuestGrant({ ...grant, accessEpoch: '0' }), PierError);

  assert.deepEqual(validateScopedResourceRef({ kind: 'session', id: 's-1', generation: 'g-1' }), {
    kind: 'session',
    id: 's-1',
    generation: 'g-1',
  });
  assert.throws(
    () => validateScopedResourceRef({ kind: 'session', id: 's-1', extra: true }),
    PierError,
  );
  assert.throws(() => validateScopedResourceRef({ kind: '__proto__', id: 's-1' }), PierError);
  assert.throws(() => validateScopedResourceRef({ kind: 'session', id: ' s-1 ' }), PierError);

  const origin = makeValidOrigin();
  assert.deepEqual(validateTrustedMessageOrigin(origin), origin);
  assert.deepEqual(validateTrustedMessageOrigin({ ...origin, displayName: '  Alex   Lin  ' }), {
    ...origin,
    displayName: 'Alex Lin',
  });
  assert.throws(() => validateTrustedMessageOrigin({ ...origin, kind: 'owner' }), PierError);
  assert.throws(() => validateTrustedMessageOrigin({ ...origin, extra: 'x' }), PierError);
  assert.throws(
    () => validateTrustedMessageOrigin({ ...origin, displayName: 'bad\nname' }),
    PierError,
  );
});

test('login and minimal text send DTO validators reject extra properties and oversized UTF-8 text', () => {
  assert.deepEqual(
    validateScopedShareLoginRequest({ password: 'secret-value', displayName: '  Guest  One ' }),
    { password: 'secret-value', displayName: 'Guest One' },
  );
  assert.throws(
    () =>
      validateScopedShareLoginRequest({
        password: 'secret-value',
        displayName: 'Guest',
        scopeId: 'override',
      }),
    PierError,
  );
  assert.throws(
    () => validateScopedShareLoginRequest({ password: '', displayName: 'Guest' }),
    PierError,
  );

  assert.deepEqual(
    validateScopedShareTextSendRequest({ requestId: VALID_UUID, text: 'Hello collaborator' }),
    { requestId: VALID_UUID, text: 'Hello collaborator' },
  );

  // Every forbidden field must be rejected even with falsy/empty/null values.
  const forbiddenPayloads: Array<Record<string, unknown>> = [
    { settings: {} },
    { mentions: [] },
    { images: [] },
    { attachments: [] },
    { delivery: null },
    { queueIfBusy: false },
    { sendNowIfBusy: false },
    { actor: 'agent' },
    { fromSessionId: '' },
    { replyMode: 'none' },
    { model: null },
    { permissionMode: null },
    { pluginData: {} },
  ];
  for (const extra of forbiddenPayloads) {
    assert.throws(
      () => validateScopedShareTextSendRequest({ requestId: VALID_UUID, text: 'hi', ...extra }),
      (err: unknown) => err instanceof PierError && err.status === 400,
    );
  }

  // Exact UTF-8 byte boundary check (16 KiB).
  const exactLimitText = 'a'.repeat(SCOPED_SHARE_LIMITS.sendTextMaxBytes);
  assert.equal(
    validateScopedShareTextSendRequest({ requestId: VALID_UUID, text: exactLimitText }).text.length,
    SCOPED_SHARE_LIMITS.sendTextMaxBytes,
  );
  const overLimitMultiByte = '字'.repeat(Math.floor(SCOPED_SHARE_LIMITS.sendTextMaxBytes / 3) + 1);
  assert.throws(
    () => validateScopedShareTextSendRequest({ requestId: VALID_UUID, text: overLimitMultiByte }),
    (err: unknown) =>
      err instanceof PierError && err.code === 'payload_too_large' && err.status === 413,
  );
  assert.throws(
    () => validateScopedShareTextSendRequest({ requestId: 'not-a-uuid', text: 'hi' }),
    PierError,
  );
  assert.throws(
    () => validateScopedShareTextSendRequest({ requestId: VALID_UUID, text: '   ' }),
    PierError,
  );
});

test('scope revisions, composite authorization versions, event cursors, and change frames validate strictly', () => {
  assert.equal(compareScopeRevisions('9007199254740993', '9007199254740992'), 1);
  assert.equal(compareScopeRevisions('0', '0'), 0);
  assert.equal(compareScopeRevisions('9', '10'), -1);
  assert.throws(() => compareScopeRevisions('-1', '0'), PierError);

  const v1 = { authorizationVersion: '10', hostAccessVersion: '4', accessEpoch: '2' };
  const v2 = { authorizationVersion: '10', hostAccessVersion: '5', accessEpoch: '2' };
  assert.equal(sameScopeAuthorizationVersion(v1, { ...v1 }), true);
  assert.equal(sameScopeAuthorizationVersion(v1, v2), false);

  const cursor = {
    revision: '102',
    ordinal: 3,
    authorizationVersion: '10',
    accessEpoch: '2',
  };
  const encoded = formatScopedEventCursor(cursor);
  assert.equal(encoded, 'v1:102:3:10:2');
  assert.deepEqual(parseScopedEventCursor(encoded), cursor);
  assert.equal(parseScopedEventCursor('v1:102:3:10:0'), undefined);
  assert.equal(parseScopedEventCursor('v2:102:3:10:2'), undefined);
  assert.equal(parseScopedEventCursor('102'), undefined);

  assert.equal(isScopedChangeEventKind('ready'), true);
  assert.equal(isScopedChangeEventKind('revoked'), true);
  assert.equal(isScopedChangeEventKind('global.catalog'), false);

  const ready = validateScopedChangeEvent({
    kind: 'ready',
    revision: '1',
    authorizationVersion: '1',
    cursor: encoded,
  });
  assert.equal(ready.kind, 'ready');

  const delta = validateScopedChangeEvent({
    kind: 'message-delta',
    revision: '2',
    authorizationVersion: '1',
    resource: { kind: 'session', id: 's-1', generation: '1' },
    message: {
      id: 'm-1',
      role: 'user',
      text: 'Collaborator update',
      origin: makeValidOrigin(),
    },
    mode: 'append',
  });
  assert.equal(delta.kind, 'message-delta');

  assert.deepEqual(validateScopedChangeEvent({ kind: 'revoked', reason: 'epoch_changed' }), {
    kind: 'revoked',
    reason: 'epoch_changed',
  });
  // Revoked notifications must carry zero business data.
  assert.throws(
    () =>
      validateScopedChangeEvent({
        kind: 'revoked',
        reason: 'revoked',
        resource: { kind: 'session', id: 'leaked' },
      }),
    PierError,
  );
});

test('scoped runtime capability guard fails closed unless all 5 flags are explicitly true own properties', () => {
  const full = makeFullCapability();
  assert.equal(hasScopedRuntimeCapability(full), true);
  assert.deepEqual(missingScopedRuntimeCapabilities(full), []);
  assert.deepEqual(assertScopedRuntimeCapability(full, 'test-runtime'), full);

  // Every single missing or false flag must be rejected.
  for (const key of scopedRuntimeCapabilityKeys) {
    const omitted = { ...full } as Record<string, unknown>;
    delete omitted[key];
    assert.equal(hasScopedRuntimeCapability(omitted), false);
    assert.deepEqual(missingScopedRuntimeCapabilities(omitted), [key]);
    assert.throws(
      () => assertScopedRuntimeCapability(omitted, 'test-runtime'),
      (err: unknown) =>
        err instanceof PierError &&
        err.code === 'scoped_runtime_unsupported' &&
        err.status === 409 &&
        Array.isArray((err.details as { missingCapabilities?: unknown })?.missingCapabilities) &&
        (err.details as { missingCapabilities: string[] }).missingCapabilities[0] === key,
    );

    const falsified = { ...full, [key]: false };
    assert.equal(hasScopedRuntimeCapability(falsified), false);
    assert.deepEqual(missingScopedRuntimeCapabilities(falsified), [key]);

    const truthyNonBoolean = { ...full, [key]: 'true' };
    assert.equal(hasScopedRuntimeCapability(truthyNonBoolean), false);
  }

  // Prototype-inherited flags and non-objects fail closed.
  const inherited = Object.create(full) as unknown;
  assert.equal(hasScopedRuntimeCapability(inherited), false);
  assert.deepEqual(missingScopedRuntimeCapabilities(inherited), [...scopedRuntimeCapabilityKeys]);
  for (const invalid of [undefined, null, {}, [], true, 'all']) {
    assert.equal(hasScopedRuntimeCapability(invalid), false);
    assert.deepEqual(missingScopedRuntimeCapabilities(invalid), [...scopedRuntimeCapabilityKeys]);
  }

  // Adapter guard requires BOTH all 5 capability flags AND sendScoped().
  const sendScoped: NonNullable<Adapter['sendScoped']> = async () => ({ nativeId: 'n-1' });
  const capableAdapter = { agent: 'demo', scopedRuntimeCapability: full, sendScoped };
  assert.equal(canAdapterSendScoped(capableAdapter), true);
  assert.doesNotThrow(() => assertAdapterCanSendScoped(capableAdapter));

  const missingMethodAdapter = { agent: 'demo', scopedRuntimeCapability: full };
  assert.equal(canAdapterSendScoped(missingMethodAdapter), false);
  assert.throws(
    () => assertAdapterCanSendScoped(missingMethodAdapter),
    (err: unknown) => err instanceof PierError && err.code === 'scoped_runtime_unsupported',
  );

  const missingCapAdapter = { agent: 'demo', sendScoped };
  assert.equal(canAdapterSendScoped(missingCapAdapter), false);
  assert.throws(() => assertAdapterCanSendScoped(missingCapAdapter), PierError);
  assert.equal(canAdapterSendScoped(undefined), false);
  assert.throws(() => assertAdapterCanSendScoped(undefined), PierError);
});

test('validateScopedSendContext enforces trusted channel separation and ambient tool denial', () => {
  const validContext: ScopedSendContext = {
    requestId: VALID_UUID,
    provider: 'workspace',
    scopeId: 'scope-123',
    resource: { kind: 'session', id: 's-1', generation: '2' },
    authorizationVersion: '4',
    accessEpoch: '1',
    origin: makeValidOrigin(),
    trustedPolicyStatement: DEFAULT_SCOPED_COLLABORATOR_POLICY,
    toolPolicy: { allowedToolIds: ['scope_read_doc'], denyAmbientTools: true },
  };
  assert.deepEqual(validateScopedSendContext(validContext), validContext);

  assert.throws(
    () =>
      validateScopedSendContext({
        ...validContext,
        toolPolicy: { allowedToolIds: [], denyAmbientTools: false },
      }),
    PierError,
  );
  assert.throws(
    () => validateScopedSendContext({ ...validContext, trustedPolicyStatement: '   ' }),
    PierError,
  );
  assert.throws(() => validateScopedSendContext({ ...validContext, extraField: true }), PierError);
});
