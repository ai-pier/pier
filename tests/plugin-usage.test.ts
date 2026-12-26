import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { context as esbuildContext } from 'esbuild';
import { chromium } from 'playwright';
import { pickPierSelectOption } from './helpers/pier-select.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import type { PierPluginDeviceInfo, PierPluginServerHost } from '../packages/core/src/plugin.ts';
import { createPierHub, remoteSession, type HubAuthPolicy } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { connection } from '../apps/daemon/src/device-wire.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { loadServerPlugins } from '../apps/daemon/src/plugins.ts';
import {
  createUsagePlugin,
  normalizeCanonicalModel,
  parseAgyFileIncremental,
  parseClaudeFileIncremental,
  parseCodexFileIncremental,
  ProjectKeyResolver,
  readAgyConversationMetadata,
  resolveChannel,
  sanitizeGitRemoteUrl,
  startOfLocalDayMs,
  UsageClient,
  UsageStore,
  type UsageCallRecord,
  type UsageNodeDeltaResponse,
  type UsageNodeStatusResponse,
} from '../plugins/usage/src/index.ts';

const run = promisify(execFile);
const cli = resolve('apps/daemon/src/cli.ts');
const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const WsClient = daemonRequire('ws') as new (
  address: string,
  options?: { headers?: Record<string, string> },
) => {
  terminate(): void;
  close(): void;
  once(event: string, listener: (...args: any[]) => void): unknown;
};

