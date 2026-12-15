/**
 * Cross-Device Context Handoff Example (`@session` Mention across Mac & Devbox)
 *
 * Demonstrates passing live context from a session on one machine (e.g. an Agy App
 * or Claude Code investigation on a Linux devbox) directly into a session on another
 * machine (e.g. Codex on macOS) with zero manual copy-paste.
 *
 * Usage:
 *   # 1. List paired devices and recent sessions
 *   node examples/cross-device-context/handoff-context.ts --list
 *
 *   # 2. Pass context from a source session (e.g. Linux devbox Agy) into a target session (e.g. Mac Codex)
 *   node examples/cross-device-context/handoff-context.ts \
 *     --from <devbox-agy-session-id> \
 *     --to <mac-codex-session-id> \
 *     --prompt "Apply the root-cause fix found on the devbox and add a regression test."
 */

import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
// In external projects, import from '@ai-pier/core' and '@ai-pier/sdk/local'.
import type { SessionMentionMode } from '../../packages/core/src/index.ts';
import { openLocalPier } from '../../packages/sdk/src/local.ts';

const { values } = parseArgs({
  options: {
    list: { type: 'boolean', default: false },
    from: { type: 'string' },
    to: { type: 'string' },
    prompt: { type: 'string' },
    mode: { type: 'string', default: 'auto' },
  },
});

const client = openLocalPier();

if (values.list || !values.from || !values.to || !values.prompt) {
  const [devicesRes, sessionsRes] = await Promise.all([
    client.workspaceDevices(),
    client.findWorkspaceSessions('', { limit: 12 }),
  ]);
  const devices = devicesRes.changed ? devicesRes.devices : [];
  const sessions = sessionsRes.changed ? sessionsRes.sessions : [];
  console.log('Paired devices:');
  for (const d of devices) {
    console.log(
      `  - ${d.name} (${d.id}) role=${d.role} online=${d.online} sessions=${d.sessionCount}`,
    );
  }
  console.log('\nRecent sessions across devices:');
  for (const s of sessions) {
    const dev = s.device ? s.device.name : 'local-hub';
    console.log(`  - [${dev} · ${s.agentLabel}] ${s.title}\n    id=${s.id}`);
  }
  if (!values.list) {
    console.error(
      '\nUsage: node examples/cross-device-context/handoff-context.ts --from <sourceSessionId> --to <targetSessionId> --prompt "<instruction>"',
    );
    process.exitCode = 1;
  }
  process.exit();
}

const mode = values.mode as SessionMentionMode;
if (mode !== 'auto' && mode !== 'reference' && mode !== 'summary') {
  throw new Error('Invalid --mode: expected auto, reference, or summary');
}

const requestId = randomUUID();
console.log(`Handing off context from ${values.from} -> ${values.to} (mode=${mode})...`);

// Pier automatically decides whether to send a lightweight reference (same device or MCP-enabled)
// or attach a concise conclusion digest (cross-device non-MCP sessions) when mode='auto'.
const receipt = await client.send(values.to, values.prompt, requestId, {
  mentions: [{ sessionId: values.from, mode }],
});

console.log('Delivered receipt:', JSON.stringify(receipt, null, 2));
console.log('Watching target session live via SSE (press Ctrl+C to stop)...');

const stop = client.subscribe(
  (event) => {
    console.log(`[${event.type}] session=${event.sessionId}`);
    if (event.type === 'turn.completed' || event.type === 'turn.failed') {
      stop();
    }
  },
  { session: values.to },
);
