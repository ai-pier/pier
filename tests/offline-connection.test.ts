import assert from 'node:assert/strict';
import test from 'node:test';
import { PierClientError } from '../packages/sdk/src/transport.ts';
import {
  isNetworkError,
  isStaleNetworkFailure,
  networkUnavailableMessage,
  problem,
} from '../apps/web/src/environment.ts';
import { deriveConnectionStatus } from '../apps/web/src/usePierEvents.ts';
import { isNetworkError as isMattersNetworkError } from '../plugins/matters/src/web/web-errors.ts';

function stubNavigator(onLine: boolean | undefined) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { ...(globalThis.navigator ?? {}), onLine },
  });
  return () => {
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
    else delete (globalThis as { navigator?: unknown }).navigator;
  };
}

test('isNetworkError recognises transport failures but never HTTP errors', () => {
  const restore = stubNavigator(true);
  try {
    assert.equal(isNetworkError(new TypeError('Failed to fetch')), true);
    assert.equal(isNetworkError(new Error('Load failed')), true);
    assert.equal(
      isNetworkError(new Error('NetworkError when attempting to fetch resource.')),
      true,
    );
    assert.equal(isNetworkError({ name: 'NetworkError' }), true);
    assert.equal(isNetworkError({ code: 'ERR_NETWORK' }), true);
    assert.equal(isNetworkError(new Error('the network connection was lost')), true);

    const http500 = new PierClientError('internal', 'Internal Server Error', 500);
    assert.equal(isNetworkError(http500), false);
    const http403 = new PierClientError('forbidden', 'Forbidden', 403);
    assert.equal(isNetworkError(http403), false);

    assert.equal(isNetworkError(new Error('Something else broke')), false);
    assert.equal(isNetworkError(null), false);
    assert.equal(isNetworkError(undefined), false);
    assert.equal(isNetworkError('Failed to fetch'), false);
  } finally {
    restore();
  }
});

test('isNetworkError treats browser offline as a transport failure', () => {
  const restore = stubNavigator(false);
  try {
    assert.equal(isNetworkError(new Error('anything')), true);
    assert.equal(isNetworkError(null), true);
  } finally {
    restore();
  }
});

test('problem humanises network errors bilingually and keeps HTTP messages', () => {
  const restore = stubNavigator(true);
  try {
    assert.equal(problem(new TypeError('Failed to fetch'), 'zh'), networkUnavailableMessage('zh'));
    assert.equal(problem(new TypeError('Failed to fetch'), 'en'), networkUnavailableMessage('en'));
    assert.equal(
      problem(new Error('Load failed'), 'en'),
      'Network unavailable. Check your connection and retry.',
    );

    const server = new PierClientError('boom', 'disk full', 500, 'req-123');
    assert.match(problem(server, 'en'), /disk full/);
    assert.match(problem(server, 'en'), /req-123/);

    const denied = new PierClientError('unauthorized', 'Unauthorized', 401);
    assert.match(problem(denied, 'zh'), /访问凭证已失效/);

    assert.equal(problem(new Error('nope'), 'en'), 'nope');
  } finally {
    restore();
  }
});

test('isStaleNetworkFailure only suppresses when disconnected with cached content', () => {
  const network = new TypeError('Failed to fetch');
  const http = new PierClientError('internal', 'boom', 500);

  assert.equal(isStaleNetworkFailure(true, true, network), true);
  assert.equal(isStaleNetworkFailure(false, true, network), false);
  assert.equal(isStaleNetworkFailure(true, false, network), false);
  assert.equal(isStaleNetworkFailure(true, true, http), false);
  assert.equal(isStaleNetworkFailure(false, false, http), false);
  assert.equal(isStaleNetworkFailure(true, true, new Error('other')), false);
});

test('deriveConnectionStatus fuses browser and SSE state with offline precedence', () => {
  assert.equal(deriveConnectionStatus(true, 'connecting'), 'online');
  assert.equal(deriveConnectionStatus(true, 'connected'), 'online');
  assert.equal(deriveConnectionStatus(true, 'reconnecting'), 'reconnecting');
  assert.equal(deriveConnectionStatus(true, 'closed'), 'reconnecting');
  assert.equal(deriveConnectionStatus(false, 'connected'), 'offline');
  assert.equal(deriveConnectionStatus(false, 'reconnecting'), 'offline');
  assert.equal(deriveConnectionStatus(false, 'closed'), 'offline');
});

test('deriveConnectionStatus follows a recovery cycle offline -> reconnecting -> online', () => {
  const states = [
    deriveConnectionStatus(false, 'closed'),
    deriveConnectionStatus(true, 'reconnecting'),
    deriveConnectionStatus(true, 'connected'),
  ];
  assert.deepEqual(states, ['offline', 'reconnecting', 'online']);
});

test('matters isNetworkError excludes numeric HTTP status errors', () => {
  const restore = stubNavigator(true);
  try {
    assert.equal(isMattersNetworkError(new Error('Failed to fetch')), true);
    assert.equal(isMattersNetworkError({ code: 'ERR_NETWORK' }), true);
    assert.equal(isMattersNetworkError({ name: 'NetworkError' }), true);
    // A server response whose message happens to look network-ish is still HTTP.
    assert.equal(isMattersNetworkError({ status: 502, message: 'Failed to fetch' }), false);
    assert.equal(
      isMattersNetworkError(new PierClientError('bad_gateway', 'Bad Gateway', 502)),
      false,
    );
    assert.equal(isMattersNetworkError({ status: 403, message: 'Forbidden' }), false);
  } finally {
    restore();
  }
});

test('matters isNetworkError honours navigator offline', () => {
  const restore = stubNavigator(false);
  try {
    assert.equal(isMattersNetworkError({ status: 0 }), true);
  } finally {
    restore();
  }
});