function createStaticAdapter(
  agent: string,
  sessions: NativeSession[],
  providers?: Map<string, string>,
): Adapter {
  const byId = new Map(sessions.map((s) => [s.nativeId, s]));
  return {
    agent,
    sessionProvider(nativeId) {
      return providers?.get(nativeId);
    },
    async list() {
      return sessions;
    },
    async lookup(nativeId) {
      const found = byId.get(nativeId);
      if (!found) throw new Error('Not found: ' + nativeId);
      return found;
    },
    async read(nativeId) {
      const session = await this.lookup(nativeId);
      return {
        session,
        access: { mode: 'reply' },
        messages: [
          { id: 'm1', turnId: 't1', role: 'user', text: 'Analyze architecture' },
          { id: 'm2', turnId: 't1', role: 'assistant', text: 'Completed analysis.' },
        ],
      };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };
}

test('Core remains 100% decoupled from usage analytics domain terms', async () => {
  const roots = [
    'packages/core/src',
    'packages/sdk/src',
    'packages/hub/src',
    'apps/daemon/src',
    'apps/web/src',
    'packages/react/src',
    'packages/vue/src',
  ];
  const forbidden =
    /\b(?:plugin-usage|usage_summary|usage_timeseries|usage_observability|usage_session|usage_calls|usage_rollups|scan_watermarks|token_usage|cost_usd|pricing)\b/i;
  for (const dir of roots) {
    for (const file of await readdir(dir, { recursive: true })) {
      if (!/\.(ts|tsx|css)$/.test(file) || file.startsWith('docs-site/')) continue;
      const fullPath = join(dir, file);
      const source = await readFile(fullPath, 'utf8');
      const lines = source.split('\n').filter((line) => forbidden.test(line));
      if (dir === 'apps/daemon/src' && file === 'bundled-plugins.ts') {
        assert.deepEqual(
          lines.map((line) => line.trim()),
          ["usage: '@ai-pier/plugin-usage',"],
        );
      } else {
        assert.equal(lines.length, 0, `Core domain leakage in ${fullPath}: ${lines.join(' | ')}`);
      }
    }
  }
});

test('3 empirical parsers handle Claude split writes, Codex forks/clamp/fallback, Agy checkpoints/subagents, truncation & >16MB lines', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-usage-parsers-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const repoDir = join(root, 'repo-demo');
  await mkdir(join(repoDir, '.git'), { recursive: true });
  await writeFile(
    join(repoDir, '.git/config'),
    '[remote "origin"]\n\turl = https://user:secret_pat@github.com/ai-pier/pier.git\n',
  );
  const projectResolver = new ProjectKeyResolver();
  assert.equal(projectResolver.resolve(repoDir), 'github.com/ai-pier/pier');
  assert.equal(
    sanitizeGitRemoteUrl('git@github.com:ai-pier/runtime-extensions.git'),
    'github.com/ai-pier/runtime-extensions',
  );

  // Model canonicalization & channel attribution priority
  assert.deepEqual(normalizeCanonicalModel('anthropic/claude-sonnet-4-5-20250929'), {
    rawModel: 'anthropic/claude-sonnet-4-5-20250929',
    canonicalModel: 'claude-sonnet-4-5',
  });
  const providersById = new Map([
    [
      'acme-gw',
      {
        id: 'acme-gw',
        label: 'Acme Relay',
        mode: 'proxy' as const,
        source: 'custom' as const,
        wireApi: 'anthropic-messages' as const,
        baseUrl: 'https://relay.example.com:8443/v1/messages?foo=bar',
        hasCredentials: true,
      },
    ],
    [
      'codex-ext',
      {
        id: 'codex-ext',
        label: 'Codex Extension GW',
        mode: 'proxy' as const,
        source: 'extension' as const,
        wireApi: 'openai-responses' as const,
        baseUrl: 'https://gw.example.org/responses',
        hasCredentials: true,
      },
    ],
  ]);

  assert.deepEqual(
    resolveChannel({
      runtime: 'claude',
      rawModel: 'deepseek-r1',
      canonicalModel: 'deepseek-r1',
      providersById,
    }),
    { channelId: 'external:inferred', channelKind: 'inferred' },
  );

  // --- 1. Claude Parser ---
  const claudeRoot = join(root, 'claude');
  const claudeMainFile = join(claudeRoot, 'projects/p1/sess-claude-1.jsonl');
  const claudeSubFile = join(claudeRoot, 'projects/p1/sess-claude-1/subagents/agent-sub1.jsonl');
  await mkdir(join(claudeRoot, 'projects/p1/sess-claude-1/subagents'), { recursive: true });

  const ts1 = new Date().toISOString();
  const claudeLines = [
    // Split write part 1 (partial output)
    JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-claude-1',
      cwd: repoDir,
      timestamp: ts1,
      message: {
        id: 'msg_split_01',
        model: 'claude-sonnet-4-5-20250929',
        usage: {
          input_tokens: 1200,
          output_tokens: 150,
          cache_read_input_tokens: 8000,
          cache_creation_input_tokens: 500,
          cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 300 },
          output_tokens_details: { thinking_tokens: 80 },
        },
      },
    }),
    // Split write part 2 (same message.id with final higher output_tokens & thinking_tokens)
    JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-claude-1',
      cwd: repoDir,
      timestamp: ts1,
      message: {
        id: 'msg_split_01',
        model: 'claude-sonnet-4-5-20250929',
        usage: {
          input_tokens: 1200,
          output_tokens: 650,
          cache_read_input_tokens: 8000,
          cache_creation_input_tokens: 500,
          cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 300 },
          output_tokens_details: { thinking_tokens: 320 },
        },
      },
    }),
    // Synthetic model line (must be filtered)
    JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-claude-1',
      cwd: repoDir,
      timestamp: ts1,
      message: {
        id: 'msg_synth',
        model: '<synthetic>',
        usage: { input_tokens: 100, output_tokens: 50 },
      },
    }),
    // API error 0-token line (must be filtered)
    JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-claude-1',
      isApiErrorMessage: true,
      cwd: repoDir,
      timestamp: ts1,
      message: {
        id: 'msg_err_0',
        model: 'claude-sonnet-4-5-20250929',
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 },
      },
    }),
    // External model without provider binding -> external:inferred
    JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-claude-1',
      cwd: repoDir,
      timestamp: ts1,
      message: {
        id: 'msg_ext_01',
        model: 'deepseek-r1',
        usage: { input_tokens: 400, output_tokens: 200, cache_read_input_tokens: 0 },
      },
    }),
  ];
  await writeFile(claudeMainFile, claudeLines.join('\n') + '\n');
  await writeFile(
    claudeSubFile,
    JSON.stringify({
      type: 'assistant',
      isSidechain: true,
      sessionId: 'sess-claude-1',
      agentId: 'agent-sub1',
      cwd: repoDir,
      timestamp: ts1,
      message: {
        id: 'msg_sub_01',
        model: 'claude-haiku-4-5-20251001',
        usage: { input_tokens: 300, output_tokens: 100, cache_read_input_tokens: 1000 },
      },
    }) + '\n',
  );

  const claudeMainRes = await parseClaudeFileIncremental({
    filePath: claudeMainFile,
    runtime: 'claude',
    sourcePrefix: 'claude.abc',
    deviceId: 'local',
    providersById,
    sessionProviderById: new Map(),
    projectResolver,
  });
  assert.equal(claudeMainRes.calls.length, 2);
  const splitRec = claudeMainRes.calls.find((c) => c.callKey === 'resp:msg_split_01')!;
  assert.equal(splitRec.inputTokens, 1200);
  assert.equal(splitRec.outputTokens, 650);
  assert.equal(splitRec.cacheReadTokens, 8000);
  assert.equal(splitRec.cacheWriteTokens, 500);
  assert.equal(splitRec.cacheWrite1hTokens, 300);
  assert.equal(splitRec.reasoningTokens, 320);
  // 4+2 zero-overlap invariant: total = input + output + cacheRead + cacheWrite (no double count of 1h or thinking)
  assert.equal(splitRec.totalTokens, 1200 + 650 + 8000 + 500);
  assert.equal(splitRec.channelId, 'native');
  assert.equal(splitRec.projectKey, 'github.com/ai-pier/pier');

  const extRec = claudeMainRes.calls.find((c) => c.callKey === 'resp:msg_ext_01')!;
  assert.equal(extRec.channelId, 'external:inferred');
  assert.equal(extRec.channelKind, 'inferred');

  // Test subagent inherits parent's Pier provider binding
  const claudeSubRes = await parseClaudeFileIncremental({
    filePath: claudeSubFile,
    runtime: 'claude',
    sourcePrefix: 'claude.abc',
    deviceId: 'local',
    providersById,
    sessionProviderById: new Map([['claude.abc.sess-claude-1', 'acme-gw']]),
    projectResolver,
  });
  assert.equal(claudeSubRes.calls.length, 1);
  assert.equal(claudeSubRes.calls[0].parentSessionId, 'claude.abc.sess-claude-1');
  assert.equal(claudeSubRes.calls[0].channelId, 'provider:acme-gw');
  assert.equal(claudeSubRes.calls[0].endpointHost, 'relay.example.com:8443');

  // Test cross-scan split write + oversized >16MB line skip + truncation self-healing
  const store = new UsageStore(join(root, 'state'));
  t.after(() => store.close());
  assert.equal(statSync(store.file).mode & 0o777, 0o600);
  store.upsertCalls(claudeMainRes.calls);
  // Append split write part 3 with even higher output_tokens + a >16MB junk line + valid next call
  const oversized = `{"type":"user","text":"${'x'.repeat(16 * 1024 * 1024 + 64)}"}\n`;
  await appendFile(
    claudeMainFile,
    JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-claude-1',
      cwd: repoDir,
      timestamp: ts1,
      message: {
        id: 'msg_split_01',
        model: 'claude-sonnet-4-5-20250929',
        usage: {
          input_tokens: 1200,
          output_tokens: 900,
          cache_read_input_tokens: 8000,
          cache_creation_input_tokens: 500,
          cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 300 },
          output_tokens_details: { thinking_tokens: 420 },
        },
      },
    }) +
      '\n' +
      oversized +
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-claude-1',
        cwd: repoDir,
        timestamp: ts1,
        message: {
          id: 'msg_after_big',
          model: 'claude-sonnet-4-5-20250929',
          usage: { input_tokens: 50, output_tokens: 25, cache_read_input_tokens: 0 },
        },
      }) +
      '\n',
  );
  const claudeTailRes = await parseClaudeFileIncremental({
    filePath: claudeMainFile,
    runtime: 'claude',
    sourcePrefix: 'claude.abc',
    deviceId: 'local',
    watermark: {
      filePath: claudeMainFile,
      runtime: 'claude',
      rootDir: claudeRoot,
      ...claudeMainRes.nextWatermark,
      updatedAt: ts1,
    },
    providersById,
    sessionProviderById: new Map(),
    projectResolver,
  });
  store.upsertCalls(claudeTailRes.calls);
  const sessAfterTail = store.querySession('claude.abc.sess-claude-1');
  // 3 distinct calls total (msg_split_01 updated in place, msg_ext_01, msg_after_big)
  assert.equal(sessAfterTail.totals.callCount, 3);
  assert.equal(sessAfterTail.totals.outputTokens, 900 + 200 + 25);

  // Truncate file -> must detect truncation and reset cleanly
  await writeFile(
    claudeMainFile,
    JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-claude-1',
      cwd: repoDir,
      timestamp: ts1,
      message: {
        id: 'msg_trunc_1',
        model: 'claude-sonnet-4-5-20250929',
        usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30 },
      },
    }) + '\n',
  );
  const claudeTruncRes = await parseClaudeFileIncremental({
    filePath: claudeMainFile,
    runtime: 'claude',
    sourcePrefix: 'claude.abc',
    deviceId: 'local',
    watermark: {
      filePath: claudeMainFile,
      runtime: 'claude',
      rootDir: claudeRoot,
      ...claudeTailRes.nextWatermark,
      updatedAt: ts1,
    },
    providersById,
    sessionProviderById: new Map(),
    projectResolver,
  });
  assert.equal(claudeTruncRes.truncated, true);
  store.deleteCallsBySourceFile(claudeMainFile);
  store.upsertCalls(claudeTruncRes.calls);
  assert.equal(store.querySession('claude.abc.sess-claude-1').totals.totalTokens, 60);

  // --- 2. Codex Parser ---
  const codexRoot = join(root, 'codex');
  const codexFile = join(codexRoot, 'sessions/2026/12/16/rollout-codex-1.jsonl');
  const codexLegacyFile = join(codexRoot, 'archived_sessions/rollout-codex-legacy.jsonl');
  await mkdir(join(codexRoot, 'sessions/2026/12/16'), { recursive: true });
  await mkdir(join(codexRoot, 'archived_sessions'), { recursive: true });

  await writeFile(
    codexFile,
    [
      JSON.stringify({
        timestamp: ts1,
        type: 'session_meta',
        payload: {
          id: 'codex-sess-1',
          cwd: repoDir,
          forked_from_id: 'parent-fork-999',
          model_provider: 'codex-ext',
        },
      }),
      JSON.stringify({
        timestamp: ts1,
        type: 'turn_context',
        payload: { model: 'gpt-5.3-codex', cwd: repoDir },
      }),
      // Emit BOTH token_count (with giant forked total) AND token_usage_record -> must prefer token_usage_record only!
      JSON.stringify({
        timestamp: ts1,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 999999,
              cached_input_tokens: 800000,
              output_tokens: 50000,
              total_tokens: 1049999,
            },
            last_token_usage: {
              input_tokens: 10000,
              cached_input_tokens: 8000,
              output_tokens: 500,
              total_tokens: 10500,
            },
          },
        },
      }),
      JSON.stringify({
        timestamp: ts1,
        ordinal: 10,
        type: 'token_usage_record',
        payload: {
          session_id: 'codex-sess-1',
          response_id: 'resp_codex_001',
          usage: {
            input_tokens: 10000,
            cached_input_tokens: 8000,
            cache_write_input_tokens: 500,
            output_tokens: 600,
            reasoning_output_tokens: 250,
            total_tokens: 10600,
          },
        },
      }),
      // Edge case: cached > raw_input -> non-negative clamp must clamp input to 0!
      JSON.stringify({
        timestamp: ts1,
        ordinal: 11,
        type: 'token_usage_record',
        payload: {
          session_id: 'codex-sess-1',
          response_id: 'resp_codex_clamp',
          usage: {
            input_tokens: 100,
            cached_input_tokens: 300,
            cache_write_input_tokens: 0,
            output_tokens: 40,
            reasoning_output_tokens: 10,
            total_tokens: 140,
          },
        },
      }),
    ].join('\n') + '\n',
  );

  const codexRes = await parseCodexFileIncremental({
    filePath: codexFile,
    runtime: 'codex',
    sourcePrefix: 'codex.xyz',
    deviceId: 'local',
    providersById,
    sessionProviderById: new Map(),
    projectResolver,
  });
  assert.equal(codexRes.calls.length, 2);
  const tur1 = codexRes.calls.find((c) => c.callKey === 'resp:resp_codex_001')!;
  // raw_input (10000) - cached (8000) - cache_write (500) = 1500
  assert.equal(tur1.inputTokens, 1500);
  assert.equal(tur1.cacheReadTokens, 8000);
  assert.equal(tur1.cacheWriteTokens, 500);
  assert.equal(tur1.outputTokens, 600);
  assert.equal(tur1.reasoningTokens, 250);
  assert.equal(tur1.totalTokens, 1500 + 600 + 8000 + 500);
  assert.equal(tur1.channelId, 'provider:codex-ext');
  assert.equal(tur1.channelKind, 'provider_extension');
  assert.equal(tur1.endpointHost, 'gw.example.org');

  const turClamp = codexRes.calls.find((c) => c.callKey === 'resp:resp_codex_clamp')!;
  assert.equal(turClamp.inputTokens, 0);

  // Legacy Codex file with duplicate token_count emissions + unknown model_provider -> runtime_provider:<id>
  await writeFile(
    codexLegacyFile,
    [
      JSON.stringify({
        timestamp: ts1,
        type: 'session_meta',
        payload: { id: 'codex-legacy-1', cwd: repoDir, model_provider: 'my-cli-relay' },
      }),
      JSON.stringify({
        timestamp: ts1,
        type: 'turn_context',
        payload: { model: 'o3-mini' },
      }),
      JSON.stringify({
        timestamp: ts1,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 500,
              cached_input_tokens: 200,
              output_tokens: 100,
              total_tokens: 600,
            },
            last_token_usage: {
              input_tokens: 500,
              cached_input_tokens: 200,
              output_tokens: 100,
              total_tokens: 600,
            },
          },
        },
      }),
      // Exact duplicate emission -> must be deduplicated
      JSON.stringify({
        timestamp: ts1,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 500,
              cached_input_tokens: 200,
              output_tokens: 100,
              total_tokens: 600,
            },
            last_token_usage: {
              input_tokens: 500,
              cached_input_tokens: 200,
              output_tokens: 100,
              total_tokens: 600,
            },
          },
        },
      }),
    ].join('\n') + '\n',
  );
  const codexLegacyRes = await parseCodexFileIncremental({
    filePath: codexLegacyFile,
    runtime: 'codex',
    sourcePrefix: 'codex.xyz',
    deviceId: 'local',
    providersById,
    sessionProviderById: new Map(),
    projectResolver,
  });
  assert.equal(codexLegacyRes.calls.length, 1);
  assert.equal(codexLegacyRes.calls[0].inputTokens, 300);
  assert.equal(codexLegacyRes.calls[0].channelId, 'runtime_provider:my-cli-relay');
  assert.equal(codexLegacyRes.calls[0].channelKind, 'runtime_configured');

  // --- 3. Agy App Parser ---
  const agyRoot = join(root, 'agy-app');
  const agyParentLog = join(agyRoot, 'brain/conv-parent/.system_generated/logs/transcript.jsonl');
  const agyChildLog = join(
    agyRoot,
    'brain/conv-child/.system_generated/logs/transcript_full.jsonl',
  );
  await mkdir(join(agyRoot, 'brain/conv-parent/.system_generated/logs'), { recursive: true });
  await mkdir(join(agyRoot, 'brain/conv-child/.system_generated/logs'), { recursive: true });

  const agyDb = new DatabaseSync(join(agyRoot, 'conversation_summaries.db'));
  agyDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO conversation_summaries VALUES ('conv-parent', '', '${JSON.stringify(['file://' + repoDir])}');
    INSERT INTO conversation_summaries VALUES ('conv-child', 'conv-parent', '');
  `);
  agyDb.close();

  const agyMeta = readAgyConversationMetadata(agyRoot);
  assert.equal(agyMeta.get('conv-child')?.parentConversationId, 'conv-parent');
  assert.equal(agyMeta.get('conv-child')?.cwd, repoDir);

  const runningLine = JSON.stringify({
    step_index: 3,
    type: 'PLANNER_RESPONSE',
    status: 'RUNNING',
    created_at: ts1,
    model: 'gemini-2.5-pro-preview-05-06',
    input_tokens: 99,
    output_tokens: 5,
  });
  await writeFile(
    agyParentLog,
    [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: ts1,
        model: 'gemini-2.5-pro-preview-05-06',
        input_tokens: 2000,
        cache_read_tokens: 15000,
        output_tokens: 400,
      }),
      // CHECKPOINT has no model -> must inherit gemini-2.5-pro!
      JSON.stringify({
        step_index: 2,
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: ts1,
        input_tokens: 1000,
        cache_read_tokens: 12000,
        output_tokens: 300,
      }),
      runningLine,
    ].join('\n') + '\n',
  );
  await writeFile(
    agyChildLog,
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts1,
      model: 'gemini-2.5-pro-preview-05-06',
      input_tokens: 500,
      cache_read_tokens: 3000,
      output_tokens: 150,
    }) + '\n',
  );

  const agyParentRes1 = await parseAgyFileIncremental({
    filePath: agyParentLog,
    conversationId: 'conv-parent',
    runtime: 'agy-app',
    sourcePrefix: 'agy-app.111',
    deviceId: 'local',
    meta: agyMeta.get('conv-parent'),
    providersById,
    sessionProviderById: new Map(),
    projectResolver,
  });
  // Only DONE steps (step 1 + CHECKPOINT step 2); step 3 RUNNING held back
  assert.equal(agyParentRes1.calls.length, 2);
  assert.equal(agyParentRes1.calls[1].canonicalModel, 'gemini-2.5-pro');
  assert.equal(agyParentRes1.calls[1].cacheWriteTokens, 0);
  assert.equal(agyParentRes1.calls[1].cacheWrite1hTokens, null);
  assert.equal(agyParentRes1.calls[1].reasoningTokens, null);
  // Watermark stopped BEFORE running line
  assert.ok(agyParentRes1.nextWatermark.byteOffset < agyParentRes1.nextWatermark.fileSize);

  // Now finalize step 3 to DONE and re-scan incrementally -> captures step 3 cleanly!
  const beforeRunning = (await readFile(agyParentLog, 'utf8')).slice(
    0,
    agyParentRes1.nextWatermark.byteOffset,
  );
  await writeFile(
    agyParentLog,
    beforeRunning +
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: ts1,
        model: 'gemini-2.5-pro-preview-05-06',
        input_tokens: 800,
        cache_read_tokens: 4000,
        output_tokens: 250,
      }) +
      '\n',
  );
  const agyParentRes2 = await parseAgyFileIncremental({
    filePath: agyParentLog,
    conversationId: 'conv-parent',
    runtime: 'agy-app',
    sourcePrefix: 'agy-app.111',
    deviceId: 'local',
    watermark: {
      filePath: agyParentLog,
      runtime: 'agy-app',
      rootDir: agyRoot,
      ...agyParentRes1.nextWatermark,
      updatedAt: ts1,
    },
    meta: agyMeta.get('conv-parent'),
    providersById,
    sessionProviderById: new Map(),
    projectResolver,
  });
  assert.equal(agyParentRes2.calls.length, 1);
  assert.equal(agyParentRes2.calls[0].totalTokens, 5050);

  const agyChildRes = await parseAgyFileIncremental({
    filePath: agyChildLog,
    conversationId: 'conv-child',
    runtime: 'agy-app',
    sourcePrefix: 'agy-app.111',
    deviceId: 'local',
    meta: agyMeta.get('conv-child'),
    providersById,
    sessionProviderById: new Map(),
    projectResolver,
  });
  assert.equal(agyChildRes.calls.length, 1);
  assert.equal(agyChildRes.calls[0].parentSessionId, 'agy-app.111.conv-parent');
  assert.equal(agyChildRes.calls[0].projectKey, 'github.com/ai-pier/pier');
});

test('365-day performance benchmark (30,000+ calls) achieves < 20ms summary and 53-week heatmap queries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-usage-perf-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const store = new UsageStore(root);
  t.after(() => store.close());

  const nowMs = Date.now();
  const totalCalls = 30_000;
  const runtimes = ['claude', 'codex', 'agy-app', 'agy'];
  const channels = [
    { id: 'native', kind: 'direct' as const },
    { id: 'provider:acme-relay', kind: 'provider_custom' as const },
    { id: 'provider:cloud-ext', kind: 'provider_extension' as const },
    { id: 'runtime_provider:corp-gw', kind: 'runtime_configured' as const },
    { id: 'external:inferred', kind: 'inferred' as const },
  ];
  const models = [
    'claude-sonnet-4-5',
    'claude-opus-4-5',
    'gpt-5.3-codex',
    'o3-mini',
    'gemini-2.5-pro',
    'deepseek-r1',
  ];
  const projects = ['github.com/ai-pier/pier', 'github.com/ai-pier/sdk-demo', 'local/workbench'];

  const todayStart = startOfLocalDayMs(nowMs, 'UTC');
  const batch: UsageCallRecord[] = [];
  let expectedTotalTokens = 0;
  for (let i = 0; i < totalCalls; i++) {
    const dayAgo = i % 365;
    const hourOffset = (i * 7) % 24;
    const tsMs = Math.min(nowMs, todayStart - dayAgo * 86_400_000 + hourOffset * 3_600_000);
    const runtime = runtimes[i % runtimes.length];
    const ch = channels[i % channels.length];
    const model = models[i % models.length];
    const project = projects[i % projects.length];
    const input = 400 + (i % 1500);
    const output = 150 + (i % 600);
    const cacheRead = 3000 + (i % 9000);
    const cacheWrite = runtime === 'claude' ? 200 + (i % 400) : 0;
    const total = input + output + cacheRead + cacheWrite;
    expectedTotalTokens += total;
    batch.push({
      callKey: `bench:${i}`,
      tsMs,
      runtime,
      channelId: ch.id,
      channelKind: ch.kind,
      rawModel: model,
      canonicalModel: model,
      deviceId: 'local',
      sessionId: `${runtime}.bench.s${i % 400}`,
      parentSessionId: i % 5 === 0 ? `${runtime}.bench.s${(i % 400) - (i % 2)}` : null,
      projectKey: project,
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      cacheWrite1hTokens: runtime === 'claude' ? 100 : null,
      reasoningTokens: runtime !== 'agy' ? 80 : null,
      totalTokens: total,
      accuracy: 'exact',
      sourceKind: 'bench',
    });
  }

  store.upsertCalls(batch);

  // Warm queries & measure median of 5 runs to avoid one-off JIT/GC jitter
  store.querySummary({ range: '365d', groupBy: 'channel' }, { nowMs });
  store.queryTimeseries({ range: '365d', splitBy: 'channel', includeHeatmap: true }, { nowMs });

  const sumSamples: number[] = [];
  const tsSamples: number[] = [];
  let summary365!: ReturnType<UsageStore['querySummary']>;
  let ts365!: ReturnType<UsageStore['queryTimeseries']>;
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    summary365 = store.querySummary({ range: '365d', groupBy: 'channel' }, { nowMs });
    sumSamples.push(performance.now() - t0);

    const t1 = performance.now();
    ts365 = store.queryTimeseries(
      { range: '365d', splitBy: 'channel', includeHeatmap: true },
      { nowMs },
    );
    tsSamples.push(performance.now() - t1);
  }
  const median = (arr: number[]) => [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)];
  const summaryMs = median(sumSamples);
  const tsMsElapsed = median(tsSamples);

  assert.equal(summary365.totals.callCount, totalCalls);
  assert.equal(summary365.totals.totalTokens, expectedTotalTokens);
  assert.equal(summary365.groups.length, channels.length);
  assert.equal(ts365.heatmap?.length, 371);
  assert.ok(summaryMs < 20, `365d summary median took ${summaryMs.toFixed(2)}ms (target < 20ms)`);
  assert.ok(
    tsMsElapsed < 20,
    `365d timeseries+heatmap median took ${tsMsElapsed.toFixed(2)}ms (target < 20ms)`,
  );

  // Retention pruning preserves 371d day rollups while trimming hot calls > 90d & hour rollups > 30d
  const pruned = store.pruneRetention(nowMs);
  assert.ok(pruned.prunedCalls > 20_000);
  assert.ok(pruned.prunedHourRollups > 0);
  const summaryAfterPrune = store.querySummary({ range: '365d', groupBy: 'channel' }, { nowMs });
  assert.equal(summaryAfterPrune.totals.totalTokens, expectedTotalTokens);
});

test(
  'full-stack REST, multi-tenant ACL, CLI, read-only MCP, tarball install & Playwright Web UI E2E',
  { timeout: 90_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-usage-e2e-'));
    const stateDir = join(root, 'state');
    const homeDir = join(root, 'home');
    const claudeDir = join(root, 'profiles/claude');
    const codexDir = join(root, 'profiles/codex');
    const agyDir = join(root, 'profiles/agy-app');
    const repoDir = join(root, 'workspace/demo-repo');
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(homeDir, { recursive: true }),
      mkdir(join(claudeDir, 'projects/demo/c-sess-1/subagents'), { recursive: true }),
      mkdir(join(codexDir, 'sessions/2026/12/16'), { recursive: true }),
      mkdir(join(agyDir, 'brain/a-sess-1/.system_generated/logs'), { recursive: true }),
      mkdir(join(agyDir, 'brain/a-sub-1/.system_generated/logs'), { recursive: true }),
      mkdir(join(repoDir, '.git'), { recursive: true }),
    ]);
    t.after(() => rm(root, { recursive: true, force: true }));

    await writeFile(
      join(repoDir, '.git/config'),
      '[remote "origin"]\n\turl = https://github.com/ai-pier/demo-repo.git\n',
    );

    const now = new Date();
    const yesterday = new Date(now.getTime() - 86_400_000);
    const nowIso = now.toISOString();
    const yestIso = yesterday.toISOString();

    // Populate Claude, Codex, and Agy App realistic logs
    await writeFile(
      join(claudeDir, 'projects/demo/c-sess-1.jsonl'),
      [
        JSON.stringify({
          type: 'assistant',
          sessionId: 'c-sess-1',
          cwd: repoDir,
          timestamp: yestIso,
          message: {
            id: 'msg_e2e_1',
            model: 'claude-sonnet-4-5-20250929',
            usage: {
              input_tokens: 2400,
              output_tokens: 900,
              cache_read_input_tokens: 18000,
              cache_creation_input_tokens: 1200,
              cache_creation: { ephemeral_5m_input_tokens: 700, ephemeral_1h_input_tokens: 500 },
              output_tokens_details: { thinking_tokens: 400 },
            },
          },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'c-sess-1',
          cwd: repoDir,
          timestamp: nowIso,
          message: {
            id: 'msg_e2e_2',
            model: 'claude-sonnet-4-5-20250929',
            usage: {
              input_tokens: 1800,
              output_tokens: 750,
              cache_read_input_tokens: 22000,
              cache_creation_input_tokens: 400,
            },
          },
        }),
      ].join('\n') + '\n',
    );
    await writeFile(
      join(claudeDir, 'projects/demo/c-sess-1/subagents/agent-csub.jsonl'),
      JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        sessionId: 'c-sess-1',
        agentId: 'agent-csub',
        cwd: repoDir,
        timestamp: nowIso,
        message: {
          id: 'msg_e2e_sub',
          model: 'claude-haiku-4-5-20251001',
          usage: { input_tokens: 600, output_tokens: 250, cache_read_input_tokens: 4000 },
        },
      }) + '\n',
    );

    await writeFile(
      join(codexDir, 'sessions/2026/12/16/rollout-x-sess-1.jsonl'),
      [
        JSON.stringify({
          timestamp: nowIso,
          type: 'session_meta',
          payload: { id: 'x-sess-1', cwd: repoDir, model_provider: 'acme-proxy' },
        }),
        JSON.stringify({
          timestamp: nowIso,
          type: 'turn_context',
          payload: { model: 'gpt-5.3-codex', cwd: repoDir },
        }),
        JSON.stringify({
          timestamp: nowIso,
          ordinal: 1,
          type: 'token_usage_record',
          payload: {
            session_id: 'x-sess-1',
            response_id: 'resp_e2e_codex_1',
            usage: {
              input_tokens: 15000,
              cached_input_tokens: 12000,
              cache_write_input_tokens: 0,
              output_tokens: 1100,
              reasoning_output_tokens: 450,
              total_tokens: 16100,
            },
          },
        }),
      ].join('\n') + '\n',
    );

    const agyDb = new DatabaseSync(join(agyDir, 'conversation_summaries.db'));
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT ''
      );
      INSERT INTO conversation_summaries VALUES ('a-sess-1', '', '${JSON.stringify(['file://' + repoDir])}');
      INSERT INTO conversation_summaries VALUES ('a-sub-1', 'a-sess-1', '');
    `);
    agyDb.close();

    await writeFile(
      join(agyDir, 'brain/a-sess-1/.system_generated/logs/transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: nowIso,
          model: 'gemini-2.5-pro-preview-05-06',
          input_tokens: 3200,
          cache_read_tokens: 24000,
          output_tokens: 1200,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: nowIso,
          input_tokens: 1000,
          cache_read_tokens: 16000,
          output_tokens: 400,
        }),
      ].join('\n') + '\n',
    );
    await writeFile(
      join(agyDir, 'brain/a-sub-1/.system_generated/logs/transcript.jsonl'),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: nowIso,
        model: 'gemini-2.5-pro-preview-05-06',
        input_tokens: 800,
        cache_read_tokens: 6000,
        output_tokens: 300,
      }) + '\n',
    );

    const claudeAdapter = createStaticAdapter(
      'claude',
      [
        {
          nativeId: 'c-sess-1',
          title: 'Claude Architecture Session',
          cwd: repoDir,
          updatedAt: nowIso,
        },
      ],
      new Map([['c-sess-1', 'claude-gw']]),
    );
    const codexAdapter = createStaticAdapter('codex', [
      { nativeId: 'x-sess-1', title: 'Codex Gateway Session', cwd: repoDir, updatedAt: nowIso },
    ]);
    const agyAdapter = createStaticAdapter('agy-app', [
      { nativeId: 'a-sess-1', title: 'Agy Multi-Agent Session', cwd: repoDir, updatedAt: nowIso },
    ]);

    const policy: HubAuthPolicy = {
      async resolvePrincipal(req) {
        if (req.headers.authorization === 'Bearer alice-tok') return { id: 'alice', role: 'user' };
        if (req.headers.authorization === 'Bearer bob-tok') return { id: 'bob', role: 'user' };
        return undefined;
      },
    };

    const hub = await createPierHub({
      stateDir,
      webRoot: resolve('apps/web/dist'),
      policy,
      bindings: [
        { adapter: claudeAdapter, source: claudeDir, label: 'Claude Code' },
        { adapter: codexAdapter, source: codexDir, label: 'Codex' },
        { adapter: agyAdapter, source: agyDir, label: 'Agy App' },
      ],
      plugins: [createUsagePlugin({ pollIntervalMs: 0, disableStartupScan: true })],
    });
    t.after(() => hub.close());

    // Configure proxy providers with real-looking secret that MUST NEVER leak
    const secretKey = 'sk-never-leak-this-secret-value-999';
    hub.providers.upsert({
      id: 'acme-proxy',
      label: 'Acme Codex Gateway',
      wireApi: 'openai-responses',
      baseUrl: 'https://codex-gw.example.com/v1',
      apiKey: secretKey,
    });
    hub.providers.upsert({
      id: 'claude-gw',
      label: 'Claude Proxy Gateway',
      wireApi: 'anthropic-messages',
      baseUrl: 'https://claude-gw.example.com/v1',
      apiKey: secretKey,
    });

    const baseUrl = await hub.listen();
    const adminApi = new PierClient({ baseUrl, token: hub.masterToken });
    const adminUsage = new UsageClient(adminApi);
    const aliceUsage = new UsageClient(new PierClient({ baseUrl, token: 'alice-tok' }));
    const bobUsage = new UsageClient(new PierClient({ baseUrl, token: 'bob-tok' }));

    // Trigger rescan as admin
    const rescan = await adminUsage.rescan({ full: true });
    assert.equal(rescan.scannedFiles, 5);
    assert.ok(rescan.callsUpserted >= 7);

    const sessions = (await adminApi.list()).sessions;
    const claudeSessionId = sessions.find((s) => s.nativeId === 'c-sess-1')!.id;
    const codexSessionId = sessions.find((s) => s.nativeId === 'x-sess-1')!.id;
    const agySessionId = sessions.find((s) => s.nativeId === 'a-sess-1')!.id;

    // 1. REST summary + multi-channel attribution
    const summaryByChannel = await adminUsage.summary({ range: '30d', groupBy: 'channel' });
    assert.equal(summaryByChannel.totals.exactRatio, 1);
    const channelIds = summaryByChannel.groups.map((g) => g.key);
    assert.ok(channelIds.includes('provider:claude-gw'));
    assert.ok(channelIds.includes('provider:acme-proxy'));
    assert.ok(channelIds.includes('native'));

    // Verify channels endpoint leaks ZERO secrets and exposes sanitized endpointHost only
    const channels = await adminUsage.channels();
    assert.doesNotMatch(JSON.stringify(channels), new RegExp(secretKey));
    const acmeCh = channels.channels.find((c) => c.channelId === 'provider:acme-proxy')!;
    assert.equal(acmeCh.endpointHost, 'codex-gw.example.com');
    assert.equal(acmeCh.wireApi, 'openai-responses');

    // 2. Single-session with & without subagents
    const agyWithSub = await adminUsage.session(agySessionId, { includeSubagents: true });
    assert.equal(agyWithSub.subagentCount, 1);
    assert.equal(agyWithSub.subagentTotals.totalTokens, 800 + 6000 + 300);
    assert.equal(agyWithSub.totals.callCount, 3);

    const agyNoSub = await adminUsage.session(agySessionId, { includeSubagents: false });
    assert.equal(agyNoSub.subagentCount, 0);
    assert.equal(agyNoSub.totals.callCount, 2);

    // 3. Timeseries + 53-week heatmap
    const ts = await adminUsage.timeseries({
      range: '7d',
      splitBy: 'channel',
      includeHeatmap: true,
    });
    assert.equal(ts.heatmap?.length, 371);
    assert.ok(ts.seriesKeys.length >= 3);

    // 4. Export CSV & JSON directly via HTTP (zero secrets)
    const csvRes = await fetch(baseUrl + '/api/plugins/usage/export?format=csv&groupBy=channel', {
      headers: { authorization: 'Bearer ' + hub.masterToken },
    });
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get('content-type') ?? '', /^text\/csv/);
    const csvText = await csvRes.text();
    assert.match(csvText, /^group_by,key,label,/);
    assert.match(csvText, /provider:acme-proxy/);
    assert.doesNotMatch(csvText, new RegExp(secretKey));

    // 5. Multi-tenant isolation:
    // Share / SessionGrant MUST always get 403
    const grant = await hub.issueSessionGrant(claudeSessionId);
    const guestApi = new PierClient({ baseUrl, token: grant.token });
    for (const path of [
      '/api/plugins/usage/summary',
      '/api/plugins/usage/timeseries',
      '/api/plugins/usage/channels',
      '/api/plugins/usage/export?format=json',
      `/api/plugins/usage/sessions/${encodeURIComponent(claudeSessionId)}`,
    ]) {
      await assert.rejects(() => guestApi.requestJson(path), { status: 403 });
    }

    // Seed two tenant-owned devices in DevicesStore + matching usage_calls so Alice & Bob have distinct data
    const aliceDeviceId = randomUUID();
    const bobDeviceId = randomUUID();
    const aliceLocalSessionId = 'claude.0123456789abcdef01234567.alice-1';
    const bobLocalSessionId = 'codex.fedcba9876543210fedcba98.bob-1';
    await hub.hub.store.enroll(aliceDeviceId, 'Alice MacBook', 'tok-alice-dev', 'alice');
    await hub.hub.store.snapshot(
      aliceDeviceId,
      [
        {
          id: aliceLocalSessionId,
          nativeId: 'alice-1',
          agent: 'claude',
          title: 'Alice Secret Work',
          cwd: '/alice/project',
          updatedAt: nowIso,
          activity: { state: 'idle' },
        },
      ],
      [],
    );
    await hub.hub.store.enroll(bobDeviceId, 'Bob Linux', 'tok-bob-dev', 'bob');
    await hub.hub.store.snapshot(
      bobDeviceId,
      [
        {
          id: bobLocalSessionId,
          nativeId: 'bob-1',
          agent: 'codex',
          title: 'Bob Secret Work',
          cwd: '/bob/project',
          updatedAt: nowIso,
          activity: { state: 'idle' },
        },
      ],
      [],
    );
    // Also refresh directory catalog so listSessionsForRequest sees the saved device sessions
    await adminApi.refreshCatalog();

    const usageDb = new UsageStore(stateDir);
    const aliceRemoteSessionId = remoteSession(aliceDeviceId, aliceLocalSessionId);
    const bobRemoteSessionId = remoteSession(bobDeviceId, bobLocalSessionId);
    usageDb.upsertCalls([
      {
        callKey: 'tenant:alice:1',
        tsMs: Date.now(),
        runtime: 'claude',
        channelId: 'provider:alice-only-gw',
        channelKind: 'provider_custom',
        rawModel: 'claude-sonnet-4-5',
        canonicalModel: 'claude-sonnet-4-5',
        deviceId: aliceDeviceId,
        sessionId: aliceRemoteSessionId,
        parentSessionId: null,
        projectKey: 'private/alice-only-repo',
        inputTokens: 1111,
        outputTokens: 222,
        cacheReadTokens: 3333,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: null,
        reasoningTokens: null,
        totalTokens: 4666,
        accuracy: 'exact',
        sourceKind: 'tenant_fixture',
      },
      {
        callKey: 'tenant:bob:1',
        tsMs: Date.now(),
        runtime: 'codex',
        channelId: 'provider:bob-only-gw',
        channelKind: 'provider_custom',
        rawModel: 'gpt-5.3-codex',
        canonicalModel: 'gpt-5.3-codex',
        deviceId: bobDeviceId,
        sessionId: bobRemoteSessionId,
        parentSessionId: null,
        projectKey: 'private/bob-only-repo',
        inputTokens: 9999,
        outputTokens: 888,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: null,
        reasoningTokens: 200,
        totalTokens: 10887,
        accuracy: 'exact',
        sourceKind: 'tenant_fixture',
      },
    ]);
    usageDb.close();

    // Alice sees ONLY Alice's totals, channels & projects (zero leakage of Bob or local admin host!)
    const aliceSummary = await aliceUsage.summary({ range: '30d', groupBy: 'channel' });
    assert.equal(aliceSummary.totals.totalTokens, 4666);
    assert.deepEqual(
      aliceSummary.groups.map((g) => g.key),
      ['provider:alice-only-gw'],
    );
    const aliceChannels = await aliceUsage.channels();
    assert.deepEqual(
      aliceChannels.channels.map((c) => c.channelId),
      ['provider:alice-only-gw'],
    );
    const aliceDevices = await aliceUsage.devices();
    assert.deepEqual(
      aliceDevices.devices.map((d) => d.deviceId),
      [aliceDeviceId],
    );
    // Alice can read her own session, CANNOT read Bob's or local admin's, CANNOT rescan, CANNOT spoof scope
    const aliceOwnSess = await aliceUsage.session(aliceRemoteSessionId);
    assert.equal(aliceOwnSess.totals.totalTokens, 4666);
    await assert.rejects(() => aliceUsage.session(bobRemoteSessionId), { status: 403 });
    await assert.rejects(() => aliceUsage.session(claudeSessionId), { status: 403 });
    await assert.rejects(() => aliceUsage.rescan(), { status: 403 });
    await assert.rejects(() => aliceUsage.summary({ scope: 'bob' }), { status: 403 });

    const bobSummary = await bobUsage.summary({ range: '30d', groupBy: 'project' });
    assert.equal(bobSummary.totals.totalTokens, 10887);
    assert.deepEqual(
      bobSummary.groups.map((g) => g.key),
      ['private/bob-only-repo'],
    );

    // 6. CLI & Read-Only MCP verification
    const env = {
      ...process.env,
      HOME: homeDir,
      PIER_STATE_DIR: stateDir,
      PIER_PORT: new URL(baseUrl).port,
      PIER_PLUGINS: resolve('plugins/usage'),
    };
    const cliSummaryOut = (
      await run(process.execPath, [cli, 'usage', '--by', 'channel', '--since', '30d', '--json'], {
        env,
      })
    ).stdout;
    const cliSummary = JSON.parse(cliSummaryOut);
    assert.ok(cliSummary.totals.totalTokens > 0);
    assert.equal(cliSummary.groupBy, 'channel');

    const cliSessOut = (
      await run(process.execPath, [cli, 'usage', 'session', codexSessionId, '--json'], { env })
    ).stdout;
    assert.equal(JSON.parse(cliSessOut).sessionId, codexSessionId);

    const cliCsvOut = (
      await run(process.execPath, [cli, 'usage', 'export', '--format', 'csv', '--by', 'channel'], {
        env,
      })
    ).stdout;
    assert.match(cliCsvOut, /^group_by,key,label,/);

    // MCP read-only discovery & execution
    const mcp = new Client({ name: 'usage-mcp-test', version: '1' });
    await mcp.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, 'mcp', '--access', 'read'],
        env: {
          HOME: homeDir,
          PIER_STATE_DIR: stateDir,
          PIER_PORT: new URL(baseUrl).port,
        },
        stderr: 'pipe',
      }),
    );
    try {
      const listed = (await mcp.listTools()).tools;
      assert.ok(listed.some((tool) => tool.name === 'pier_tools_search'));
      const searchRes = await mcp.callTool({
        name: 'pier_tools_search',
        arguments: { prefix: 'usage_', limit: 20 },
      });
      const searchPayload = JSON.parse(
        (searchRes.content as Array<{ type: string; text: string }>)[0].text,
      ) as {
        tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
      };
      const usageToolNames = searchPayload.tools.map((tool) => tool.name).sort();
      assert.deepEqual(usageToolNames, [
        'usage_observability',
        'usage_session',
        'usage_summary',
        'usage_timeseries',
      ]);
      for (const name of usageToolNames) {
        const desc = searchPayload.tools.find((tool) => tool.name === name)!;
        assert.equal(desc.annotations?.readOnlyHint, true);
      }

      const sumCall = await mcp.callTool({
        name: 'usage_summary',
        arguments: { range: '30d', groupBy: 'runtime' },
      });
      assert.equal(sumCall.isError, undefined);
      const sumJson = JSON.parse(
        (sumCall.content as Array<{ type: string; text: string }>)[0].text,
      );
      assert.ok(sumJson.totals.totalTokens > 0);

      const tsCall = await mcp.callTool({
        name: 'usage_timeseries',
        arguments: { range: '7d', splitBy: 'channel' },
      });
      assert.equal(tsCall.isError, undefined);

      const sessCall = await mcp.callTool({
        name: 'usage_session',
        arguments: { sessionId: claudeSessionId },
      });
      assert.equal(sessCall.isError, undefined);
    } finally {
      await mcp.close();
    }

    // 7. Real packed tarball install via `pier plugin add`
    const tarball = resolve(
      'dist/packages/ai-pier-plugin-usage-' +
        (process.env.PIER_PACKAGE_VERSION ?? '0.1.0') +
        '.tgz',
    );
    if (existsSync(tarball)) {
      const installState = join(root, 'tarball-state');
      const installEnv = {
        ...process.env,
        HOME: homeDir,
        PIER_STATE_DIR: installState,
        PIER_PORT: new URL(baseUrl).port,
      };
      await run(process.execPath, [cli, 'plugin', 'add', tarball], { env: installEnv });
      const loaded = await loadServerPlugins(installState, installEnv);
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].id, 'usage');
      const helpOut = (await run(process.execPath, [cli, 'usage', '--help'], { env: installEnv }))
        .stdout;
      assert.match(helpOut, /export/);
      const skillOut = (await run(process.execPath, [cli, 'skill', 'print'], { env: installEnv }))
        .stdout;
      assert.match(skillOut, /usage_summary/);
      await run(process.execPath, [cli, 'plugin', 'remove', 'usage'], { env: installEnv });
    }

    // 8. Playwright Browser E2E: Workspace View, Header Badge & Side Pane Tab
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    await page.goto(
      `${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(claudeSessionId)}`,
    );
    // Wait for session header usage badge
    await page.waitForSelector('[data-testid="pier-usage-badge"]', { timeout: 15_000 });
    const badgeText = await page.locator('[data-testid="pier-usage-badge"]').textContent();
    assert.match(badgeText ?? '', /\d/);

    // Click badge -> opens right workbench side pane usage tab
    await page.locator('[data-testid="pier-usage-badge"]').click();
    await page.waitForSelector('[data-testid="pier-usage-sidepane"]', { timeout: 10_000 });
    await page.locator('[data-testid="usage-sidepane-7d"]').waitFor({
      state: 'visible',
      timeout: 10_000,
    });

    // Open full-screen Usage workspace view from secondary "More" menu in nav rail
    const moreTrigger = page.locator('[data-testid="nav-more-views-trigger"]');
    await moreTrigger.waitFor({ state: 'visible', timeout: 10_000 });
    await moreTrigger.click();
    const navTab = page.locator(
      '[data-testid="nav-more-views-menu"] [data-workspace-view-tab="dashboard"]',
    );
    await navTab.waitFor({ state: 'visible', timeout: 10_000 });
    await navTab.click();
    await page.waitForSelector('[data-testid="pier-usage-dashboard"]', { timeout: 10_000 });
    assert.equal(await moreTrigger.getAttribute('data-active'), 'true');
    await page.waitForSelector('[data-testid="kpi-total-tokens"]', { timeout: 10_000 });
    await page.waitForSelector('[data-testid="usage-heatmap-card"] svg', { timeout: 10_000 });
    await page.waitForSelector('[data-testid="usage-ranking-card"] tbody tr', { timeout: 10_000 });

    // Switch range and groupBy interactively
    await page.locator('[data-range="7d"]').click();
    await page.locator('[data-groupby="model"]').click();
    await page.waitForSelector('[data-testid="usage-ranking-card"] tbody tr', { timeout: 10_000 });

    assert.deepEqual(errors, [], `Browser console/page errors: ${errors.join('; ')}`);
  },
);

