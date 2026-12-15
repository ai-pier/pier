/**
 * Single-Session Password Sharing Example
 *
 * Shows how any custom app or CLI can programmatically issue a password-protected
 * share for one session, authenticate a guest with a strictly scoped bearer token,
 * verify server-side isolation, and revoke access immediately.
 */
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
// In external projects, import from '@ai-pier/sdk' and '@ai-pier/sdk/local'.
import { PierClient, PierClientError, type ShareMode } from '../../packages/sdk/src/index.ts';
import { openLocalPier } from '../../packages/sdk/src/local.ts';

const { values } = parseArgs({
  options: {
    session: { type: 'string' },
    mode: { type: 'string', default: 'read-only' },
    ttl: { type: 'string', default: '24' },
    password: { type: 'string' },
    keep: { type: 'boolean', default: false },
  },
});

const port = process.env.PIER_PORT || '4477';
const baseUrl = `http://127.0.0.1:${port}`;
const owner = openLocalPier();

let sessionId = values.session;
if (!sessionId) {
  const { sessions } = await owner.list();
  sessionId = sessions[0]?.id;
  if (!sessionId) {
    console.error('No sessions available. Pass --session <SESSION_ID> or open a native session.');
    process.exit(1);
  }
}

const mode: ShareMode = values.mode === 'reply' ? 'reply' : 'read-only';
const ttlHours = values.ttl === 'never' ? null : Number(values.ttl) || 24;
const password = values.password || randomBytes(9).toString('base64url');

const share = await owner.createSessionShare(sessionId, { password, mode, ttlHours });
console.log('Created share:');
console.log(
  JSON.stringify(
    {
      shareId: share.id,
      url: `${baseUrl}/#share=${share.id}`,
      password,
      mode: share.mode,
      expiresAt: share.expiresAt,
    },
    null,
    2,
  ),
);

if (values.keep) {
  console.log('\nShare kept active (--keep). Revoke later with:');
  console.log(`  pier share revoke "${sessionId}" "${share.id}"`);
  process.exit(0);
}

try {
  // Guest verifies link status and exchanges password for a single-session token.
  const anon = new PierClient({ baseUrl });
  const status = await anon.shareStatus(share.id);
  const auth = await anon.loginShare(share.id, password);
  const guest = new PierClient({ baseUrl, token: auth.token });

  const detail = await guest.read(auth.sessionId, { recentTurns: 2 });
  console.log('\nGuest read succeeded:', {
    title: detail.session.title,
    sanitizedCwd: detail.session.cwd,
    accessMode: detail.access.mode,
    statusMode: status.mode,
  });

  // Verify default-deny isolation: guest cannot read the workspace session catalog.
  try {
    await guest.list();
    throw new Error('Unexpected: guest should never be able to list workspace sessions');
  } catch (error) {
    if (error instanceof PierClientError && error.status === 403) {
      console.log(
        `Isolation confirmed: catalog rejected with HTTP ${error.status} (${error.code})`,
      );
    } else {
      throw error;
    }
  }
} finally {
  await owner.revokeSessionShare(sessionId, share.id);
  console.log('\nTemporary share revoked cleanly.');
}
