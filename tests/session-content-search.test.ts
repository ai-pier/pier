import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  formatPeerMessageEnvelope,
  type Adapter,
  type AdapterDetailReadOptions,
  type Detail,
  type Message,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import {
  buildSnippetAndRanges,
  extractSearchableMessages,
  parseSearchTerms,
  safeClipUtf16,
  SESSION_SEARCH_HEAD_USER_MESSAGES,
  SESSION_SEARCH_MAX_CODE_BLOCK_CHARS,
  SESSION_SEARCH_MAX_MESSAGE_CHARS,
  SESSION_SEARCH_MAX_MESSAGES_PER_SESSION,
} from '../apps/daemon/src/storage/session-search-text.ts';
import { SqliteSessionSearchIndex } from '../apps/daemon/src/storage/session-search-index.ts';
import type { SessionSearchCheckpointMode } from '../apps/daemon/src/storage/session-search-types.ts';
import type { EventStorage, EventStoreListener } from '../apps/daemon/src/storage/event-types.ts';
import { createSessionSearchCoordinator } from '../apps/daemon/src/storage/session-search-backfill.ts';
import { asEventStorage } from '../apps/daemon/src/storage/sqlite.ts';
import {
  createContentSearchLruCache,
  meetsContentSearchThreshold,
} from '../packages/react/src/sidebar/content-search-cache.ts';
import { filterSidebarSearchCommands } from '../packages/react/src/sidebar/search-index.ts';

function makeDetail(id: string, messages: Message[], updatedAt = '2026-12-26T10:00:00Z'): Detail {
  return {
    acceptsImages: false,
    access: { mode: 'reply' },
    session: {
      id,
      nativeId: id,
      agent: 'claude',
      cwd: '/tmp/project',
      title: '测试会话',
      updatedAt,
      activity: { state: 'idle' },
    },
    messages,
  };
}

test('extractSearchableMessages keeps visible user/assistant prose, strips envelopes/base64/diffs, and enforces bounds', () => {
  const peerPrompt = formatPeerMessageEnvelope('2026年快结束了，希望给我一封信', {
    fromSessionId: 'claude.111111111111111111111111.peer1',
    fromTitle: 'Coordinator',
    replyMode: 'caller-waits',
  });
  const base64Payload = 'data:image/png;base64,' + 'A'.repeat(200);
  const bigDiff = '```diff\n' + '+added line content here\n'.repeat(40) + '```';
  const detail = makeDetail('s1', [
    { id: 'sys-1', role: 'system', text: 'secret system prompt', at: '2026-12-26T09:00:00Z' },
    { id: 'tool-1', role: 'tool', text: 'raw tool stdout output', at: '2026-12-26T09:01:00Z' },
    {
      id: 'think-1',
      role: 'assistant',
      text: 'internal reasoning thought',
      presentation: { kind: 'reasoning' },
      at: '2026-12-26T09:02:00Z',
    },
    {
      id: 'tool-pres',
      role: 'assistant',
      text: 'tool output text',
      presentation: { kind: 'tool', name: 'bash', status: 'completed' },
      at: '2026-12-26T09:03:00Z',
    },
    {
      id: 'user-1',
      role: 'user',
      text: `${peerPrompt}\n<pier-matter>internal=metadata</pier-matter>`,
      at: '2026-12-26T09:04:00Z',
    },
    {
      id: 'asst-1',
      role: 'assistant',
      text: `好的，这是一封信。\n${base64Payload}\n${bigDiff}\n祝你顺利！`,
      at: '2026-12-26T09:05:00Z',
    },
  ]);

  const rows = extractSearchableMessages(detail);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.messageId, 'user-1');
  assert.equal(rows[0]!.role, 'user');
  assert.equal(rows[0]!.content, '2026年快结束了,希望给我一封信');
  assert.equal(rows[1]!.messageId, 'asst-1');
  assert.equal(rows[1]!.role, 'assistant');
  assert.ok(rows[1]!.content.includes('好的,这是一封信'));
  assert.ok(rows[1]!.content.includes('祝你顺利'));
  assert.ok(!rows[1]!.content.includes('data:image/png;base64'));
  assert.ok(!rows[1]!.content.includes('+added line content'));

  // Full-width digits/letters normalize via NFKC for consistent retrieval and highlight
  const fullWidthRows = extractSearchableMessages(
    makeDetail('s-nfkc', [
      { id: 'fw-1', role: 'user', text: '２０２６年 Ｈｅｌｌｏ计划', at: '2026-12-26T10:00:00Z' },
    ]),
  );
  assert.equal(fullWidthRows[0]!.content, '2026年 Hello计划');
  const fwSnippet = buildSnippetAndRanges(fullWidthRows[0]!.content, ['2026年', 'hello']);
  assert.equal(
    fwSnippet.snippet.slice(fwSnippet.matchRanges[0]!.start, fwSnippet.matchRanges[0]!.end),
    '2026年',
  );
  assert.equal(
    fwSnippet.snippet.slice(fwSnippet.matchRanges[1]!.start, fwSnippet.matchRanges[1]!.end),
    'Hello',
  );

  // Surrogate pair safe clipping
  const emoji = '😀'; // 2 UTF-16 code units
  const longText = 'a'.repeat(SESSION_SEARCH_MAX_MESSAGE_CHARS - 1) + emoji + 'tail';
  const clipped = safeClipUtf16(longText, SESSION_SEARCH_MAX_MESSAGE_CHARS);
  assert.equal(clipped.length, SESSION_SEARCH_MAX_MESSAGE_CHARS - 1);
  assert.ok(!clipped.includes('\uD83D'));

  // Cap messages per session using Head+Tail retention: earliest 5 user prompts + newest 395 messages
  assert.equal(SESSION_SEARCH_MAX_MESSAGE_CHARS, 4_000);
  assert.equal(SESSION_SEARCH_MAX_MESSAGES_PER_SESSION, 400);
  assert.equal(SESSION_SEARCH_HEAD_USER_MESSAGES, 5);
  assert.equal(SESSION_SEARCH_MAX_CODE_BLOCK_CHARS, 1_024);
  const hugeMessages: Message[] = Array.from(
    { length: SESSION_SEARCH_MAX_MESSAGES_PER_SESSION + 200 },
    (_, idx) => ({
      id: `m-${idx}`,
      role: idx % 2 === 0 ? 'user' : 'assistant',
      text: idx < 10 ? `initial-goal-prompt-${idx}` : `message number ${idx}`,
      at: '2026-12-26T09:00:00Z',
    }),
  );
  const capped = extractSearchableMessages(makeDetail('s-huge', hugeMessages));
  assert.equal(capped.length, SESSION_SEARCH_MAX_MESSAGES_PER_SESSION);
  assert.deepEqual(
    capped.slice(0, 5).map((r) => r.messageId),
    ['m-0', 'm-2', 'm-4', 'm-6', 'm-8'],
  );
  assert.equal(capped[5]!.messageId, 'm-205');
  assert.equal(capped.at(-1)!.messageId, 'm-599');

  // Fenced code blocks > 1024 chars are stripped while <= 1024 short code snippets are preserved
  const shortCodeBody = 'const keepShortSymbol = "ERR_SHORT_CODE_1024";';
  const exactLimitBody = 'k'.repeat(SESSION_SEARCH_MAX_CODE_BLOCK_CHARS);
  const hugeCodeBody = 'const oversizedSecretPayload = 1;\n'.repeat(40);
  assert.ok(hugeCodeBody.length > SESSION_SEARCH_MAX_CODE_BLOCK_CHARS);
  const codeRows = extractSearchableMessages(
    makeDetail('s-code', [
      {
        id: 'code-1',
        role: 'assistant',
        text: `Short error:\n\`\`\`ts\n${shortCodeBody}\n\`\`\`\nHuge paste:\n\`\`\`ts\n${hugeCodeBody}\`\`\`\nTrailing note`,
        at: '2026-12-26T09:00:00Z',
      },
      {
        id: 'code-2',
        role: 'assistant',
        text: `Boundary:\n\`\`\`\n${exactLimitBody}\n\`\`\``,
        at: '2026-12-26T09:01:00Z',
      },
      {
        id: 'code-inline',
        role: 'user',
        text: 'Inline mention ```unclosed inline snippet\nFollowing prose must remain searchable',
        at: '2026-12-26T09:02:00Z',
      },
      {
        id: 'code-embedded-ticks',
        role: 'assistant',
        text: `Before\n\`\`\`ts\nconst marker = "\`\`\`";\n${hugeCodeBody}\`\`\`\nAfterEmbeddedTicks`,
        at: '2026-12-26T09:03:00Z',
      },
      {
        id: 'code-indented-trailing-ws',
        role: 'assistant',
        text: `Lead\n  \`\`\`ts\n${hugeCodeBody}  \`\`\`   \nAfterIndentedClose`,
        at: '2026-12-26T09:04:00Z',
      },
      {
        id: 'code-tilde',
        role: 'assistant',
        text: `Short tilde:\n~~~\nconst KEEP_TILDE_SHORT = 1;\n~~~\nHuge tilde:\n~~~bash\n${hugeCodeBody}~~~\nAfterTilde`,
        at: '2026-12-26T09:05:00Z',
      },
    ]),
  );
  assert.equal(codeRows.length, 6);
  assert.ok(codeRows[0]!.content.includes('ERR_SHORT_CODE_1024'));
  assert.ok(codeRows[0]!.content.includes('Trailing note'));
  assert.ok(!codeRows[0]!.content.includes('oversizedSecretPayload'));
  assert.ok(codeRows[1]!.content.includes(exactLimitBody));
  assert.ok(codeRows[2]!.content.includes('Following prose must remain searchable'));
  assert.ok(!codeRows[3]!.content.includes('oversizedSecretPayload'));
  assert.ok(codeRows[3]!.content.includes('AfterEmbeddedTicks'));
  assert.ok(!codeRows[4]!.content.includes('oversizedSecretPayload'));
  assert.ok(codeRows[4]!.content.includes('AfterIndentedClose'));
  assert.ok(codeRows[5]!.content.includes('KEEP_TILDE_SHORT'));
  assert.ok(!codeRows[5]!.content.includes('oversizedSecretPayload'));
  assert.ok(codeRows[5]!.content.includes('AfterTilde'));
});