test(
  'Vue 3 embeddable components (@ai-pier/plugin-usage/vue) render live dashboard & badge with zero errors',
  { timeout: 60_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-usage-vue-'));
    const stateDir = join(root, 'state');
    const claudeDir = join(root, 'claude');
    const serveDir = join(root, 'serve');
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(join(claudeDir, 'projects/demo'), { recursive: true }),
      mkdir(serveDir, { recursive: true }),
    ]);
    t.after(() => rm(root, { recursive: true, force: true }));

    const nowIso = new Date().toISOString();
    await writeFile(
      join(claudeDir, 'projects/demo/vue-s1.jsonl'),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'vue-s1',
        cwd: root,
        timestamp: nowIso,
        message: {
          id: 'msg_vue_1',
          model: 'claude-sonnet-4-5-20250929',
          usage: {
            input_tokens: 1500,
            output_tokens: 600,
            cache_read_input_tokens: 9000,
            cache_creation_input_tokens: 300,
          },
        },
      }) + '\n',
    );

    const adapter = createStaticAdapter('claude', [
      { nativeId: 'vue-s1', title: 'Vue Embed Session', cwd: root, updatedAt: nowIso },
    ]);

    const hub = await createPierHub({
      stateDir,
      bindings: [{ adapter, source: claudeDir, label: 'Claude Code' }],
      plugins: [createUsagePlugin({ pollIntervalMs: 0, debounceMs: 50, disableStartupScan: true })],
    });
    t.after(() => hub.close());
    const baseUrl = await hub.listen();
    const api = new PierClient({ baseUrl, token: hub.masterToken });
    await new UsageClient(api).rescan({ full: true });
    const sessionId = (await api.list()).sessions[0].id;

    // Serve a standalone Vue 3 host embedding PierUsageDashboard and PierUsageBadge
    await writeFile(
      join(serveDir, 'index.html'),
      `<!doctype html><html lang="en"><meta charset="utf-8"><link rel="stylesheet" href="/usage.css"><div id="app"></div><script type="module" src="/app.js"></script></html>`,
    );
    await writeFile(
      join(serveDir, 'usage.css'),
      await readFile(resolve('plugins/usage/dist/ui/usage.css'), 'utf8'),
    );
    const buildCtx = await esbuildContext({
      stdin: {
        contents: `
          import { createApp, h, ref } from 'vue';
          import { PierUsageDashboard, PierUsageBadge } from ${JSON.stringify(resolve('plugins/usage/dist/vue/index.js'))};
          const App = {
            setup() {
              const badgeClicked = ref(false);
              return () => h('div', [
                h(PierUsageBadge, {
                  hubOrigin: ${JSON.stringify(baseUrl)},
                  token: ${JSON.stringify(hub.masterToken)},
                  sessionId: ${JSON.stringify(sessionId)},
                  locale: 'en',
                  onClick: () => { badgeClicked.value = true; },
                }),
                h('span', { id: 'badge-clicked' }, String(badgeClicked.value)),
                h(PierUsageDashboard, {
                  hubOrigin: ${JSON.stringify(baseUrl)},
                  token: ${JSON.stringify(hub.masterToken)},
                  locale: 'en',
                  theme: 'dark',
                }),
              ]);
            },
          };
          createApp(App).mount('#app');
        `,
        resolveDir: resolve('plugins/usage'),
      },
      outfile: join(serveDir, 'app.js'),
      bundle: true,
      format: 'esm',
      define: {
        'process.env.NODE_ENV': '"production"',
        __VUE_OPTIONS_API__: 'true',
        __VUE_PROD_DEVTOOLS__: 'false',
        __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
      },
    });
    t.after(() => buildCtx.dispose());
    const { port } = await buildCtx.serve({ host: '127.0.0.1', port: 0, servedir: serveDir });
    const vueOrigin = `http://127.0.0.1:${port}`;

    // Allow CORS from vueOrigin on a second check? Use page.route to proxy /api/ to hub cleanly
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    await page.route(`${baseUrl}/**`, async (route) => {
      const req = route.request();
      const upstream = await fetch(req.url(), {
        method: req.method(),
        headers: { authorization: 'Bearer ' + hub.masterToken },
      });
      const body = Buffer.from(await upstream.arrayBuffer());
      await route.fulfill({
        status: upstream.status,
        headers: {
          'content-type': upstream.headers.get('content-type') ?? 'application/json',
          'access-control-allow-origin': '*',
        },
        body,
      });
    });

    await page.goto(vueOrigin);
    await page.waitForSelector('[data-testid="pier-usage-badge"]', { timeout: 15_000 });
    await page.waitForSelector('[data-testid="pier-usage-dashboard"]', { timeout: 15_000 });
    await page.waitForSelector('[data-testid="usage-ranking-card"] tbody tr', { timeout: 15_000 });
    await page.locator('[data-testid="pier-usage-badge"]').click();
    assert.equal(await page.locator('#badge-clicked').textContent(), 'true');
    // Single-device mode must stay crisp & uncluttered (no redundant device dropdown or strip)
    assert.equal(await page.locator('[data-testid="usage-filter-device"]').count(), 0);
    assert.equal(await page.locator('[data-testid="usage-device-strip"]').count(), 0);
    if (process.env.PIER_USAGE_SCREENSHOT_DIR) {
      await mkdir(process.env.PIER_USAGE_SCREENSHOT_DIR, { recursive: true });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({
        path: join(process.env.PIER_USAGE_SCREENSHOT_DIR, 'single-device-1440-dark.png'),
        fullPage: true,
      });
    }
    assert.deepEqual(errors, [], `Vue embed errors: ${errors.join('; ')}`);
  },
);

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function waitForCondition(
  check: () => Promise<boolean> | boolean,
  label: string,
  timeoutMs = 20_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error('Timeout waiting for: ' + label);
}

