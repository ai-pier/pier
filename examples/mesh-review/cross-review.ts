/**
 * All-to-All Mesh Collaboration Example
 *
 * Searches across all paired devices for a topic, pulls the latest compact
 * turns from the matched source session, and forwards a structured cross-review
 * prompt to a peer reviewer session via `session_send`.
 */
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
// In external projects, import from '@ai-pier/sdk/local'.
import { openLocalPier } from '../../packages/sdk/src/local.ts';

const { values } = parseArgs({
  options: {
    query: { type: 'string', default: '' },
    reviewer: { type: 'string' },
    turns: { type: 'string', default: '2' },
  },
});

const pier = openLocalPier();
const turns = Math.max(1, Math.min(10, Number(values.turns) || 2));

const matches = await pier.findWorkspaceSessions(values.query, { limit: 5 });
if (!matches.changed || !matches.sessions.length) {
  console.log('No matching sessions found in the workspace.');
  process.exit(0);
}

const source = matches.sessions[0];
console.log(`Source session: ${source.title || source.nativeId} (${source.id})`);

const snapshot = await pier.readWorkspaceConversation(source.id, { turns });
if (!snapshot.changed) {
  throw new Error('Expected initial conversation snapshot.');
}

const summaryLines = snapshot.conversation.exchanges.map((exchange, index) => {
  const userText = exchange.messages.find((m) => m.role === 'user')?.text ?? '';
  const assistantText =
    [...exchange.messages].reverse().find((m) => m.role === 'assistant' && m.text.trim())?.text ??
    '';
  return `Turn ${index + 1}:\n- User: ${userText.slice(0, 300)}\n- Assistant: ${assistantText.slice(0, 600)}`;
});

console.log(`\nExtracted ${summaryLines.length} recent turn(s) (revision=${snapshot.revision}):\n`);
console.log(summaryLines.join('\n\n'));

if (!values.reviewer) {
  console.log(
    '\nPass --reviewer <SESSION_ID> to forward this context to another session for cross-model review.',
  );
  process.exit(0);
}

const requestId = randomUUID();
const prompt = [
  `Please perform an independent cross-review of session "${source.title || source.nativeId}" (${source.id}).`,
  'Focus on concurrency edge cases, protocol mismatches, and missing tests.',
  '',
  ...summaryLines,
].join('\n');

const receipt = await pier.callAgentTool('session_send', {
  sessionId: values.reviewer,
  text: prompt,
  requestId,
});

console.log('\nCross-review dispatched via session_send:');
console.log(JSON.stringify({ requestId, receipt }, null, 2));