test('buildSnippetAndRanges produces exact UTF-16 ranges for Chinese, English, and multi-term hits', () => {
  const text =
    '这是一段很长的背景说明文字。'.repeat(10) + '2026年快结束了，希望给我一封信，谢谢你！';
  const { terms } = parseSearchTerms('2026年 一封信');
  const { snippet, matchRanges } = buildSnippetAndRanges(text, terms, 120);
  assert.ok(snippet.startsWith('…'));
  assert.equal(matchRanges.length, 2);
  assert.equal(snippet.slice(matchRanges[0]!.start, matchRanges[0]!.end), '2026年');
  assert.equal(snippet.slice(matchRanges[1]!.start, matchRanges[1]!.end), '一封信');
});

test('SqliteSessionSearchIndex handles trigram, short-word LIKE fallback, multi-word AND, malicious FTS5 syntax, ACL, and incremental updates', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-search-sqlite-'));
  const index = new SqliteSessionSearchIndex(dir);
  t.after(async () => {
    await index.close();
    await rm(dir, { recursive: true, force: true });
  });

  await index.upsertSession('s-1', '2026-12-26T10:00:00Z', [
    {
      messageId: 'm-1',
      role: 'user',
      createdAt: '2026-12-26T09:50:00Z',
      content: '2026年快结束了，希望给我一封信',
    },
    {
      messageId: 'm-2',
      role: 'assistant',
      createdAt: '2026-12-26T09:51:00Z',
      content: 'Special literal: "foo" OR * (bar)-baz and 100%_\\done',
    },
  ]);
  await index.upsertSession('s-2', '2026-12-26T10:05:00Z', [
    {
      messageId: 'm-3',
      role: 'user',
      createdAt: '2026-12-26T10:05:00Z',
      content: 'hi there, another private session about 2026年',
    },
  ]);

  const visibleBoth = new Set(['s-1', 's-2']);
  const visibleOnlyS1 = new Set(['s-1']);

  // Trigram Chinese query
  const r1 = await index.search({ query: '2026年', visibleSessionIds: visibleBoth, limit: 10 });
  assert.equal(r1.hits.length, 2);
  assert.deepEqual(
    r1.hits.map((h) => h.sessionId),
    ['s-2', 's-1'],
  );

  // ACL filter excludes s-2
  const rAcl = await index.search({ query: '2026年', visibleSessionIds: visibleOnlyS1, limit: 10 });
  assert.equal(rAcl.hits.length, 1);
  assert.equal(rAcl.hits[0]!.sessionId, 's-1');
  assert.equal(await index.countIndexedSessions(visibleOnlyS1), 1);

  // 1-2 char short word fallback (Chinese & English)
  const rShortZh = await index.search({ query: '信', visibleSessionIds: visibleBoth, limit: 10 });
  assert.equal(rShortZh.hits.length, 1);
  assert.equal(rShortZh.hits[0]!.messageId, 'm-1');

  const rShortNum = await index.search({ query: '26', visibleSessionIds: visibleBoth, limit: 10 });
  assert.equal(rShortNum.hits.length, 2);

  const rShortEn = await index.search({ query: 'HI', visibleSessionIds: visibleBoth, limit: 10 });
  assert.equal(rShortEn.hits.length, 1);
  assert.equal(rShortEn.hits[0]!.sessionId, 's-2');

  // Mixed-length multi-word AND ("2026年" trigram + "信" LIKE)
  const rMixed = await index.search({
    query: '2026年 信',
    visibleSessionIds: visibleBoth,
    limit: 10,
  });
  assert.equal(rMixed.hits.length, 1);
  assert.equal(rMixed.hits[0]!.messageId, 'm-1');

  // Malicious FTS5 syntax & SQL LIKE metacharacters must never throw and must match literally
  const rMalicious = await index.search({
    query: '"foo" OR * (bar)-baz',
    visibleSessionIds: visibleBoth,
    limit: 10,
  });
  assert.equal(rMalicious.hits.length, 1);
  assert.equal(rMalicious.hits[0]!.messageId, 'm-2');

  const rWildcard = await index.search({
    query: '%_\\',
    visibleSessionIds: visibleBoth,
    limit: 10,
  });
  assert.equal(rWildcard.hits.length, 1);
  assert.equal(rWildcard.hits[0]!.messageId, 'm-2');

  const rNoMatchWildcard = await index.search({
    query: '%',
    visibleSessionIds: visibleBoth,
    limit: 10,
  });
  assert.equal(rNoMatchWildcard.hits.length, 1);
  assert.equal(rNoMatchWildcard.hits[0]!.messageId, 'm-2');

  // Unchanged updatedAt + count returns false
  const changedSame = await index.upsertSession('s-1', '2026-12-26T10:00:00Z', [
    {
      messageId: 'm-1',
      role: 'user',
      createdAt: '2026-12-26T09:50:00Z',
      content: '2026年快结束了，希望给我一封信',
    },
    {
      messageId: 'm-2',
      role: 'assistant',
      createdAt: '2026-12-26T09:51:00Z',
      content: 'Special literal: "foo" OR * (bar)-baz and 100%_\\done',
    },
  ]);
  assert.equal(changedSame, false);

  // Updated session replaces old FTS entries cleanly
  const changedNext = await index.upsertSession('s-1', '2026-12-26T11:00:00Z', [
    {
      messageId: 'm-1',
      role: 'user',
      createdAt: '2026-12-26T11:00:00Z',
      content: '全新的2027年展望计划',
    },
  ]);
  assert.equal(changedNext, true);
  const rOld = await index.search({ query: '一封信', visibleSessionIds: visibleBoth, limit: 10 });
  assert.equal(rOld.hits.length, 0);
  const rNew = await index.search({
    query: '2027年展望',
    visibleSessionIds: visibleBoth,
    limit: 10,
  });
  assert.equal(rNew.hits.length, 1);
  assert.equal(rNew.hits[0]!.sessionId, 's-1');

  await index.deleteSession('s-1');
  const rAfterDel = await index.search({
    query: '2027年展望',
    visibleSessionIds: visibleBoth,
    limit: 10,
  });
  assert.equal(rAfterDel.hits.length, 0);
});