async function stopChildProcess(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise<boolean>((resolveExit) => child.once('exit', () => resolveExit(true))),
    delay(5_000).then(() => false),
  ]);
  if (!exited && child.exitCode === null) {
    child.kill('SIGKILL');
    await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  }
}

async function spawnRemoteDeviceProcess(
  t: TestContext,
  options: {
    stateDir: string;
    homeDir: string;
    port: number;
  },
): Promise<{ child: ChildProcess; baseUrl: string; token: string }> {
  const stderrChunks: string[] = [];
  const child = spawn(process.execPath, [cli, 'serve'], {
    env: {
      ...process.env,
      HOME: options.homeDir,
      PIER_STATE_DIR: options.stateDir,
      PIER_PORT: String(options.port),
      PIER_HOST: '127.0.0.1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));
  t.after(async () => {
    await stopChildProcess(child);
  });
  const baseUrl = `http://127.0.0.1:${options.port}`;
  await waitForCondition(
    async () => {
      if (child.exitCode !== null) {
        throw new Error(
          `Remote pier serve exited early (${child.exitCode}): ${stderrChunks.join('').slice(-1500)}`,
        );
      }
      try {
        const res = await fetch(baseUrl + '/readyz');
        return res.ok;
      } catch {
        return false;
      }
    },
    `remote pier serve ready on ${baseUrl}`,
    20_000,
  );
  const journal = new SendJournal(options.stateDir);
  const token = journal.token;
  journal.close();
  return { child, baseUrl, token };
}

async function connectSimulatedPeerNode(
  t: TestContext,
  opts: {
    hubOriginUrl: string;
    pairCode: string;
    name: string;
    mode: 'faulty-timeout' | 'legacy';
  },
): Promise<{ deviceId: string; close(): void }> {
  const deviceId = randomUUID();
  const deviceToken = randomBytes(32).toString('base64url');
  const pairRes = await fetch(opts.hubOriginUrl + '/api/device-pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: opts.pairCode,
      deviceId,
      name: opts.name,
      token: deviceToken,
    }),
  });
  assert.equal(pairRes.status, 200);
  const { hubId } = (await pairRes.json()) as { hubId: string };

  const wsUrl = opts.hubOriginUrl.replace(/^http/, 'ws') + '/api/device-link';
  let rpc: ReturnType<typeof connection> | undefined;
  let readyResolve!: () => void;
  let readyReject!: (err: Error) => void;
  const readyPromise = new Promise<void>((resolveReady, rejectReady) => {
    readyResolve = resolveReady;
    readyReject = rejectReady;
  });

  const socket = new WsClient(wsUrl, {
    headers: {
      Authorization: 'Bearer ' + deviceToken,
      'X-Pier-Device': deviceId,
    },
  });
  socket.once('unexpected-response', (_req, res: { statusCode?: number; resume(): void }) => {
    const code = res.statusCode ?? 0;
    res.resume();
    socket.terminate();
    readyReject(new Error(`Simulated peer node unexpected HTTP ${code}`));
  });
  socket.once('error', (err: Error) => readyReject(err));
  socket.once('open', () => {
    rpc = connection(socket as never);
    rpc.onRequest('identity', async () => ({
      deviceId,
      hubId,
      version: 1,
      platform: 'linux/x64',
      nodeVersion: 'v24.0.0',
      historyWindows: true,
      ...(opts.mode === 'faulty-timeout'
        ? {
            plugins: [
              {
                id: 'usage',
                version: '0.1.0',
                methods: ['usage.delta', 'usage.status', 'usage.summary'],
                streams: [],
              },
            ],
            capabilities: { pluginCall: true },
          }
        : {}),
    }));
    rpc.onRequest('list', async () => ({ sessions: [], issues: [] }));
    if (opts.mode === 'faulty-timeout') {
      rpc.onRequest('plugin.call', async () => {
        // Deliberately hang beyond Hub's per-device timeout to prove strict fault isolation
        await delay(10_000);
        return {};
      });
    }
    rpc.onNotification('ready', () => readyResolve());
    rpc.listen();
  });

  const close = () => {
    rpc?.dispose();
    socket.terminate();
  };
  t.after(close);
  await Promise.race([
    readyPromise,
    delay(5_000).then(() => {
      throw new Error(`Simulated peer node (${opts.name}) failed to become ready`);
    }),
  ]);
  return { deviceId, close };
}

