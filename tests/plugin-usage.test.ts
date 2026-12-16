import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { context as esbuildContext } from 'esbuild';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { createPierHub, remoteSession, type HubAuthPolicy } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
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
} from '../plugins/usage/src/index.ts';

const run = promisify(execFile);
const cli = resolve('apps/daemon/src/cli.ts');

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
    /\b(?:plugin-usage|usage_summary|usage_timeseries|usage_session|usage_calls|usage_rollups|scan_watermarks|token_usage|cost_usd|pricing)\b/i;
  for (const dir of roots) {
    for (const file of await readdir(dir, { recursive: true })) {
      if (!/\.(ts|tsx|css)$/.test(file) || file.startsWith('docs-site/')) continue;
      const fullPath = join(dir, file);
      const source = await readFile(fullPath, 'utf8');
      const lines = source.split('\n').filter((line) => forbidden.test(line));
      if (dir === 'apps/daemon/src' && file === 'plugins.ts') {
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

    const hub = createPierHub({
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
    const grant = hub.issueSessionGrant(claudeSessionId);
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
    hub.hub.store.enroll(aliceDeviceId, 'Alice MacBook', 'tok-alice-dev', 'alice');
    hub.hub.store.snapshot(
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
    hub.hub.store.enroll(bobDeviceId, 'Bob Linux', 'tok-bob-dev', 'bob');
    hub.hub.store.snapshot(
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
      const usageToolNames = listed
        .filter((tool) => tool.name.startsWith('usage_'))
        .map((tool) => tool.name)
        .sort();
      assert.deepEqual(usageToolNames, ['usage_session', 'usage_summary', 'usage_timeseries']);
      for (const name of usageToolNames) {
        const desc = listed.find((tool) => tool.name === name)!;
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
    assert.ok(await page.locator('[data-testid="usage-sidepane-7d"]').isVisible());

    // Open full-screen Usage workspace view from primary nav rail
    const navTab = page.locator('[data-workspace-view-tab="dashboard"]');
    await navTab.waitFor({ state: 'visible', timeout: 10_000 });
    await navTab.click();
    await page.waitForSelector('[data-testid="pier-usage-dashboard"]', { timeout: 10_000 });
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

    const hub = createPierHub({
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
    assert.deepEqual(errors, [], `Vue embed errors: ${errors.join('; ')}`);
  },
);