test('SessionSearchCoordinator backfills local sessions only, skips unchanged on second pass, and closes cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-search-backfill-'));
  const readCalls: string[] = [];
  const sessionsByNative = new Map<string, { meta: NativeSession; messages: Message[] }>([
    [
      'local-older',
      {
        meta: {
          nativeId: 'local-older',
          cwd: dir,
          title: 'Older chat',
          updatedAt: '2026-12-25T10:00:00Z',
        },
        messages: [{ id: 'm-old', role: 'user', text: '2026年快结束了，希望给我一封信' }],
      },
    ],
    [
      'local-newer',
      {
        meta: {
          nativeId: 'local-newer',
          cwd: dir,
          title: 'Newer chat',
          updatedAt: '2026-12-26T12:00:00Z',
        },
        messages: [{ id: 'm-new', role: 'assistant', text: '部署检查已完成' }],
      },
    ],
  ]);

  const adapter: Adapter = {
    agent: 'claude',
    list: async () => [...sessionsByNative.values()].map((s) => s.meta),
    lookup: async (id) => sessionsByNative.get(id)!.meta,
    read: async (id) => {
      readCalls.push(id);
      const entry = sessionsByNative.get(id)!;
      return { session: entry.meta, access: { mode: 'reply' }, messages: [...entry.messages] };
    },
    send: async (id) => ({ nativeId: id }),
  };

  const service = new PierService([{ adapter, source: dir }], () => true);
  const rawEvents = new EventStore(dir);
  const events = asEventStorage(rawEvents);
  const shutdown = new AbortController();
  const directory = new SessionDirectory(events, service, shutdown.signal);
  const storage = new SqliteSessionSearchIndex(dir);
  const coordinator = createSessionSearchCoordinator({
    storage,
    ownsStorage: true,
    service,
    directory,
    events,
    initialDelayMs: null,
    debounceMs: 20,
  });

  t.after(async () => {
    shutdown.abort();
    await coordinator.close();
    await events.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Publish catalog including one remote device session to ensure remote is never bulk-read
  const localList = await service.list();
  await events.catalog(localList, () => true, ['claude']);
  await events.deviceCatalog(
    'dev-remote-1',
    [],
    [
      {
        id: 'claude.111111111111111111111111.remote-1',
        nativeId: 'remote-1',
        agent: 'claude',
        cwd: '/remote/repo',
        title: 'Remote session',
        updatedAt: '2026-12-26T15:00:00Z',
        activity: { state: 'idle' },
      },
    ],
  );

  const stats1 = await coordinator.backfillOnce();
  assert.deepEqual(stats1, { indexed: 2, skipped: 0, failed: 0 });
  // Must process newest local session first and never touch remote
  assert.deepEqual(readCalls, ['local-newer', 'local-older']);

  // Second pass must skip both in O(1) without calling adapter.read again
  const stats2 = await coordinator.backfillOnce();
  assert.deepEqual(stats2, { indexed: 0, skipped: 2, failed: 0 });
  assert.equal(readCalls.length, 2);

  // Verify search returns snippet + ranges (and confirm remote session is counted in visibleMap without being bulk-read)
  const catalog = await directory.read();
  const visibleMap = new Map(catalog.sessions.map((s) => [s.id, s]));
  visibleMap.set('device.dev-remote-1.claude.111111111111111111111111.remote-1', {
    id: 'device.dev-remote-1.claude.111111111111111111111111.remote-1',
    nativeId: 'remote-1',
    agent: 'claude',
    cwd: '/remote/repo',
    title: 'Remote session',
    updatedAt: '2026-12-26T15:00:00Z',
    activity: { state: 'idle' },
    device: { id: 'dev-remote-1', name: 'Remote Node', online: true },
  });
  const res = await coordinator.search({
    query: '一封信',
    visibleSessions: visibleMap,
    limit: 10,
  });
  assert.equal(res.contentMatches.length, 1);
  assert.equal(res.contentMatches[0]!.messageId, 'm-old');
  assert.equal(res.contentMatches[0]!.role, 'user');
  assert.equal(res.contentIndex.indexedSessions, 2);
  assert.equal(res.contentIndex.totalSessions, 3);
  assert.equal(res.contentIndex.indexing, false);

  // P2-5: Windowed remote detail must NOT lock a partial remote index
  const remoteId = 'device.dev-remote-1.claude.111111111111111111111111.remote-windowed';
  coordinator.observeDetail({
    acceptsImages: false,
    access: { mode: 'reply' },
    history: { before: 'turn-10' },
    session: {
      id: remoteId,
      nativeId: 'remote-windowed',
      agent: 'claude',
      cwd: '/remote/repo',
      title: 'Windowed remote',
      updatedAt: '2026-12-26T16:00:00Z',
      activity: { state: 'idle' },
      device: { id: 'dev-remote-1', name: 'Remote Node', online: true },
    },
    messages: [{ id: 'rm-1', role: 'user', text: '远端局部截断内容' }],
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(await storage.getIndexedUpdatedAt(remoteId), undefined);

  // P2-2: Removing a local session from healthy catalog prunes its stale index row on backfill
  const removedSessionId = catalog.sessions.find((s) => s.nativeId === 'local-older')!.id;
  sessionsByNative.delete('local-older');
  const updatedLocalList = await service.list();
  await events.catalog(updatedLocalList, () => true, ['claude']);
  await coordinator.backfillOnce();
  assert.equal(await storage.getIndexedUpdatedAt(removedSessionId), undefined);
  const afterPrune = await coordinator.search({
    query: '一封信',
    visibleSessions: visibleMap,
    limit: 10,
  });
  assert.equal(afterPrune.contentMatches.length, 0);
});

test('Postgres Hub storage (PGlite) aligns SessionSearchStorage with parameterized ILIKE, ACL, and idempotent upsert/delete', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-search-pg-'));
  const db = new PGlite();
  await db.waitReady;
  const hub = await createPierHub({
    stateDir: dir,
    database: { executor: db, schema: 'search_pg' },
  });
  t.after(async () => {
    await hub.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const pgSearch = hub.storage.sessionSearch;
  assert.ok(pgSearch, 'PostgreSQL hub storage must expose sessionSearch');

  const changed1 = await pgSearch.upsertSession('pg-s1', '2026-12-26T10:00:00Z', [
    {
      messageId: 'pm-1',
      role: 'user',
      createdAt: '2026-12-26T10:00:00Z',
      content: '2026年快结束了，希望给我一封信 100%_safe',
    },
  ]);
  assert.equal(changed1, true);
  assert.equal(await pgSearch.getIndexedUpdatedAt('pg-s1'), '2026-12-26T10:00:00Z');

  // Idempotent repeat returns false
  const changedRepeat = await pgSearch.upsertSession('pg-s1', '2026-12-26T10:00:00Z', [
    {
      messageId: 'pm-1',
      role: 'user',
      createdAt: '2026-12-26T10:00:00Z',
      content: '2026年快结束了，希望给我一封信 100%_safe',
    },
  ]);
  assert.equal(changedRepeat, false);

  await pgSearch.upsertSession('pg-s2', '2026-12-26T10:01:00Z', [
    {
      messageId: 'pm-2',
      role: 'assistant',
      createdAt: '2026-12-26T10:01:00Z',
      content: 'Hidden tenant 2026年 message',
    },
  ]);

  // Multi-word AND + short word + LIKE wildcard escaping + ACL
  const found = await pgSearch.search({
    query: '2026年 信 %_',
    visibleSessionIds: new Set(['pg-s1']),
    limit: 10,
  });
  assert.equal(found.hits.length, 1);
  assert.equal(found.hits[0]!.sessionId, 'pg-s1');
  assert.equal(await pgSearch.countIndexedSessions(new Set(['pg-s1'])), 1);

  // Incremental diff upsert on Postgres: keep unchanged pm-1, add pm-1b, then edit pm-1b and remove pm-1
  const changedAdd = await pgSearch.upsertSession('pg-s1', '2026-12-26T10:02:00Z', [
    {
      messageId: 'pm-1',
      role: 'user',
      createdAt: '2026-12-26T10:00:00Z',
      content: '2026年快结束了，希望给我一封信 100%_safe',
    },
    {
      messageId: 'pm-1b',
      role: 'assistant',
      createdAt: '2026-12-26T10:02:00Z',
      content: 'pg-incremental-added-marker',
    },
  ]);
  assert.equal(changedAdd, true);
  assert.equal(
    (
      await pgSearch.search({
        query: 'pg-incremental-added-marker',
        visibleSessionIds: new Set(['pg-s1']),
        limit: 10,
      })
    ).hits.length,
    1,
  );
  const changedEditDel = await pgSearch.upsertSession('pg-s1', '2026-12-26T10:03:00Z', [
    {
      messageId: 'pm-1b',
      role: 'assistant',
      createdAt: '2026-12-26T10:03:00Z',
      content: 'pg-incremental-edited-marker',
    },
  ]);
  assert.equal(changedEditDel, true);
  assert.equal(
    (
      await pgSearch.search({
        query: '一封信',
        visibleSessionIds: new Set(['pg-s1']),
        limit: 10,
      })
    ).hits.length,
    0,
  );
  assert.equal(
    (
      await pgSearch.search({
        query: 'pg-incremental-edited-marker',
        visibleSessionIds: new Set(['pg-s1']),
        limit: 10,
      })
    ).hits.length,
    1,
  );
  // Safe no-op maintenance methods
  await pgSearch.checkpoint?.('passive');
  await pgSearch.checkpoint?.('truncate');
  await pgSearch.optimize?.();

  await pgSearch.deleteSession('pg-s1');
  const afterDel = await pgSearch.search({
    query: '2026年',
    visibleSessionIds: new Set(['pg-s1', 'pg-s2']),
    limit: 10,
  });
  assert.equal(afterDel.hits.length, 1);
  assert.equal(afterDel.hits[0]!.sessionId, 'pg-s2');

  // P1-1 Postgres anti-starvation: 1 noisy session with 100 hits + 5 older sessions -> all 6 returned
  const noisyRows = Array.from({ length: 100 }, (_, i) => ({
    messageId: `noisy-${i}`,
    role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    createdAt: new Date(Date.parse('2026-12-26T12:00:00Z') + i * 1_000).toISOString(),
    content: `pg-starve-token 消息 ${i}`,
  }));
  await pgSearch.upsertSession('pg-noisy', '2026-12-26T12:10:00Z', noisyRows);
  const pgVisible = new Set(['pg-noisy']);
  for (let i = 0; i < 5; i += 1) {
    const sid = `pg-older-${i}`;
    pgVisible.add(sid);
    await pgSearch.upsertSession(sid, `2026-12-26T11:0${i}:00Z`, [
      {
        messageId: `old-${i}`,
        role: 'user',
        createdAt: `2026-12-26T11:0${i}:00Z`,
        content: `older pg-starve-token hit ${i}`,
      },
    ]);
  }
  const pgDeduped = await pgSearch.search({
    query: 'pg-starve-token',
    visibleSessionIds: pgVisible,
    limit: 20,
  });
  assert.equal(pgDeduped.hits.length, 6);
  assert.equal(new Set(pgDeduped.hits.map((h) => h.sessionId)).size, 6);
  assert.equal(pgDeduped.hits[0]!.sessionId, 'pg-noisy');

  // P0-2 + P2-2: Postgres sliding-window head preservation + concurrent upserts on same session
  const pgBaseMs = Date.parse('2026-12-26T13:00:00Z');
  const pgTurns1to200 = Array.from({ length: 400 }, (_, idx) => {
    const turn = Math.floor(idx / 2) + 1;
    const role = (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant';
    return {
      messageId: `${role[0]}-${String(turn).padStart(3, '0')}`,
      role,
      createdAt: new Date(pgBaseMs + idx * 1_000).toISOString(),
      content:
        turn === 1 && role === 'user' ? 'pg-opening-goal-turn-001' : `pg-turn-${turn}-${role}-body`,
    };
  });
  await pgSearch.upsertSession('pg-windowed', '2026-12-26T14:00:00Z', pgTurns1to200);
  const pgTurns2to201 = [
    ...pgTurns1to200.slice(2),
    {
      messageId: 'u-201',
      role: 'user' as const,
      createdAt: '2026-12-26T14:05:00Z',
      content: 'pg-latest-turn-201',
    },
    {
      messageId: 'a-201',
      role: 'assistant' as const,
      createdAt: '2026-12-26T14:05:01Z',
      content: 'pg-latest-reply-201',
    },
  ];
  await pgSearch.upsertSession('pg-windowed', '2026-12-26T14:05:01Z', pgTurns2to201, {
    preserveHeadUserCount: SESSION_SEARCH_HEAD_USER_MESSAGES,
  });
  assert.equal(
    (
      await pgSearch.search({
        query: 'pg-opening-goal-turn-001',
        visibleSessionIds: new Set(['pg-windowed']),
        limit: 5,
      })
    ).hits.length,
    1,
    'Postgres windowed upsert must preserve earliest user prompt',
  );
  assert.equal(
    (
      await pgSearch.search({
        query: 'pg-latest-turn-201',
        visibleSessionIds: new Set(['pg-windowed']),
        limit: 5,
      })
    ).hits.length,
    1,
  );
  // Concurrent upserts on same session serialize without deadlock
  await Promise.all([
    pgSearch.upsertSession('pg-concurrent', '2026-12-26T15:00:00Z', [
      {
        messageId: 'c-2',
        role: 'assistant',
        createdAt: '2026-12-26T15:00:00Z',
        content: 'concurrent-msg-2',
      },
      {
        messageId: 'c-1',
        role: 'user',
        createdAt: '2026-12-26T14:59:00Z',
        content: 'concurrent-msg-1',
      },
    ]),
    pgSearch.upsertSession('pg-concurrent', '2026-12-26T15:01:00Z', [
      {
        messageId: 'c-1',
        role: 'user',
        createdAt: '2026-12-26T14:59:00Z',
        content: 'concurrent-msg-1',
      },
      {
        messageId: 'c-3',
        role: 'user',
        createdAt: '2026-12-26T15:01:00Z',
        content: 'concurrent-msg-3',
      },
    ]),
  ]);
  assert.ok(await pgSearch.getIndexedUpdatedAt('pg-concurrent'));
});

test('Adversarial P1-1 & P1-2: SQLite eliminates single-session starvation, cross-tenant starvation (>200), and short-word 4000-row eviction', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-search-adversarial-'));
  const index = new SqliteSessionSearchIndex(dir);
  t.after(async () => {
    await index.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Single-session 400 hits + 25 other matching sessions (tested on both <=200 and >200 visible sets)
  const baseMs = Date.parse('2026-12-20T00:00:00Z');
  const noisy400 = Array.from({ length: 400 }, (_, i) => ({
    messageId: `n-${i}`,
    role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    createdAt: new Date(baseMs + 10_000_000 + i * 1_000).toISOString(),
    content: `高频会话 2026年 命中记录 #${i}`,
  }));
  await index.upsertSession('noisy-400', new Date(baseMs + 11_000_000).toISOString(), noisy400);

  const smallVisible = new Set<string>(['noisy-400']);
  for (let i = 0; i < 25; i += 1) {
    const sid = `peer-${i}`;
    smallVisible.add(sid);
    const ts = new Date(baseMs + i * 60_000).toISOString();
    await index.upsertSession(sid, ts, [
      { messageId: `pm-${i}`, role: 'user', createdAt: ts, content: `独立会话 ${i} 提到 2026年` },
    ]);
  }

  const smallRes = await index.search({
    query: '2026年',
    visibleSessionIds: smallVisible,
    limit: 20,
  });
  assert.equal(smallRes.hits.length, 20, '<=200 visible set must not starve on 400-hit session');
  assert.equal(new Set(smallRes.hits.map((h) => h.sessionId)).size, 20);

  // 2. Invisible tenant has 400 newer hits; current tenant has >200 visible sessions
  const invisibleRows = Array.from({ length: 400 }, (_, i) => ({
    messageId: `inv-${i}`,
    role: 'user' as const,
    createdAt: new Date(baseMs + 20_000_000 + i * 1_000).toISOString(),
    content: `不可见租户 2026年 最新消息 #${i}`,
  }));
  await index.upsertSession(
    'invisible-tenant',
    new Date(baseMs + 21_000_000).toISOString(),
    invisibleRows,
  );

  const largeVisible = new Set<string>(smallVisible);
  for (let i = 0; i < 190; i += 1) {
    largeVisible.add(`tenant-idle-${i}`);
  }
  assert.ok(largeVisible.size > 200);

  const largeRes = await index.search({
    query: '2026年',
    visibleSessionIds: largeVisible,
    limit: 20,
  });
  assert.equal(
    largeRes.hits.length,
    20,
    '>200 visible set must recall 20 with zero cross-tenant starvation',
  );
  assert.ok(largeRes.hits.every((h) => h.sessionId !== 'invisible-tenant'));
  assert.equal(new Set(largeRes.hits.map((h) => h.sessionId)).size, 20);

  // 3. P1-2 short-word ("信"): Tenant A writes 4,500 newer rows, Tenant B has 1 older visible session
  await index.upsertSession('tenant-b-short', '2026-12-01T00:00:00Z', [
    {
      messageId: 'tb-1',
      role: 'user',
      createdAt: '2026-12-01T00:00:00Z',
      content: '请给我写一封信',
    },
  ]);
  for (let s = 0; s < 9; s += 1) {
    const bulk = Array.from({ length: 500 }, (_, m) => ({
      messageId: `ta-${s}-${m}`,
      role: 'user' as const,
      createdAt: new Date(Date.parse('2026-12-26T00:00:00Z') + (s * 500 + m) * 1_000).toISOString(),
      content: `租户A大量消息 含信字 ${s}-${m}`,
    }));
    await index.upsertSession(
      `tenant-a-bulk-${s}`,
      new Date(Date.parse('2026-12-26T00:00:00Z') + (s + 1) * 600_000).toISOString(),
      bulk,
    );
  }
  const tenantBShort = await index.search({
    query: '信',
    visibleSessionIds: new Set(['tenant-b-short']),
    limit: 10,
  });
  assert.equal(tenantBShort.hits.length, 1);
  assert.equal(tenantBShort.hits[0]!.sessionId, 'tenant-b-short');
});

test('Scale benchmark: 1,000 sessions x 20 messages (20,000 rows) searches finish in milliseconds with strict dedupe', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-search-scale-'));
  const index = new SqliteSessionSearchIndex(dir);
  t.after(async () => {
    await index.close();
    await rm(dir, { recursive: true, force: true });
  });

  const sessionCount = 1_000;
  const messagesPerSession = 20;
  const visible = new Set<string>();
  const baseMs = Date.parse('2026-12-01T00:00:00Z');

  for (let s = 0; s < sessionCount; s += 1) {
    const sid = `scale-session-${String(s).padStart(4, '0')}`;
    visible.add(sid);
    const updatedAt = new Date(baseMs + s * 60_000).toISOString();
    const rows = Array.from({ length: messagesPerSession }, (_, m) => {
      const createdAt = new Date(baseMs + s * 60_000 + m * 1_000).toISOString();
      let content = `常规技术讨论会话 ${s} 第 ${m} 条记录，覆盖构建部署与架构评审日志。`;
      // Plant 40 sessions containing "2026年" (including multiple hits inside the same session)
      if (s >= 950 && s < 990 && (m === 5 || m === 15)) {
        content = `记录 ${s}-${m}：2026年项目复盘总结与下一年度规划。`;
      }
      // Plant 15 sessions matching multi-word "2026年 一封信" and short word "信"
      if (s >= 985 && (m === 3 || m === 18)) {
        content = `记录 ${s}-${m}：2026年快结束了，希望给我一封信，纪念这一年的成长。`;
      }
      return {
        messageId: `m-${m}`,
        role: (m % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        createdAt,
        content,
      };
    });
    await index.upsertSession(sid, updatedAt, rows);
  }

  assert.equal(await index.countIndexedSessions(visible), sessionCount);

  const measure = async (label: string, query: string, limit = 20) => {
    const t0 = performance.now();
    const res = await index.search({ query, visibleSessionIds: visible, limit });
    const elapsedMs = performance.now() - t0;
    t.diagnostic(`${label} (${query}): ${elapsedMs.toFixed(2)}ms, hits=${res.hits.length}`);
    assert.ok(elapsedMs < 50, `${label} took ${elapsedMs.toFixed(2)}ms (budget < 50ms)`);
    assert.ok(res.hits.length > 0 && res.hits.length <= limit);
    // Strict 1-hit-per-session deduplication
    assert.equal(
      new Set(res.hits.map((h) => h.sessionId)).size,
      res.hits.length,
      `${label} must deduplicate hits per session`,
    );
    return res;
  };

  const trigramRes = await measure('trigram-1000-sessions', '2026年', 20);
  assert.equal(trigramRes.hits.length, 20);

  const multiRes = await measure('multi-word-AND', '2026年 一封信', 20);
  assert.equal(multiRes.hits.length, 15);

  const shortNumRes = await measure('short-word-digits', '26', 20);
  assert.equal(shortNumRes.hits.length, 20);

  const shortZhRes = await measure('short-word-cjk', '信', 20);
  assert.equal(shortZhRes.hits.length, 15);
});

test('Frontend content search threshold, LRU cache, and WeakMap command filtering enforce bounds', () => {
  // Threshold: single ASCII char suppressed; >=2 ASCII or >=1 CJK allowed
  assert.equal(meetsContentSearchThreshold(''), false);
  assert.equal(meetsContentSearchThreshold('   '), false);
  assert.equal(meetsContentSearchThreshold('a'), false);
  assert.equal(meetsContentSearchThreshold(' 2 '), false);
  assert.equal(meetsContentSearchThreshold('ab'), true);
  assert.equal(meetsContentSearchThreshold('26'), true);
  assert.equal(meetsContentSearchThreshold('信'), true);
  assert.equal(meetsContentSearchThreshold('2026年'), true);

  // LRU cache eviction + TTL expiration
  let clock = 1_000;
  const cache = createContentSearchLruCache<string>(2, 500, () => clock);
  cache.set('k1', 'v1');
  cache.set('k2', 'v2');
  assert.equal(cache.get('k1'), 'v1'); // refreshes k1, making k2 oldest
  cache.set('k3', 'v3');
  assert.equal(cache.get('k2'), undefined);
  assert.equal(cache.get('k1'), 'v1');
  assert.equal(cache.get('k3'), 'v3');
  clock += 600;
  assert.equal(cache.get('k1'), undefined);

  // Sidebar command filtering caps DOM output cleanly
  const manyCommands = Array.from({ length: 120 }, (_, i) => ({
    key: `host:cmd-${i}`,
    id: `cmd-${i}`,
    pluginId: 'host',
    title: `Open Workspace Item ${i}`,
    run() {},
  }));
  const matched = filterSidebarSearchCommands(manyCommands, 'workspace');
  assert.equal(matched.length, 20);
});

test('True incremental diff upsert preserves rowids, updates session_updated_at_ms without rewriting FTS5, and passes FTS5 integrity-check', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-search-diff-'));
  const index = new SqliteSessionSearchIndex(dir);
  t.after(async () => {
    await index.close();
    await rm(dir, { recursive: true, force: true });
  });

  const t1 = '2026-12-26T10:00:00Z';
  const t2 = '2026-12-26T11:00:00Z';
  const t3 = '2026-12-26T12:00:00Z';
  const initialRows = Array.from({ length: 100 }, (_, i) => ({
    messageId: `msg-${i}`,
    role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    createdAt: new Date(Date.parse(t1) - (100 - i) * 1_000).toISOString(),
    content: `增量基线消息 #${i} unique-token-${i}`,
  }));
  assert.equal(await index.upsertSession('s-inc', t1, initialRows), true);

  const inspectDb = new DatabaseSync(join(dir, 'search.sqlite'));
  t.after(() => {
    if (inspectDb.isOpen) inspectDb.close();
  });

  const beforeMap = new Map<string, number>();
  for (const row of inspectDb
    .prepare('SELECT rowid, message_id FROM search_messages WHERE session_id = ?')
    .all('s-inc') as Array<{ rowid: number; message_id: string }>) {
    beforeMap.set(row.message_id, Number(row.rowid));
  }
  assert.equal(beforeMap.size, 100);

  // Append 1 new message at newer updatedAt: all 100 unchanged rows must keep exact rowids & update session_updated_at_ms
  const withAppended = [
    ...initialRows,
    {
      messageId: 'msg-100',
      role: 'user' as const,
      createdAt: t2,
      content: '全新追加第101条消息 appended-sentinel-101',
    },
  ];
  assert.equal(await index.upsertSession('s-inc', t2, withAppended), true);

  const afterRows = inspectDb
    .prepare('SELECT rowid, message_id FROM search_messages WHERE session_id = ?')
    .all('s-inc') as Array<{
    rowid: number;
    message_id: string;
  }>;
  assert.equal(afterRows.length, 101);
  const expectedT2Ms = Date.parse(t2);
  const sessionMetaAfter = inspectDb
    .prepare('SELECT session_updated_at_ms FROM indexed_sessions WHERE session_id = ?')
    .get('s-inc') as { session_updated_at_ms: number } | undefined;
  assert.equal(Number(sessionMetaAfter?.session_updated_at_ms), expectedT2Ms);
  for (const row of afterRows) {
    if (row.message_id !== 'msg-100') {
      assert.equal(
        Number(row.rowid),
        beforeMap.get(row.message_id),
        `unchanged message ${row.message_id} must keep original rowid`,
      );
    }
  }

  // Edit msg-50 content and drop msg-0: remaining 99 rows keep rowids, msg-50 keeps rowid with updated FTS5
  const editedAndTrimmed = withAppended
    .slice(1)
    .map((m) =>
      m.messageId === 'msg-50' ? { ...m, content: '已原地修改的五十号消息 edited-marker-50' } : m,
    );
  assert.equal(await index.upsertSession('s-inc', t3, editedAndTrimmed), true);

  const afterEditRows = inspectDb
    .prepare('SELECT rowid, message_id FROM search_messages WHERE session_id = ?')
    .all('s-inc') as Array<{ rowid: number; message_id: string }>;
  assert.equal(afterEditRows.length, 100);
  assert.ok(!afterEditRows.some((r) => r.message_id === 'msg-0'));
  const msg50Row = afterEditRows.find((r) => r.message_id === 'msg-50');
  assert.equal(Number(msg50Row?.rowid), beforeMap.get('msg-50'));

  // FTS5 integrity-check and search verification (old, edited, new, and removed)
  inspectDb.exec(
    "INSERT INTO search_messages_fts(search_messages_fts) VALUES ('integrity-check');",
  );
  const visible = new Set(['s-inc']);
  assert.equal(
    (await index.search({ query: 'appended-sentinel-101', visibleSessionIds: visible, limit: 5 }))
      .hits.length,
    1,
  );
  assert.equal(
    (await index.search({ query: 'unique-token-42', visibleSessionIds: visible, limit: 5 })).hits
      .length,
    1,
  );
  assert.equal(
    (await index.search({ query: 'edited-marker-50', visibleSessionIds: visible, limit: 5 })).hits
      .length,
    1,
  );
  assert.equal(
    (await index.search({ query: 'unique-token-50', visibleSessionIds: visible, limit: 5 })).hits
      .length,
    0,
  );
  assert.equal(
    (await index.search({ query: 'unique-token-0', visibleSessionIds: visible, limit: 5 })).hits
      .length,
    0,
  );
});

test('Head+Tail 600-message session keeps earliest 5 user prompts and newest messages searchable in SQLite', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-search-head-tail-'));
  const index = new SqliteSessionSearchIndex(dir);
  t.after(async () => {
    await index.close();
    await rm(dir, { recursive: true, force: true });
  });

  const messages: Message[] = Array.from({ length: 600 }, (_, i) => ({
    id: `ht-${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text:
      i === 0
        ? '开场核心目标 initial-kickoff-alpha'
        : i === 8
          ? '第五条用户需求 fifth-user-goal-omega'
          : i === 599
            ? '最新一条收尾回复 latest-closing-zeta'
            : `普通过程消息 #${i}`,
    at: new Date(Date.parse('2026-12-26T00:00:00Z') + i * 1_000).toISOString(),
  }));
  const rows = extractSearchableMessages(makeDetail('s-ht', messages, '2026-12-26T10:00:00Z'));
  assert.equal(rows.length, SESSION_SEARCH_MAX_MESSAGES_PER_SESSION);
  await index.upsertSession('s-ht', '2026-12-26T10:00:00Z', rows);

  const visible = new Set(['s-ht']);
  for (const needle of ['initial-kickoff-alpha', 'fifth-user-goal-omega', 'latest-closing-zeta']) {
    const res = await index.search({ query: needle, visibleSessionIds: visible, limit: 5 });
    assert.equal(res.hits.length, 1, `expected Head+Tail to retain ${needle}`);
  }
});

test('Schema v1 -> v2 auto-rebuild compacts legacy search.sqlite, installs AFTER UPDATE OF content trigger, and passes integrity checks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-search-v1-upgrade-'));
  const dbPath = join(dir, 'search.sqlite');
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // Construct legacy v1 database (no search_meta, old AFTER UPDATE trigger, large payload)
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE indexed_sessions (
      session_id TEXT PRIMARY KEY,
      session_updated_at TEXT NOT NULL,
      message_count INTEGER NOT NULL,
      indexed_at TEXT NOT NULL
    );
    CREATE TABLE search_messages (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
      created_at TEXT NOT NULL,
      session_updated_at_ms INTEGER NOT NULL DEFAULT 0,
      content TEXT NOT NULL,
      UNIQUE(session_id, message_id)
    );
    CREATE VIRTUAL TABLE search_messages_fts USING fts5(
      content,
      content='search_messages',
      content_rowid='rowid',
      tokenize='trigram'
    );
    CREATE TRIGGER search_messages_ai AFTER INSERT ON search_messages BEGIN
      INSERT INTO search_messages_fts(rowid, content) VALUES (new.rowid, new.content);
    END;
    CREATE TRIGGER search_messages_ad AFTER DELETE ON search_messages BEGIN
      INSERT INTO search_messages_fts(search_messages_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
    END;
    CREATE TRIGGER search_messages_au AFTER UPDATE ON search_messages BEGIN
      INSERT INTO search_messages_fts(search_messages_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
      INSERT INTO search_messages_fts(rowid, content) VALUES (new.rowid, new.content);
    END;
  `);
  const insertLegacy = legacy.prepare(
    'INSERT INTO search_messages (session_id, message_id, role, created_at, session_updated_at_ms, content) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (let i = 0; i < 40; i += 1) {
    insertLegacy.run(
      'legacy-s1',
      `lm-${i}`,
      'assistant',
      '2026-12-25T00:00:00Z',
      Date.parse('2026-12-25T00:00:00Z'),
      `legacy-bloated-entry-${i} ` + 'abcdefghij0123456789 '.repeat(600),
    );
  }
  legacy
    .prepare(
      'INSERT INTO indexed_sessions (session_id, session_updated_at, message_count, indexed_at) VALUES (?, ?, ?, ?)',
    )
    .run('legacy-s1', '2026-12-25T00:00:00Z', 40, '2026-12-25T00:00:00Z');
  legacy.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  legacy.close();
  const sizeBefore = (await stat(dbPath)).size;
  assert.ok(sizeBefore > 256 * 1024, `expected bloated v1 DB > 256KB, got ${sizeBefore}`);

  // Opening with new SqliteSessionSearchIndex upgrades to v2 and compacts cleanly
  const upgraded = new SqliteSessionSearchIndex(dir);
  t.after(async () => {
    await upgraded.close();
  });
  assert.equal(await upgraded.getIndexedUpdatedAt('legacy-s1'), undefined);
  await upgraded.close();

  const sizeAfter = (await stat(dbPath)).size;
  assert.ok(
    sizeAfter < sizeBefore / 4,
    `expected v2 compacted DB (${sizeAfter}B) << v1 DB (${sizeBefore}B)`,
  );

  const verify = new DatabaseSync(dbPath);
  t.after(() => {
    if (verify.isOpen) verify.close();
  });
  const version = verify
    .prepare("SELECT value FROM search_meta WHERE key = 'schema_version'")
    .get() as { value?: string } | undefined;
  assert.equal(version?.value, '3');
  const trigger = verify
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'search_messages_au'")
    .get() as { sql?: string } | undefined;
  assert.match(trigger?.sql ?? '', /AFTER UPDATE OF content ON search_messages/i);
  assert.match(trigger?.sql ?? '', /WHEN old\.content != new\.content/i);
  const integrity = verify.prepare('PRAGMA integrity_check').get() as {
    integrity_check?: string;
  };
  assert.equal(integrity.integrity_check, 'ok');
  verify.exec("INSERT INTO search_messages_fts(search_messages_fts) VALUES ('integrity-check');");
});

test('Bounded backfill passes recentTurns=200, only subscribes to turn.completed, skips windowed re-reads, and truncates WAL', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-search-bounded-backfill-'));
  const readLog: Array<{ id: string; options?: AdapterDetailReadOptions }> = [];
  const sessionsByNative = new Map<string, { meta: NativeSession; messages: Message[] }>();
  for (let i = 0; i < 55; i += 1) {
    const id = `sess-${String(i).padStart(2, '0')}`;
    sessionsByNative.set(id, {
      meta: {
        nativeId: id,
        cwd: dir,
        title: `Session ${i}`,
        updatedAt: new Date(Date.parse('2026-12-26T00:00:00Z') + i * 60_000).toISOString(),
      },
      messages: [
        {
          id: `m-${i}-1`,
          role: 'user',
          text: `回填会话 #${i} bounded-backfill-needle-${i}`,
          at: new Date(Date.parse('2026-12-26T00:00:00Z') + i * 60_000).toISOString(),
        },
      ],
    });
  }

  const adapter: Adapter = {
    agent: 'claude',
    list: async () => [...sessionsByNative.values()].map((s) => s.meta),
    lookup: async (id) => sessionsByNative.get(id)!.meta,
    read: async (id, options) => {
      readLog.push({ id, options });
      const entry = sessionsByNative.get(id)!;
      return { session: entry.meta, access: { mode: 'reply' }, messages: [...entry.messages] };
    },
    send: async (id) => ({ nativeId: id }),
  };

  const service = new PierService([{ adapter, source: dir }], () => true);
  const rawEvents = new EventStore(dir);
  const events = asEventStorage(rawEvents);
  const shutdown = new AbortController();
  const directory = new SessionDirectory(events, service, shutdown.signal);
  const storage = new SqliteSessionSearchIndex(dir);
  const checkpoints: SessionSearchCheckpointMode[] = [];
  const origCheckpoint = storage.checkpoint.bind(storage);
  storage.checkpoint = async (mode: SessionSearchCheckpointMode = 'passive') => {
    checkpoints.push(mode);
    await origCheckpoint(mode);
  };

  const listeners = new Set<EventStoreListener>();
  const observableEvents: EventStorage = {
    ...events,
    subscribe(listener) {
      listeners.add(listener);
      const unsub = events.subscribe(listener);
      return () => {
        listeners.delete(listener);
        unsub();
      };
    },
  };
  const emitEvent = (type: string, sessionId: string) => {
    for (const listener of listeners) {
      listener({
        cwd: dir,
        event: {
          seq: 1,
          epoch: events.epoch,
          at: '2026-12-27T01:00:00Z',
          type: type as never,
          sessionId,
        } as unknown as Parameters<EventStoreListener>[0]['event'],
      });
    }
  };

  const coordinator = createSessionSearchCoordinator({
    storage,
    ownsStorage: true,
    service,
    directory,
    events: observableEvents,
    initialDelayMs: null,
    debounceMs: 15,
    yieldMs: 0,
    searchPriorityWindowMs: 0,
  });

  t.after(async () => {
    shutdown.abort();
    await coordinator.close();
    await events.close();
    await rm(dir, { recursive: true, force: true });
  });

  const localList = await service.list();
  await events.catalog(localList, () => true, ['claude']);

  const stats = await coordinator.backfillOnce();
  assert.deepEqual(stats, { indexed: 55, skipped: 0, failed: 0 });
  assert.equal(readLog.length, 55);
  assert.ok(
    readLog.every(
      (entry) =>
        entry.options?.recentTurns === 200 &&
        entry.options?.toolBodies === 'on-demand' &&
        entry.options?.bypassCache === true &&
        entry.options?.proseOnly === true,
    ),
    'every backfill read must pass { recentTurns: 200, toolBodies: "on-demand", bypassCache: true, proseOnly: true }',
  );
  // 50th session triggers passive checkpoint; finally triggers truncate checkpoint
  assert.deepEqual(checkpoints, ['passive', 'truncate']);

  // WAL file must be truncated to 0 bytes (or absent) after truncate checkpoint
  const walPath = join(dir, 'search.sqlite-wal');
  const walSize = existsSync(walPath) ? (await stat(walPath)).size : 0;
  assert.equal(walSize, 0, `expected WAL to be truncated to 0 bytes, got ${walSize}`);

  // observeDetail on an already-indexed windowed local session must NOT trigger another service.read
  const targetSession = localList.sessions[0]!;
  readLog.length = 0;
  coordinator.observeDetail({
    acceptsImages: false,
    access: { mode: 'reply' },
    history: { before: 'cursor-older' },
    session: targetSession,
    messages: [{ id: 'partial-only', role: 'user', text: 'partial tail' }],
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(readLog.length, 0, 'windowed observeDetail for cached session must not re-read');

  // Event subscription ignores noisy streaming events and ONLY reacts to turn.completed
  coordinator.start();
  const targetNative = sessionsByNative.get(targetSession.nativeId)!;
  targetNative.meta.updatedAt = '2026-12-27T01:00:00Z';
  targetNative.messages.push({
    id: 'streaming-new-1',
    role: 'assistant',
    text: '流式增量事件验证 turn-completed-only-marker',
    at: '2026-12-27T01:00:00Z',
  });
  for (const noisyType of [
    'item.completed',
    'message.added',
    'message.completed',
    'message.updated',
    'transcript.changed',
  ] as const) {
    emitEvent(noisyType, targetSession.id);
  }
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(readLog.length, 0, 'noisy mid-turn events must not trigger re-indexing');

  emitEvent('turn.completed', targetSession.id);
  for (let i = 0; i < 30 && readLog.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(readLog.length, 1);
  assert.deepEqual(readLog[0]?.options, {
    recentTurns: 200,
    toolBodies: 'on-demand',
    bypassCache: false,
    proseOnly: true,
  });
  const visibleMap = new Map(localList.sessions.map((s) => [s.id, s]));
  const foundAfterTurn = await coordinator.search({
    query: 'turn-completed-only-marker',
    visibleSessions: visibleMap,
    limit: 5,
  });
  assert.equal(foundAfterTurn.contentMatches.length, 1);

  // P0-1: Also react to turn.failed, turn.interrupted, session.discovered, session.updated
  for (const [idx, validType] of (
    ['turn.failed', 'turn.interrupted', 'session.discovered', 'session.updated'] as const
  ).entries()) {
    readLog.length = 0;
    const ts = new Date(Date.parse('2026-12-27T02:00:00Z') + idx * 60_000).toISOString();
    targetNative.meta.updatedAt = ts;
    targetNative.messages.push({
      id: `evt-msg-${idx}`,
      role: 'user',
      text: `event-closure-${validType}-${idx}`,
      at: ts,
    });
    emitEvent(validType, targetSession.id);
    for (let w = 0; w < 30 && readLog.length === 0; w += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(readLog.length, 1, `event ${validType} must trigger debounced re-index`);
  }

  // P0-1: observeDetail with windowed local detail whose updatedAt advanced must schedule re-index without overwriting full index
  readLog.length = 0;
  const advancedTs = '2026-12-27T05:00:00Z';
  targetNative.meta.updatedAt = advancedTs;
  targetNative.messages.push({
    id: 'advanced-turn-msg',
    role: 'user',
    text: 'windowed-advanced-updatedAt-indexed',
    at: advancedTs,
  });
  coordinator.observeDetail({
    acceptsImages: false,
    access: { mode: 'reply' },
    history: { before: 'cursor-older' },
    session: { ...targetSession, updatedAt: advancedTs },
    messages: [{ id: 'ui-tail-only', role: 'user', text: 'tiny ui window' }],
  });
  for (let w = 0; w < 30 && readLog.length === 0; w += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(
    readLog.length,
    1,
    'windowed observeDetail with advanced updatedAt must trigger bounded re-index',
  );
  const foundAdvanced = await coordinator.search({
    query: 'windowed-advanced-updatedAt-indexed',
    visibleSessions: visibleMap,
    limit: 5,
  });
  assert.equal(foundAdvanced.contentMatches.length, 1);

  // P1-2: Deletion-only backfill must still run checkpoint('truncate')
  checkpoints.length = 0;
  sessionsByNative.delete(targetSession.nativeId);
  await events.catalog(await service.list(), () => true, ['claude']);
  const deleteOnlyStats = await coordinator.backfillOnce();
  assert.equal(deleteOnlyStats.indexed, 0);
  assert.deepEqual(checkpoints, ['truncate']);
  const walSizeAfterDel = existsSync(walPath) ? (await stat(walPath)).size : 0;
  assert.equal(walSizeAfterDel, 0);
});

test('P0-2 sliding window (history.before) preserves earliest 5 user prompts & rowids across bounded backfill', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-search-sliding-head-'));
  const baseMs = Date.parse('2026-12-26T00:00:00Z');
  const buildTurnMessages = (startTurn: number, endTurn: number): Message[] => {
    const out: Message[] = [];
    for (let turn = startTurn; turn <= endTurn; turn += 1) {
      out.push({
        id: `u-${String(turn).padStart(3, '0')}`,
        role: 'user',
        text:
          turn <= 5 ? `opening-prompt-turn-${String(turn).padStart(3, '0')}` : `user-turn-${turn}`,
        at: new Date(baseMs + turn * 2_000).toISOString(),
      });
      out.push({
        id: `a-${String(turn).padStart(3, '0')}`,
        role: 'assistant',
        text: `assistant-reply-turn-${turn}`,
        at: new Date(baseMs + turn * 2_000 + 1_000).toISOString(),
      });
    }
    return out;
  };

  let currentTurnCount = 200;
  let currentUpdatedAt = '2026-12-26T10:00:00Z';
  const adapter: Adapter = {
    agent: 'claude',
    list: async () => [
      { nativeId: 'long-s1', cwd: dir, title: 'Long Session', updatedAt: currentUpdatedAt },
    ],
    lookup: async () => ({
      nativeId: 'long-s1',
      cwd: dir,
      title: 'Long Session',
      updatedAt: currentUpdatedAt,
    }),
    read: async (_id, options) => {
      const limit = options?.recentTurns ?? currentTurnCount;
      const startTurn = Math.max(1, currentTurnCount - limit + 1);
      return {
        session: {
          nativeId: 'long-s1',
          cwd: dir,
          title: 'Long Session',
          updatedAt: currentUpdatedAt,
        },
        access: { mode: 'reply' },
        messages: buildTurnMessages(startTurn, currentTurnCount),
        ...(startTurn > 1 ? { history: { before: `cursor-before-${startTurn}` } } : {}),
      };
    },
    send: async (id) => ({ nativeId: id }),
  };

  const service = new PierService([{ adapter, source: dir }], () => true);
  const rawEvents = new EventStore(dir);
  const events = asEventStorage(rawEvents);
  const shutdown = new AbortController();
  const directory = new SessionDirectory(events, service, shutdown.signal);
  const storage = new SqliteSessionSearchIndex(dir);
  const coordinator = createSessionSearchCoordinator({
    storage,
    ownsStorage: true,
    service,
    directory,
    events,
    initialDelayMs: null,
    debounceMs: 10,
    yieldMs: 0,
  });

  t.after(async () => {
    shutdown.abort();
    await coordinator.close();
    await events.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Pass 1: Turns 1..200 (full history, no history.before)
  const list1 = await service.list();
  await events.catalog(list1, () => true, ['claude']);
  const sid = list1.sessions[0]!.id;
  assert.deepEqual(await coordinator.backfillOnce(), { indexed: 1, skipped: 0, failed: 0 });

  const inspectDb = new DatabaseSync(join(dir, 'search.sqlite'));
  t.after(() => {
    if (inspectDb.isOpen) inspectDb.close();
  });
  const headRowIdsBefore = new Map<string, number>();
  for (const row of inspectDb
    .prepare(
      `SELECT rowid, message_id FROM search_messages
       WHERE session_id = ? AND message_id IN ('u-001','u-002','u-003','u-004','u-005')`,
    )
    .all(sid) as Array<{ rowid: number; message_id: string }>) {
    headRowIdsBefore.set(row.message_id, Number(row.rowid));
  }
  assert.equal(headRowIdsBefore.size, 5);

  // Pass 2: Advance to Turn 201 (windowed Turns 2..201 with history.before)
  currentTurnCount = 201;
  currentUpdatedAt = '2026-12-26T11:00:00Z';
  await events.catalog(await service.list(), () => true, ['claude']);
  assert.deepEqual(await coordinator.backfillOnce(), { indexed: 1, skipped: 0, failed: 0 });

  // Pass 3: Advance to Turn 210 (windowed Turns 11..210 with history.before; u-001..u-005 all outside window)
  currentTurnCount = 210;
  currentUpdatedAt = '2026-12-26T12:00:00Z';
  await events.catalog(await service.list(), () => true, ['claude']);
  assert.deepEqual(await coordinator.backfillOnce(), { indexed: 1, skipped: 0, failed: 0 });

  const totalCountRow = inspectDb
    .prepare('SELECT COUNT(*) AS cnt FROM search_messages WHERE session_id = ?')
    .get(sid) as { cnt: number };
  assert.equal(Number(totalCountRow.cnt), SESSION_SEARCH_MAX_MESSAGES_PER_SESSION);

  const expectedUpdatedMs = Date.parse(currentUpdatedAt);
  const sessionRow = inspectDb
    .prepare('SELECT session_updated_at_ms FROM indexed_sessions WHERE session_id = ?')
    .get(sid) as { session_updated_at_ms: number } | undefined;
  assert.equal(Number(sessionRow?.session_updated_at_ms), expectedUpdatedMs);
  for (const [messageId, prevRowId] of headRowIdsBefore) {
    const row = inspectDb
      .prepare('SELECT rowid FROM search_messages WHERE session_id = ? AND message_id = ?')
      .get(sid, messageId) as { rowid: number } | undefined;
    assert.ok(row, `preserved head prompt ${messageId} must remain in search_messages`);
    assert.equal(
      Number(row.rowid),
      prevRowId,
      `preserved head prompt ${messageId} must keep rowid`,
    );
  }

  inspectDb.exec(
    "INSERT INTO search_messages_fts(search_messages_fts) VALUES ('integrity-check');",
  );
  const visible = new Set([sid]);
  for (const needle of ['opening-prompt-turn-001', 'opening-prompt-turn-005', 'user-turn-210']) {
    assert.equal(
      (await storage.search({ query: needle, visibleSessionIds: visible, limit: 5 })).hits.length,
      1,
      `expected ${needle} to remain searchable after sliding window`,
    );
  }
});

test('P1-1 fresh v2 DB enables auto_vacuum=INCREMENTAL (2) and P1-3 recovers 2-pending-vacuum without data loss', async (t) => {
  // P1-1: brand-new v2 database
  const freshDir = await mkdtemp(join(tmpdir(), 'pier-search-fresh-av-'));
  t.after(async () => {
    await rm(freshDir, { recursive: true, force: true });
  });
  const fresh = new SqliteSessionSearchIndex(freshDir);
  await fresh.close();
  const checkFresh = new DatabaseSync(join(freshDir, 'search.sqlite'));
  t.after(() => {
    if (checkFresh.isOpen) checkFresh.close();
  });
  const avRow = checkFresh.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number };
  assert.equal(
    Number(avRow.auto_vacuum),
    2,
    'fresh v2 database must have PRAGMA auto_vacuum = 2 (INCREMENTAL)',
  );

  // P1-3: simulate interrupted Phase 2 (schema_version='3-pending-vacuum', auto_vacuum=0, existing v3 data)
  const pendingDir = await mkdtemp(join(tmpdir(), 'pier-search-pending-vac-'));
  t.after(async () => {
    await rm(pendingDir, { recursive: true, force: true });
  });
  const dbPath = join(pendingDir, 'search.sqlite');
  const interrupted = new DatabaseSync(dbPath);
  interrupted.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE search_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE indexed_sessions (
      session_id TEXT PRIMARY KEY,
      session_updated_at TEXT NOT NULL,
      session_updated_at_ms INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL,
      content_fingerprint TEXT NOT NULL DEFAULT '',
      index_version INTEGER NOT NULL DEFAULT 0,
      indexed_at TEXT NOT NULL
    );
    CREATE TABLE search_messages (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
      created_at TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL DEFAULT 0,
      message_seq INTEGER NOT NULL DEFAULT 0,
      content TEXT NOT NULL,
      UNIQUE(session_id, message_id)
    );
    CREATE VIRTUAL TABLE search_messages_fts USING fts5(
      content,
      content='search_messages',
      content_rowid='rowid',
      tokenize='trigram'
    );
    CREATE TRIGGER search_messages_ai AFTER INSERT ON search_messages BEGIN
      INSERT INTO search_messages_fts(rowid, content) VALUES (new.rowid, new.content);
    END;
    CREATE TRIGGER search_messages_ad AFTER DELETE ON search_messages BEGIN
      INSERT INTO search_messages_fts(search_messages_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
    END;
    CREATE TRIGGER search_messages_au
    AFTER UPDATE OF content ON search_messages
    WHEN old.content != new.content
    BEGIN
      INSERT INTO search_messages_fts(search_messages_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
      INSERT INTO search_messages_fts(rowid, content) VALUES (new.rowid, new.content);
    END;
    INSERT INTO search_meta (key, value) VALUES ('schema_version', '3-pending-vacuum');
    INSERT INTO indexed_sessions
      (session_id, session_updated_at, session_updated_at_ms, message_count, content_fingerprint, index_version, indexed_at)
      VALUES ('keep-s1', '2026-12-26T10:00:00Z', 1798279200000, 1, 'fp-1', 1, '2026-12-26T10:00:00Z');
    INSERT INTO search_messages
      (session_id, message_id, role, created_at, created_at_ms, message_seq, content)
      VALUES ('keep-s1', 'km-1', 'user', '2026-12-26T10:00:00Z', 1798279200000, 0, 'survives-pending-vacuum-recovery');
  `);
  const beforeAv = interrupted.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number };
  assert.equal(Number(beforeAv.auto_vacuum), 0);
  interrupted.close();

  const recovered = new SqliteSessionSearchIndex(pendingDir);
  t.after(async () => {
    await recovered.close();
  });
  assert.equal(await recovered.getIndexedUpdatedAt('keep-s1'), '2026-12-26T10:00:00Z');
  const recoveredHits = await recovered.search({
    query: 'survives-pending-vacuum-recovery',
    visibleSessionIds: new Set(['keep-s1']),
    limit: 5,
  });
  assert.equal(recoveredHits.hits.length, 1);
  await recovered.close();

  const verifyRecovered = new DatabaseSync(dbPath);
  t.after(() => {
    if (verifyRecovered.isOpen) verifyRecovered.close();
  });
  const verRow = verifyRecovered
    .prepare("SELECT value FROM search_meta WHERE key = 'schema_version'")
    .get() as { value?: string } | undefined;
  assert.equal(verRow?.value, '3');
  const afterAv = verifyRecovered.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number };
  assert.equal(Number(afterAv.auto_vacuum), 2);
  verifyRecovered.exec(
    "INSERT INTO search_messages_fts(search_messages_fts) VALUES ('integrity-check');",
  );
});

test('P2-3 long-running incremental writes trigger passive checkpoint every 50 writes and truncate every 200 writes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-search-inc-maint-'));
  const adapter: Adapter = {
    agent: 'claude',
    list: async () => [],
    lookup: async (id) => ({
      nativeId: id,
      cwd: dir,
      title: id,
      updatedAt: '2026-12-26T00:00:00Z',
    }),
    read: async (id) => ({
      session: { nativeId: id, cwd: dir, title: id, updatedAt: '2026-12-26T00:00:00Z' },
      access: { mode: 'reply' },
      messages: [],
    }),
    send: async (id) => ({ nativeId: id }),
  };
  const service = new PierService([{ adapter, source: dir }], () => true);
  const rawEvents = new EventStore(dir);
  const events = asEventStorage(rawEvents);
  const shutdown = new AbortController();
  const directory = new SessionDirectory(events, service, shutdown.signal);
  const storage = new SqliteSessionSearchIndex(dir);
  const checkpoints: SessionSearchCheckpointMode[] = [];
  const origCheckpoint = storage.checkpoint.bind(storage);
  storage.checkpoint = async (mode: SessionSearchCheckpointMode = 'passive') => {
    checkpoints.push(mode);
    await origCheckpoint(mode);
  };
  const coordinator = createSessionSearchCoordinator({
    storage,
    ownsStorage: true,
    service,
    directory,
    events,
    initialDelayMs: null,
    debounceMs: 10,
    yieldMs: 0,
  });
  t.after(async () => {
    shutdown.abort();
    await coordinator.close();
    await events.close();
    await rm(dir, { recursive: true, force: true });
  });

  const baseMs = Date.parse('2026-12-26T00:00:00Z');
  const allIds = new Set<string>();
  for (let i = 1; i <= 200; i += 1) {
    const sid = `s-inc-${i}`;
    allIds.add(sid);
    const ts = new Date(baseMs + i * 1_000).toISOString();
    coordinator.observeDetail(
      makeDetail(
        sid,
        [{ id: `m-${i}`, role: 'user', text: `daily-incremental-msg-${i}`, at: ts }],
        ts,
      ),
    );
  }
  for (let w = 0; w < 100; w += 1) {
    if ((await storage.countIndexedSessions(allIds)) === 200 && checkpoints.length >= 4) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.deepEqual(checkpoints, ['passive', 'passive', 'passive', 'truncate']);
  await coordinator.close();
});