test(
  'dual-process Hub + DeviceNode federated usage sync, cursor pagination, idempotency, offline cache, fault isolation, CLI & Playwright 1440px/390px light/dark visual verification',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-usage-xdev-'));
    const hubStateDir = join(root, 'hub-state');
    const hubHomeDir = join(root, 'hub-home');
    const hubClaudeDir = join(root, 'hub-claude');
    const nodeStateDir = join(root, 'node-state');
    const nodeHomeDir = join(root, 'node-home');
    const nodeClaudeDir = join(root, 'node-claude');
    const nodeCodexDir = join(root, 'node-codex');
    const repoDir = join(root, 'workspace/atlas-app');

    await Promise.all([
      mkdir(hubStateDir, { recursive: true, mode: 0o700 }),
      mkdir(hubHomeDir, { recursive: true }),
      mkdir(join(hubClaudeDir, 'projects/atlas'), { recursive: true }),
      mkdir(nodeStateDir, { recursive: true, mode: 0o700 }),
      mkdir(nodeHomeDir, { recursive: true }),
      mkdir(join(nodeClaudeDir, 'projects/atlas'), { recursive: true }),
      mkdir(join(nodeCodexDir, 'sessions/2026/12/16'), { recursive: true }),
      mkdir(join(repoDir, '.git'), { recursive: true }),
    ]);
    t.after(() => rm(root, { recursive: true, force: true }));

    await writeFile(
      join(repoDir, '.git/config'),
      '[remote "origin"]\n\turl = https://github.com/ai-pier/atlas-app.git\n',
    );

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const yestIso = new Date(nowMs - 86_400_000).toISOString();
    const twoDaysIso = new Date(nowMs - 2 * 86_400_000).toISOString();

    const secretPromptText = 'TOP_SECRET_CONVERSATION_BODY_NEVER_TRANSMIT_OVER_USAGE_RPC';
    const fakeSecretKey = 'sk-remote-never-leak-token-424242';

    // 1. Seed Local Hub Claude telemetry (2 calls = 25,000 tokens)
    const hubClaudeFile = join(hubClaudeDir, 'projects/atlas/hub-s1.jsonl');
    await writeFile(
      hubClaudeFile,
      [
        JSON.stringify({
          type: 'assistant',
          sessionId: 'hub-s1',
          cwd: repoDir,
          timestamp: yestIso,
          message: {
            id: 'msg_hub_1',
            model: 'claude-sonnet-4-5-20250929',
            usage: {
              input_tokens: 2000,
              output_tokens: 1000,
              cache_read_input_tokens: 10000,
              cache_creation_input_tokens: 500,
            },
          },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'hub-s1',
          cwd: repoDir,
          timestamp: nowIso,
          message: {
            id: 'msg_hub_2',
            model: 'claude-sonnet-4-5-20250929',
            usage: {
              input_tokens: 1500,
              output_tokens: 500,
              cache_read_input_tokens: 9000,
              cache_creation_input_tokens: 500,
            },
          },
        }),
      ].join('\n') + '\n',
    );
    const hubExpectedTokens = 13500 + 11500; // 25,000

    // 2. Seed Remote DeviceNode Claude + Codex telemetry (4 initial calls so limit=2 exercises multi-page cursor pagination!)
    const nodeClaudeFile = join(nodeClaudeDir, 'projects/atlas/node-c1.jsonl');
    const nodeCodexFile = join(nodeCodexDir, 'sessions/2026/12/16/rollout-node-x1.jsonl');
    await writeFile(
      nodeClaudeFile,
      [
        JSON.stringify({
          type: 'user',
          sessionId: 'node-c1',
          cwd: repoDir,
          timestamp: twoDaysIso,
          message: {
            role: 'user',
            content: `${secretPromptText} ${fakeSecretKey}`,
          },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'node-c1',
          cwd: repoDir,
          timestamp: twoDaysIso,
          message: {
            id: 'msg_node_c1',
            model: 'claude-opus-4-5-20251101',
            content: [{ type: 'text', text: secretPromptText }],
            usage: {
              input_tokens: 3000,
              output_tokens: 1000,
              cache_read_input_tokens: 16000,
              cache_creation_input_tokens: 1000,
            },
          },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'node-c1',
          cwd: repoDir,
          timestamp: yestIso,
          message: {
            id: 'msg_node_split',
            model: 'claude-sonnet-4-5-20250929',
            usage: {
              input_tokens: 2000,
              output_tokens: 400,
              cache_read_input_tokens: 12000,
              cache_creation_input_tokens: 600,
            },
          },
        }),
      ].join('\n') + '\n',
    );
    await writeFile(
      nodeCodexFile,
      [
        JSON.stringify({
          timestamp: yestIso,
          type: 'session_meta',
          payload: { id: 'node-x1', cwd: repoDir, model_provider: 'acme-relay' },
        }),
        JSON.stringify({
          timestamp: yestIso,
          type: 'turn_context',
          payload: { model: 'gpt-5.3-codex', cwd: repoDir },
        }),
        JSON.stringify({
          timestamp: yestIso,
          ordinal: 1,
          type: 'token_usage_record',
          payload: {
            session_id: 'node-x1',
            response_id: 'resp_node_x1',
            usage: {
              input_tokens: 10000,
              cached_input_tokens: 8000,
              cache_write_input_tokens: 0,
              output_tokens: 1000,
              reasoning_output_tokens: 300,
              total_tokens: 11000,
            },
          },
        }),
        JSON.stringify({
          timestamp: nowIso,
          ordinal: 2,
          type: 'token_usage_record',
          payload: {
            session_id: 'node-x1',
            response_id: 'resp_node_x2',
            usage: {
              input_tokens: 6000,
              cached_input_tokens: 4000,
              cache_write_input_tokens: 0,
              output_tokens: 500,
              reasoning_output_tokens: 150,
              total_tokens: 6500,
            },
          },
        }),
      ].join('\n') + '\n',
    );
    // Remote initial tokens: 21,000 + 15,000 + 11,000 + 6,500 = 53,500 (4 calls)
    const remoteInitialTokens = 21000 + 15000 + 11000 + 6500;

    // 3. Configure Hub with real `@ai-pier/plugin-usage` (small deltaPageLimit=2 to force multi-page sync, fast 700ms remote timeout)
    let hubServerHost!: PierPluginServerHost;
    const basePlugin = createUsagePlugin({
      pollIntervalMs: 0,
      remoteSyncIntervalMs: 0,
      remoteSyncStaleMs: 60_000,
      remoteSyncTimeoutMs: 700,
      querySyncTimeoutMs: 1_500,
      deltaPageLimit: 2,
      disableStartupScan: true,
      disableAutoDiscovery: true,
      // Startup scan is disabled, but trigger-event scans still run on the
      // default 1.5s debounce and can beat the first explicit rescan under
      // shard load; the watermark then correctly reports 0 upserted. Push the
      // debounce past this test's window so rescan1 is deterministically the
      // first scan of the two hub-local files. The timer is unref'd/cleared.
      debounceMs: 600_000,
    });
    const instrumentedPlugin = {
      ...basePlugin,
      server(host: PierPluginServerHost) {
        hubServerHost = host;
        return basePlugin.server!(host);
      },
    };

    const hubAdapter = createStaticAdapter('claude', [
      { nativeId: 'hub-s1', title: 'Hub Local Architecture', cwd: repoDir, updatedAt: nowIso },
    ]);
    const hub = await createPierHub({
      stateDir: hubStateDir,
      name: 'MacBook Hub',
      webRoot: resolve('apps/web/dist'),
      bindings: [{ adapter: hubAdapter, source: hubClaudeDir, label: 'Claude Code' }],
      plugins: [instrumentedPlugin],
    });
    t.after(() => hub.close());
    const hubUrl = await hub.listen();
    const hubApi = new PierClient({ baseUrl: hubUrl, token: hub.masterToken });
    const hubUsage = new UsageClient(hubApi);

    // 4. Spawn REAL second OS process (`pier serve`) running real `@ai-pier/plugin-usage` as Remote DeviceNode A
    const nodePort = await freePort();
    await writeFile(
      join(nodeStateDir, 'plugins.json'),
      JSON.stringify([
        {
          id: 'usage',
          module: resolve('plugins/usage/src/index.ts'),
          options: {
            pollIntervalMs: 0,
            remoteSyncIntervalMs: 0,
            disableStartupScan: true,
            disableAutoDiscovery: true,
            nodeScanCooldownMs: 0,
            runtimeRoots: [
              { agent: 'claude', label: 'Claude Code', rootDir: nodeClaudeDir },
              { agent: 'codex', label: 'Codex', rootDir: nodeCodexDir },
            ],
          },
        },
      ]),
    );
    const remoteProc = await spawnRemoteDeviceProcess(t, {
      stateDir: nodeStateDir,
      homeDir: nodeHomeDir,
      port: nodePort,
    });
    const nodeLocalApi = new PierClient({ baseUrl: remoteProc.baseUrl, token: remoteProc.token });
    const pairNodeA = await hub.issuePairCode({ origin: hubUrl });
    await nodeLocalApi.pairDeviceWithCode({
      origin: hubUrl,
      code: pairNodeA.code,
      name: 'Linux GPU Node',
    });
    const remoteDeviceId = (await nodeLocalApi.devices()).id;
    await waitForCondition(() => hub.hub.online(remoteDeviceId), 'Real DeviceNode A online');

    // Connect Faulty DeviceNode B (hangs RPC -> must time out & isolate) and Legacy DeviceNode C (no usage plugin)
    const pairFaulty = await hub.issuePairCode({ origin: hubUrl });
    const faultyNode = await connectSimulatedPeerNode(t, {
      hubOriginUrl: hubUrl,
      pairCode: pairFaulty.code,
      name: 'Flaky Build Box',
      mode: 'faulty-timeout',
    });
    await waitForCondition(() => hub.hub.online(faultyNode.deviceId), 'Faulty node online');

    const pairLegacy = await hub.issuePairCode({ origin: hubUrl });
    const legacyNode = await connectSimulatedPeerNode(t, {
      hubOriginUrl: hubUrl,
      pairCode: pairLegacy.code,
      name: 'Legacy Box v0.10',
      mode: 'legacy',
    });
    await waitForCondition(() => hub.hub.online(legacyNode.deviceId), 'Legacy node online');

    // 5. Verify isomorphic node() RPC contract on BOTH Hub and real remote DeviceNode A
    const listedDevices: PierPluginDeviceInfo[] = await hubServerHost.listDevices();
    const remoteDesc = listedDevices.find((d) => d.id === remoteDeviceId);
    assert.ok(remoteDesc?.online);
    const usagePluginDesc = remoteDesc.plugins.find((p) => p.id === 'usage');
    assert.ok(usagePluginDesc, 'Remote DeviceNode must announce usage plugin');
    assert.deepEqual(usagePluginDesc.methods, [
      'usage.delta',
      'usage.quota.list',
      'usage.quota.read',
      'usage.quota.refresh',
      'usage.rescan',
      'usage.status',
      'usage.summary',
    ]);

    // Verify direct RPCs: status, delta pagination & byte cap, summary, zero secret/prompt/path leakage
    const statusBefore = await hubServerHost.callDevicePlugin<UsageNodeStatusResponse>(
      remoteDeviceId,
      'usage',
      'usage.status',
      { scan: true },
    );
    assert.equal(statusBefore.deviceId, remoteDeviceId);
    assert.equal(statusBefore.totalCalls, 4);
    assert.equal(statusBefore.filesTracked, 2);

    // Confirm Node stored its independent SQLite under `<nodeStateDir>/plugins/usage/usage.sqlite` (0600)
    const nodeSqlitePath = join(nodeStateDir, 'plugins', 'usage', 'usage.sqlite');
    assert.equal(existsSync(nodeSqlitePath), true);
    assert.equal(statSync(nodeSqlitePath).mode & 0o777, 0o600);

    const directPage1 = await hubServerHost.callDevicePlugin<UsageNodeDeltaResponse>(
      remoteDeviceId,
      'usage',
      'usage.delta',
      { sinceCursor: 0, limit: 2, maxBytes: 4096, scan: false },
    );
    assert.equal(directPage1.calls.length, 2);
    assert.equal(directPage1.hasMore, true);
    const directPage1Json = JSON.stringify(directPage1);
    assert.doesNotMatch(directPage1Json, new RegExp(secretPromptText));
    assert.doesNotMatch(directPage1Json, new RegExp(fakeSecretKey));
    assert.doesNotMatch(directPage1Json, /sourceFile/);
    assert.doesNotMatch(
      directPage1Json,
      new RegExp(nodeClaudeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );

    const directNodeSummary = await hubServerHost.callDevicePlugin<{
      totals: { totalTokens: number; callCount: number };
    }>(remoteDeviceId, 'usage', 'usage.summary', { range: '30d', scan: false });
    assert.equal(directNodeSummary.totals.totalTokens, remoteInitialTokens);
    assert.equal(directNodeSummary.totals.callCount, 4);

    // 6. Trigger Hub federated rescan (local + concurrent remote sync with fault isolation & pagination)
    const tSyncStart = performance.now();
    const rescan1 = await hubUsage.rescan({ full: false });
    const initialSyncMs = Number((performance.now() - tSyncStart).toFixed(2));
    assert.equal(rescan1.callsUpserted, 2); // Hub local 2 calls
    assert.ok(rescan1.federated, 'Rescan must include federated sync report');
    assert.equal(rescan1.federated.devicesSynced, 1);
    assert.equal(rescan1.federated.devicesFailed, 1);
    assert.equal(rescan1.federated.devicesUnsupported, 1);
    assert.equal(rescan1.federated.remoteCallsUpserted, 4);

    const nodeAResult = rescan1.federated.results.find((r) => r.deviceId === remoteDeviceId)!;
    assert.equal(nodeAResult.status, 'synced');
    assert.ok(
      nodeAResult.pagesFetched >= 2,
      `Expected multi-page delta pull, got ${nodeAResult.pagesFetched}`,
    );

    const faultyResult = rescan1.federated.results.find((r) => r.deviceId === faultyNode.deviceId)!;
    assert.equal(faultyResult.status, 'error');
    assert.ok(faultyResult.error);

    const legacyResult = rescan1.federated.results.find((r) => r.deviceId === legacyNode.deviceId)!;
    assert.equal(legacyResult.status, 'unsupported');

    // Verify federated totals = Local Hub + Remote Node A EXACTLY
    const sum1 = await hubUsage.summary({ range: '30d', groupBy: 'device' });
    assert.equal(sum1.totals.totalTokens, hubExpectedTokens + remoteInitialTokens);
    assert.equal(sum1.totals.callCount, 6);
    assert.equal(sum1.groups.length, 2);
    const remoteGroup = sum1.groups.find((g) => g.key === remoteDeviceId)!;
    const localGroup = sum1.groups.find((g) => g.key === hub.hubId)!;
    assert.equal(remoteGroup.label, 'Linux GPU Node');
    assert.equal(remoteGroup.online, true);
    assert.equal(remoteGroup.syncStatus, 'synced');
    assert.ok(remoteGroup.lastSyncedAt);
    assert.equal(remoteGroup.metrics.totalTokens, remoteInitialTokens);
    assert.equal(localGroup.label, 'MacBook Hub');
    assert.equal(localGroup.local, true);
    assert.equal(localGroup.metrics.totalTokens, hubExpectedTokens);

    // 7. Idempotency check: repeated refreshes + full rescan must NEVER double-count
    await hubUsage.summary({ range: '30d', groupBy: 'device', refresh: true });
    await hubUsage.rescan({ full: false, deviceId: remoteDeviceId });
    await hubUsage.rescan({ full: true, deviceId: remoteDeviceId });
    const sumAfterRepeat = await hubUsage.summary({ range: '30d', groupBy: 'device' });
    assert.equal(sumAfterRepeat.totals.totalTokens, hubExpectedTokens + remoteInitialTokens);
    assert.equal(sumAfterRepeat.totals.callCount, 6);

    // 8. Incremental delta update on Remote Node A:
    //    - Claude split-write update on existing `msg_node_split` (+500 output tokens, 0 extra calls)
    //    - Brand new Codex call `resp_node_x3` (+4,500 tokens, +1 call)
    await appendFile(
      nodeClaudeFile,
      JSON.stringify({
        type: 'assistant',
        sessionId: 'node-c1',
        cwd: repoDir,
        timestamp: yestIso,
        message: {
          id: 'msg_node_split',
          model: 'claude-sonnet-4-5-20250929',
          usage: {
            input_tokens: 2000,
            output_tokens: 900, // grew by +500
            cache_read_input_tokens: 12000,
            cache_creation_input_tokens: 600,
          },
        },
      }) + '\n',
    );
    await appendFile(
      nodeCodexFile,
      JSON.stringify({
        timestamp: nowIso,
        ordinal: 3,
        type: 'token_usage_record',
        payload: {
          session_id: 'node-x1',
          response_id: 'resp_node_x3',
          usage: {
            input_tokens: 4000,
            cached_input_tokens: 3000,
            cache_write_input_tokens: 0,
            output_tokens: 500,
            reasoning_output_tokens: 100,
            total_tokens: 4500,
          },
        },
      }) + '\n',
    );

    const tIncStart = performance.now();
    const sumAfterDelta = await hubUsage.summary({
      range: '30d',
      groupBy: 'device',
      device: remoteDeviceId,
      refresh: true,
    });
    const incrementalSyncMs = Number((performance.now() - tIncStart).toFixed(2));
    const remoteUpdatedTokens = remoteInitialTokens + 500 + 4500; // 58,500
    assert.equal(sumAfterDelta.totals.totalTokens, remoteUpdatedTokens);
    assert.equal(sumAfterDelta.totals.callCount, 5); // 4 + 1 new (split write updated in-place!)

    // Verify all query APIs with `--device` & `groupBy=device`: breakdown, timeseries, sessions, single session, devices
    const breakdown = await hubUsage.breakdown({ range: '30d', groupBy: 'device' });
    assert.equal(breakdown.totals.totalTokens, hubExpectedTokens + remoteUpdatedTokens);
    assert.equal(breakdown.groups.length, 2);

    const tsByDevice = await hubUsage.timeseries({ range: '7d', splitBy: 'device' });
    assert.ok(
      tsByDevice.seriesKeys.some((k) => k.key === remoteDeviceId && k.label === 'Linux GPU Node'),
    );
    assert.ok(tsByDevice.seriesKeys.some((k) => k.key === hub.hubId && k.label === 'MacBook Hub'));

    const remoteSessions = await hubUsage.sessions({ range: '30d', device: remoteDeviceId });
    assert.equal(remoteSessions.sessions.length, 2);
    assert.ok(remoteSessions.sessions.every((s) => s.deviceId === remoteDeviceId));
    assert.ok(
      remoteSessions.sessions.every((s) => s.sessionId.startsWith(`device.${remoteDeviceId}.`)),
    );

    const remoteSessDetail = await hubUsage.session(remoteSessions.sessions[0].sessionId);
    assert.equal(remoteSessDetail.deviceId, remoteDeviceId);
    assert.equal(remoteSessDetail.deviceName, 'Linux GPU Node');
    assert.ok(remoteSessDetail.totals.totalTokens > 0);

    // Verify CLI commands (`--by device`, `--device <id>`, `--device local`, `devices`, `sessions`)
    const cliEnv = {
      ...process.env,
      HOME: hubHomeDir,
      PIER_STATE_DIR: hubStateDir,
      PIER_PORT: new URL(hubUrl).port,
      PIER_PLUGINS: resolve('plugins/usage'),
    };
    const cliByDevice = JSON.parse(
      (await run(process.execPath, [cli, 'usage', '--by', 'device', '--json'], { env: cliEnv }))
        .stdout,
    );
    assert.equal(cliByDevice.groupBy, 'device');
    assert.equal(cliByDevice.totals.totalTokens, hubExpectedTokens + remoteUpdatedTokens);

    const cliFilteredRemote = JSON.parse(
      (
        await run(process.execPath, [cli, 'usage', '--device', remoteDeviceId, '--json'], {
          env: cliEnv,
        })
      ).stdout,
    );
    assert.equal(cliFilteredRemote.totals.totalTokens, remoteUpdatedTokens);

    const cliFilteredLocal = JSON.parse(
      (await run(process.execPath, [cli, 'usage', '--device', 'local', '--json'], { env: cliEnv }))
        .stdout,
    );
    assert.equal(cliFilteredLocal.totals.totalTokens, hubExpectedTokens);

    const cliDevices = JSON.parse(
      (await run(process.execPath, [cli, 'usage', 'devices', '--json'], { env: cliEnv })).stdout,
    );
    assert.equal(cliDevices.devices.length, 4);

    const cliSessions = JSON.parse(
      (
        await run(
          process.execPath,
          [cli, 'usage', 'sessions', '--device', remoteDeviceId, '--json'],
          { env: cliEnv },
        )
      ).stdout,
    );
    assert.equal(cliSessions.sessions.length, 2);

    // 9. Offline Cache Retention: stop Real DeviceNode A process cleanly and verify history & metadata persist!
    await stopChildProcess(remoteProc.child);
    await waitForCondition(() => !hub.hub.online(remoteDeviceId), 'Real DeviceNode A offline');

    const cachedQueryTimes: number[] = [];
    let offlineSummary!: Awaited<ReturnType<UsageClient['summary']>>;
    for (let i = 0; i < 5; i++) {
      const q0 = performance.now();
      offlineSummary = await hubUsage.summary({ range: '30d', groupBy: 'device' });
      cachedQueryTimes.push(performance.now() - q0);
    }
    const medianCachedQueryMs = [...cachedQueryTimes].sort((a, b) => a - b)[2];

    assert.equal(offlineSummary.totals.totalTokens, hubExpectedTokens + remoteUpdatedTokens);
    const offlineRemoteDev = offlineSummary.devices?.find((d) => d.deviceId === remoteDeviceId);
    assert.ok(offlineRemoteDev);
    assert.equal(offlineRemoteDev.online, false);
    assert.equal(offlineRemoteDev.syncStatus, 'offline_cached');
    assert.ok(offlineRemoteDev.lastSyncedAt, 'Offline cached device must preserve lastSyncedAt');
    assert.equal(offlineRemoteDev.totalTokens30d, remoteUpdatedTokens);

    const offlineGroup = offlineSummary.groups.find((g) => g.key === remoteDeviceId)!;
    assert.equal(offlineGroup.online, false);
    assert.equal(offlineGroup.syncStatus, 'offline_cached');
    assert.equal(offlineGroup.metrics.totalTokens, remoteUpdatedTokens);

    // 10. Playwright Visual & Responsive Verification: Desktop 1440px & Mobile 390px in Light & Dark themes
    const screenshotDir = process.env.PIER_USAGE_SCREENSHOT_DIR;
    if (screenshotDir) {
      await mkdir(screenshotDir, { recursive: true });
    }

    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const checkViewportAndTheme = async (cfg: {
      name: string;
      width: number;
      height: number;
      theme: 'light' | 'dark';
    }) => {
      const page = await browser.newPage({ viewport: { width: cfg.width, height: cfg.height } });
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') pageErrors.push(msg.text());
      });
      await page.addInitScript((mode: string) => {
        localStorage.setItem('ai-pier.theme', mode);
      }, cfg.theme);

      await page.goto(`${hubUrl}/#token=${encodeURIComponent(hub.masterToken)}`);
      // Open Usage workspace view via the More surface (desktop rail menu or mobile More page).
      if (cfg.width < 760) {
        await page.getByTestId('mobile-tab-more').waitFor({ state: 'visible', timeout: 15_000 });
        await page.getByTestId('mobile-tab-more').click();
        await page.getByTestId('mobile-more-page').waitFor();
        const mobileTab = page
          .locator('[data-testid="mobile-more-page"] [data-workspace-view-tab="dashboard"]')
          .first();
        await mobileTab.waitFor({ state: 'visible', timeout: 15_000 });
        await mobileTab.click();
      } else {
        const moreTrigger = page.locator('[data-testid="nav-more-views-trigger"]');
        await moreTrigger.waitFor({ state: 'visible', timeout: 15_000 });
        await moreTrigger.click();
        const navTab = page
          .locator('[data-testid="nav-more-views-menu"] [data-workspace-view-tab="dashboard"]')
          .first();
        await navTab.waitFor({ state: 'visible', timeout: 15_000 });
        await navTab.click();
      }
      await page.waitForSelector('[data-testid="pier-usage-dashboard"]', { timeout: 15_000 });
      await page.waitForSelector('[data-testid="usage-filter-device"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="usage-device-strip"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="usage-ranking-card"] tbody tr', {
        timeout: 10_000,
      });

      // Switch to by-device split and by-device breakdown
      await page.locator('[data-splitby="device"]').click();
      await page.locator('[data-groupby="device"]').click();
      await page.waitForSelector(`[data-group-row="${remoteDeviceId}"]`, { timeout: 10_000 });

      // Assert zero horizontal overflow at viewport level
      const metrics = await page.evaluate(() => ({
        innerWidth: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        dashRight:
          document.querySelector('[data-testid="pier-usage-dashboard"]')?.getBoundingClientRect()
            .right ?? 0,
      }));
      assert.ok(
        metrics.docScrollWidth <= metrics.innerWidth + 1,
        `${cfg.name} horizontal overflow: scrollWidth=${metrics.docScrollWidth} > innerWidth=${metrics.innerWidth}`,
      );
      assert.ok(
        metrics.dashRight <= metrics.innerWidth + 1,
        `${cfg.name} dashboard right edge ${metrics.dashRight} exceeds viewport ${metrics.innerWidth}`,
      );

      if (screenshotDir) {
        await page.screenshot({
          path: join(screenshotDir, `${cfg.name}-breakdown.png`),
          fullPage: true,
        });
        await page.evaluate(() => {
          const el = document.querySelector('[data-testid="pier-usage-dashboard"]');
          let cur: HTMLElement | null = el as HTMLElement | null;
          while (cur) {
            if (cur.scrollTop > 0) cur.scrollTop = 0;
            cur = cur.parentElement;
          }
          window.scrollTo(0, 0);
        });
        await page.screenshot({
          path: join(screenshotDir, `${cfg.name}-top.png`),
          fullPage: true,
        });
      }

      // Interactive filter check via device dropdown on desktop light
      if (cfg.name === 'desktop-1440-light') {
        await pickPierSelectOption(page, page.getByTestId('usage-filter-device'), remoteDeviceId);
        await page.waitForFunction(
          (expectedText: string) => {
            const el = document.querySelector('[data-testid="kpi-total-tokens"]');
            return Boolean(el && el.textContent?.includes(expectedText));
          },
          '58.5k',
          { timeout: 10_000 },
        );
        // Reset filter back to all devices via chip
        await page.locator('[data-device-chip="all"]').click();
        await page.waitForFunction(
          (expectedText: string) => {
            const el = document.querySelector('[data-testid="kpi-total-tokens"]');
            return Boolean(el && el.textContent?.includes(expectedText));
          },
          '83.5k',
          { timeout: 10_000 },
        );
      }

      assert.deepEqual(pageErrors, [], `${cfg.name} console/page errors: ${pageErrors.join('; ')}`);
      await page.close();
    };

    await checkViewportAndTheme({
      name: 'desktop-1440-light',
      width: 1440,
      height: 900,
      theme: 'light',
    });
    await checkViewportAndTheme({
      name: 'desktop-1440-dark',
      width: 1440,
      height: 900,
      theme: 'dark',
    });
    await checkViewportAndTheme({
      name: 'mobile-390-light',
      width: 390,
      height: 844,
      theme: 'light',
    });
    await checkViewportAndTheme({
      name: 'mobile-390-dark',
      width: 390,
      height: 844,
      theme: 'dark',
    });

    t.diagnostic(
      `Federated metrics: initialSyncMs=${initialSyncMs}ms (includes 700ms faulty-node timeout isolation), incrementalSyncMs=${incrementalSyncMs}ms, cachedQueryMedianMs=${medianCachedQueryMs.toFixed(2)}ms`,
    );
  },
);
