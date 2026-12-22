import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import {
  PierError,
  type Adapter,
  type Detail,
  type Message,
  type NativeChange,
  type NativeSession,
} from '../../../packages/core/src/index.ts';
import { PierService } from '../../../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../../../packages/sdk/src/index.ts';
import {
  BUILTIN_STARTER_TEMPLATES,
  MattersClient,
  builtinStarterTemplateIds,
  createMattersPlugin,
  matterStarterTemplateSchema,
  matterTools,
  resolveStarterTemplates,
  resolveStarterTemplatesFaultIsolated,
  starterHintAddonMaxChars,
  type MatterStarterTemplate,
  type MatterStarterTemplateOverlay,
  type StarterTemplateOverlayFailure,
} from '../src/index.ts';
import { matterMemoryKeyPattern } from '../src/model.ts';

const execFileAsync = promisify(execFile);
const cliEntry = fileURLToPath(new URL('../../../apps/daemon/src/cli.ts', import.meta.url));
const pluginRoot = fileURLToPath(new URL('..', import.meta.url));

type Turn = NonNullable<Detail['turns']>[number];

interface FakeSessionRecord {
  session: NativeSession;
  received: string[];
  messages: Message[];
  turns: Turn[];
}

function createFakeAdapter(defaultCwd: string) {
  const records = new Map<string, FakeSessionRecord>();
  let publish: ((change: NativeChange) => void) | undefined;
  let seq = 1;

  function addSession(title: string, cwd = defaultCwd) {
    const nativeId = `tpl-fake-${seq++}-${randomUUID().slice(0, 8)}`;
    const now = new Date(Date.now() + seq * 1000).toISOString();
    const rec: FakeSessionRecord = {
      session: { nativeId, title, cwd, updatedAt: now, activity: { state: 'idle' } },
      received: [],
      messages: [
        { id: `u-${seq}`, turnId: `t-${seq}`, role: 'user', text: title, at: now },
        { id: `a-${seq}`, turnId: `t-${seq}`, role: 'assistant', text: 'Ready.', at: now },
      ],
      turns: [{ id: `t-${seq}`, status: 'completed' }],
    };
    records.set(nativeId, rec);
    return rec;
  }

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async permissionModes() {
      return [
        { id: 'full-access', label: 'Full access', description: 'Direct read/write' },
        { id: 'auto', label: 'Auto', description: 'Balanced auto mode' },
        { id: 'ask', label: 'Ask approval', description: 'Prompt before actions' },
        { id: 'read-only', label: 'Read only', description: 'Inspect only' },
      ];
    },
    async list() {
      return [...records.values()].map((r) => r.session);
    },
    async lookup(nativeId) {
      const rec = records.get(nativeId);
      if (!rec) throw new PierError('session_not_found', 'missing session', 404);
      return rec.session;
    },
    async read(nativeId) {
      const rec = records.get(nativeId);
      if (!rec) throw new PierError('session_not_found', 'missing session', 404);
      return {
        session: rec.session,
        messages: [...rec.messages],
        turns: [...rec.turns],
        access: { mode: 'reply' },
        replySelection: { permissionMode: 'auto' },
      };
    },
    async create(cwd, text) {
      const nativeId = `tpl-coord-${seq++}-${randomUUID().slice(0, 8)}`;
      const now = new Date(Date.now() + seq * 1000).toISOString();
      const firstLine = text.split('\n')[0]?.trim() || 'Coordinator';
      const rec: FakeSessionRecord = {
        session: {
          nativeId,
          title: firstLine.slice(0, 80),
          cwd,
          updatedAt: now,
          activity: { state: 'idle' },
        },
        received: [text],
        messages: [
          { id: `u-${seq}`, turnId: `t-${seq}`, role: 'user', text, at: now },
          { id: `a-${seq}`, turnId: `t-${seq}`, role: 'assistant', text: 'Understood.', at: now },
        ],
        turns: [{ id: `t-${seq}`, status: 'completed' }],
      };
      records.set(nativeId, rec);
      publish?.({ nativeId, scope: 'session' });
      return { nativeId, turnId: `t-${seq}` };
    },
    async observe(listener) {
      publish = listener;
      return () => {
        if (publish === listener) publish = undefined;
      };
    },
    async send(nativeId, text) {
      const rec = records.get(nativeId);
      if (!rec) throw new PierError('session_not_found', 'missing session', 404);
      rec.received.push(text);
      return { nativeId };
    },
  };

  return { adapter, records, addSession };
}

function collectTemplateStrings(template: MatterStarterTemplate): string[] {
  const values: string[] = [
    template.audience.zh,
    template.audience.en,
    template.title.zh,
    template.title.en,
    template.subtitle.zh,
    template.subtitle.en,
    template.coordinatorHintAddon.zh,
    template.coordinatorHintAddon.en,
    template.starterPrompt.zh,
    template.starterPrompt.en,
  ];
  for (const skel of template.memorySkeletons) {
    values.push(skel.key, skel.title.zh, skel.title.en, skel.content.zh, skel.content.en);
  }
  return values;
}

test('built-in 4 starter templates satisfy strict schema, <= 80 char hints, and ordering', () => {
  const resolved = resolveStarterTemplates(BUILTIN_STARTER_TEMPLATES);
  assert.deepEqual(
    resolved.map((t) => t.id),
    [...builtinStarterTemplateIds],
  );
  assert.deepEqual(
    resolved.map((t) => t.order),
    [10, 20, 30, 40],
  );
  for (const tpl of resolved) {
    assert.doesNotThrow(() => matterStarterTemplateSchema.parse(tpl));
    assert.ok(
      tpl.coordinatorHintAddon.zh.length <= starterHintAddonMaxChars,
      `${tpl.id} zh hint length ${tpl.coordinatorHintAddon.zh.length} > ${starterHintAddonMaxChars}`,
    );
    assert.ok(
      tpl.coordinatorHintAddon.en.length <= starterHintAddonMaxChars,
      `${tpl.id} en hint length ${tpl.coordinatorHintAddon.en.length} > ${starterHintAddonMaxChars}`,
    );
    const seenKeys = new Set<string>();
    for (const mem of tpl.memorySkeletons) {
      assert.match(mem.key, matterMemoryKeyPattern);
      assert.equal(seenKeys.has(mem.key), false, `duplicate key ${mem.key}`);
      seenKeys.add(mem.key);
    }
  }
});

test('non-engineering templates (2, 3, 4) contain zero code/VCS terms in zh or en', () => {
  const nonCodeIds = new Set([
    'deep_research_and_docs',
    'inbox_triage_and_ops',
    'personal_digest_and_cron',
  ]);
  const vcsPattern =
    /\b(?:git|worktree|worktrees|pr|pull\s+request|branch|branches|commit|commits)\b|工作树|分支|提交记录/i;
  for (const tpl of BUILTIN_STARTER_TEMPLATES) {
    if (!nonCodeIds.has(tpl.id)) continue;
    for (const text of collectTemplateStrings(tpl)) {
      assert.doesNotMatch(text, vcsPattern, `Template ${tpl.id} leaked code/VCS jargon: ${text}`);
    }
  }
});

test('open-source boundary scan: starter template sources contain zero private platform literals', () => {
  // Construct forbidden patterns dynamically via char codes so the test file itself stays clean.
  const fromCodes = (...codes: number[]) => String.fromCharCode(...codes);
  const forbiddenPatterns = [
    fromCodes(0x98de, 0x4e66),
    `\\b${fromCodes(0x6c, 0x61, 0x72, 0x6b)}\\b`,
    `\\b${fromCodes(0x66, 0x65, 0x69, 0x73, 0x68, 0x75)}\\b`,
    `\\b${fromCodes(0x6f, 0x6e, 0x69, 0x74)}\\b`,
    fromCodes(0x40, 0x61, 0x64, 0x2d, 0x61, 0x75, 0x64, 0x69, 0x74),
    fromCodes(0x62, 0x79, 0x74, 0x65, 0x64, 0x61, 0x6e, 0x63, 0x65),
  ];
  const forbiddenRegex = new RegExp(forbiddenPatterns.join('|'), 'i');
  const filesToScan = [
    'src/starter-templates.ts',
    'src/starter-templates-data.ts',
    'src/routes/bootstrap.ts',
    'src/tools-templates.ts',
    'src/cli-templates.ts',
    'src/web/MatterStarterPicker.tsx',
    'src/web/styles/starter-picker.css',
    'src/web/MatterQuickCreateAssist.tsx',
    'src/web/MatterCreateForm.tsx',
  ];
  for (const rel of filesToScan) {
    const content = readFileSync(join(pluginRoot, rel), 'utf8');
    assert.doesNotMatch(content, forbiddenRegex, `Forbidden private term detected in ${rel}`);
  }
});

test('resolveStarterTemplates supports override/append and fails fast on invalid overlays', () => {
  const overrideOverlay: MatterStarterTemplateOverlay = {
    id: 'inbox_triage_and_ops',
    mode: 'override',
    template: {
      title: { zh: '渠道静默分诊自定义版', en: 'Custom Channel Triage' },
      defaultPolicy: { defaultMaxAutoRounds: 5 },
      coordinatorHintAddon: {
        zh: '优先静默聚合与知识库检索，对外答复先确认。',
        en: 'Batch inbound quietly and confirm before replying.',
      },
    },
  };
  const appendOverlay: MatterStarterTemplateOverlay = {
    id: 'custom_ops_runbook',
    mode: 'append',
    template: {
      id: 'custom_ops_runbook',
      category: 'channel_ops',
      order: 15,
      audience: { zh: '值班运营', en: 'On-call Ops' },
      title: { zh: '值班排障手册', en: 'Incident Runbook' },
      subtitle: {
        zh: '按检查清单定位告警并汇总复盘',
        en: 'Follow checklists and write postmortems',
      },
      memorySkeletons: [
        {
          key: 'runbook-steps',
          title: { zh: '排障步骤', en: 'Runbook Steps' },
          content: {
            zh: '先看状态面板，再确认影响范围。',
            en: 'Check status first, then blast radius.',
          },
        },
      ],
      defaultPolicy: { defaultMaxAutoRounds: 10, autoWakeSupervisors: true },
      coordinatorHintAddon: {
        zh: '按值班手册排查并记录时间线，变更前先人工确认。',
        en: 'Follow runbook timeline; confirm before making changes.',
      },
      starterPrompt: {
        zh: '请先读取值班手册共享记忆。',
        en: 'Read the runbook shared memory first.',
      },
      recommendedPlugins: ['notify'],
    },
  };

  const merged = resolveStarterTemplates(BUILTIN_STARTER_TEMPLATES, [
    overrideOverlay,
    appendOverlay,
  ]);
  assert.equal(merged.length, 5);
  assert.deepEqual(
    merged.map((t) => t.id),
    [
      'parallel_engineering',
      'custom_ops_runbook',
      'deep_research_and_docs',
      'inbox_triage_and_ops',
      'personal_digest_and_cron',
    ],
  );
  const overridden = merged.find((t) => t.id === 'inbox_triage_and_ops')!;
  assert.equal(overridden.title.en, 'Custom Channel Triage');
  assert.equal(overridden.defaultPolicy.defaultMaxAutoRounds, 5);
  // Preserves unspecified policy fields from built-in template.
  assert.equal(overridden.defaultPolicy.defaultPermissionMode, 'ask');

  // Oversized coordinatorHintAddon (> 80 chars) fails fast without silent truncation.
  assert.throws(() =>
    resolveStarterTemplates(BUILTIN_STARTER_TEMPLATES, [
      {
        id: 'parallel_engineering',
        mode: 'override',
        template: {
          coordinatorHintAddon: {
            zh: '超'.repeat(81),
            en: 'Short English hint.',
          },
        },
      },
    ]),
  );
  assert.throws(() =>
    resolveStarterTemplates(BUILTIN_STARTER_TEMPLATES, [
      {
        id: 'parallel_engineering',
        mode: 'override',
        template: {
          coordinatorHintAddon: {
            zh: '短中文提示。',
            en: 'a'.repeat(81),
          },
        },
      },
    ]),
  );
  // Invalid memory skeleton key fails fast.
  assert.throws(() =>
    resolveStarterTemplates(BUILTIN_STARTER_TEMPLATES, [
      {
        id: 'deep_research_and_docs',
        mode: 'override',
        template: {
          memorySkeletons: [
            {
              key: 'INVALID KEY!',
              title: { zh: '标题', en: 'Title' },
              content: { zh: '内容', en: 'Content' },
            },
          ],
        },
      },
    ]),
  );
  // Empty localized copy fails fast.
  assert.throws(() =>
    resolveStarterTemplates(BUILTIN_STARTER_TEMPLATES, [
      {
        id: 'deep_research_and_docs',
        mode: 'override',
        template: {
          title: { zh: '   ', en: 'Title' },
        },
      },
    ]),
  );
  // Append colliding with an existing template ID fails closed.
  assert.throws(
    () =>
      resolveStarterTemplates(BUILTIN_STARTER_TEMPLATES, [
        {
          id: 'parallel_engineering',
          mode: 'append',
          template: BUILTIN_STARTER_TEMPLATES[0],
        },
      ]),
    /collides with an existing template/,
  );
  // Duplicate overlay IDs within the same batch fail closed (no silent last-wins).
  assert.throws(
    () =>
      resolveStarterTemplates(BUILTIN_STARTER_TEMPLATES, [
        {
          id: 'inbox_triage_and_ops',
          mode: 'override',
          template: { title: { zh: '覆盖一', en: 'Override One' } },
        },
        {
          id: 'inbox_triage_and_ops',
          mode: 'override',
          template: { title: { zh: '覆盖二', en: 'Override Two' } },
        },
      ]),
    /Duplicate starter template overlay id/,
  );
  // Append with incomplete template fails fast.
  assert.throws(() =>
    resolveStarterTemplates(BUILTIN_STARTER_TEMPLATES, [
      {
        id: 'incomplete_custom',
        mode: 'append',
        template: {
          title: { zh: '不完整', en: 'Incomplete' },
        },
      },
    ]),
  );
});

test('programmatic starterTemplates fails fast while host.options isolates bad overlays and logs structurally', async (t) => {
  // 1. Programmatic plugin option construction still fails synchronously and explicitly.
  assert.throws(() =>
    createMattersPlugin({
      starterTemplates: [
        {
          id: 'parallel_engineering',
          mode: 'override',
          template: {
            coordinatorHintAddon: { zh: 'x'.repeat(85), en: 'ok' },
          },
        },
      ],
    }),
  );
  assert.throws(() =>
    createMattersPlugin({
      starterTemplates: [
        {
          id: 'parallel_engineering',
          mode: 'append',
          template: BUILTIN_STARTER_TEMPLATES[0],
        },
      ],
    }),
  );
  assert.throws(() =>
    createMattersPlugin({
      starterTemplates: [
        {
          id: 'inbox_triage_and_ops',
          mode: 'override',
          template: { title: { zh: '一', en: 'One' } },
        },
        {
          id: 'inbox_triage_and_ops',
          mode: 'override',
          template: { title: { zh: '二', en: 'Two' } },
        },
      ],
    }),
  );

  // 2. Unit-level fault isolation helper skips bad entries and keeps builtins + valid overlays intact.
  const secretBody = 'PRIVATE_PROMPT_BODY_SHOULD_NEVER_LOG';
  const failures: StarterTemplateOverlayFailure[] = [];
  const isolated = resolveStarterTemplatesFaultIsolated(
    BUILTIN_STARTER_TEMPLATES,
    [
      // Valid override
      {
        id: 'inbox_triage_and_ops',
        mode: 'override',
        template: { title: { zh: '合法覆写分诊', en: 'Valid Override Triage' } },
      },
      // Bad #1: oversized hint + secret prompt body
      {
        id: 'parallel_engineering',
        mode: 'override',
        template: {
          coordinatorHintAddon: { zh: '超'.repeat(85), en: 'ok' },
          starterPrompt: { zh: secretBody, en: secretBody },
        },
      },
      // Bad #2: mode='append' collides with built-in ID
      {
        id: 'deep_research_and_docs',
        mode: 'append',
        template: BUILTIN_STARTER_TEMPLATES[1],
      },
      // Bad #3: duplicate overlay ID in same batch
      {
        id: 'inbox_triage_and_ops',
        mode: 'override',
        template: { title: { zh: '重复覆写', en: 'Duplicate Override' } },
      },
      // Valid append
      {
        id: 'custom_review_board',
        mode: 'append',
        template: {
          id: 'custom_review_board',
          category: 'personal_ops',
          order: 25,
          audience: { zh: '负责人', en: 'Leads' },
          title: { zh: '决策评审板', en: 'Decision Board' },
          subtitle: { zh: '汇总提案与决议结论', en: 'Collect proposals and decisions' },
          memorySkeletons: [
            {
              key: 'decision-log',
              title: { zh: '决议台账', en: 'Decision Log' },
              content: { zh: '记录议题、选项与最终结论。', en: 'Log topic, options, and outcome.' },
            },
          ],
          defaultPolicy: { defaultMaxAutoRounds: 6, autoWakeSupervisors: true },
          coordinatorHintAddon: {
            zh: '整理决策议题与利弊选项，待拍板前不擅自执行。',
            en: 'Summarize decision options clearly; wait for approval.',
          },
          starterPrompt: {
            zh: '请先读取决议台账共享记忆。',
            en: 'Read the decision log shared memory first.',
          },
          recommendedPlugins: ['notify'],
        },
      },
    ],
    (failure) => failures.push(failure),
  );
  assert.equal(isolated.length, 5);
  assert.equal(
    isolated.find((item) => item.id === 'inbox_triage_and_ops')?.title.en,
    'Valid Override Triage',
  );
  assert.ok(isolated.some((item) => item.id === 'custom_review_board'));
  assert.deepEqual(
    failures.map((f) => ({ index: f.index, id: f.id })),
    [
      { index: 1, id: 'parallel_engineering' },
      { index: 2, id: 'deep_research_and_docs' },
      { index: 3, id: 'inbox_triage_and_ops' },
    ],
  );
  for (const failure of failures) {
    assert.equal(failure.reason.includes(secretBody), false, 'failure reason must never leak body');
  }

  // 3. Real plugin activation via host.options.starterTemplates isolates bad entries without breaking Matters.
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-tpl-host-isolate-'));
  const workDir = join(dir, 'repo');
  mkdirSync(workDir, { recursive: true });
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const logged: Array<{ level: string; event: string; meta?: Record<string, unknown> }> = [];
  const registeredRoutes: Array<(api: unknown) => void> = [];
  const plugin = createMattersPlugin();
  const handle = await plugin.server!({
    stateDir: dir,
    options: {
      starterTemplates: [
        {
          id: 'inbox_triage_and_ops',
          mode: 'override',
          template: { title: { zh: '宿主合法覆写', en: 'Host Valid Override' } },
        },
        {
          id: 'parallel_engineering',
          mode: 'override',
          template: {
            coordinatorHintAddon: { zh: 'x'.repeat(85), en: 'ok' },
            starterPrompt: { zh: secretBody, en: secretBody },
          },
        },
        {
          id: 'deep_research_and_docs',
          mode: 'append',
          template: BUILTIN_STARTER_TEMPLATES[1],
        },
        {
          id: 'inbox_triage_and_ops',
          mode: 'override',
          template: { title: { zh: '重复条目', en: 'Duplicate Entry' } },
        },
      ],
    },
    log(level: string, event: string, meta?: Record<string, unknown>) {
      logged.push({ level, event, meta });
    },
    readOperation: async () => undefined,
    registerAgentTool: () => {},
    registerRoutingScopeAuthorizer: () => {},
    registerDefaultPermissionModeResolver: () => {},
    registerAttentionProvider: () => {},
    registerCreatePromptContributor: () => {},
    registerSendPromptContributor: () => {},
    onEvent: () => () => {},
    onHumanSend: () => () => {},
    onHumanSendLifecycle: () => () => {},
    onSessionCreated: () => () => {},
    registerRoutes: (fn: (api: unknown) => void) => {
      registeredRoutes.push(fn);
    },
    notifyWorkspaceChange: () => {},
    getRequestPrincipal: () => undefined,
    authorizeResource: async () => true,
    listSessions: async () => ({ sessions: [] }),
  } as never);
  t.after(async () => {
    await handle?.close?.();
  });

  // Plugin activated cleanly, registered routes, and emitted 3 structured error logs without leaking content.
  assert.equal(registeredRoutes.length, 1);
  const overlayLogs = logged.filter(
    (entry) =>
      entry.level === 'error' && entry.event === 'matters.starter_template_overlay_invalid',
  );
  assert.equal(overlayLogs.length, 3);
  assert.deepEqual(
    overlayLogs.map((entry) => ({ index: entry.meta?.index, id: entry.meta?.id })),
    [
      { index: 1, id: 'parallel_engineering' },
      { index: 2, id: 'deep_research_and_docs' },
      { index: 3, id: 'inbox_triage_and_ops' },
    ],
  );
  assert.equal(JSON.stringify(overlayLogs).includes(secretBody), false);

  // Verify the registered GET /matters/templates handler serves all 4 built-ins with the valid override applied.
  let templatesHandler:
    | ((req: unknown) => Promise<{ templates: MatterStarterTemplate[] }>)
    | undefined;
  const fakeApi = {
    get(path: string, ...handlers: unknown[]) {
      if (path === '/matters/templates') {
        templatesHandler = handlers.at(-1) as typeof templatesHandler;
      }
    },
    post() {},
    patch() {},
    put() {},
    delete() {},
  };
  registeredRoutes[0](fakeApi);
  assert.ok(templatesHandler);
  const served = await templatesHandler({});
  assert.equal(served.templates.length, 4);
  assert.equal(
    served.templates.find((item) => item.id === 'inbox_triage_and_ops')?.title.en,
    'Host Valid Override',
  );
});

test(
  'HTTP, MCP, bootstrap overrides, persistence across restart, zero-injection guards, and pure environment',
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-tpl-e2e-'));
    const workDir = join(dir, 'repo');
    mkdirSync(workDir, { recursive: true });
    const fake = createFakeAdapter(workDir);
    const standaloneRec = fake.addSession('Standalone Session', workDir);
    const organizeRec = fake.addSession('Organize Member Session', workDir);
    const modeARec = fake.addSession('In-Place Lead Session', workDir);

    const startInstance = async (overlays?: readonly MatterStarterTemplateOverlay[]) => {
      const service = new PierService(
        [{ adapter: fake.adapter, source: workDir, label: 'Codex' }],
        () => true,
      );
      const journal = new SendJournal(dir);
      const server = buildServer({
        service,
        journal,
        // Pure environment: ONLY @ai-pier/plugin-matters, zero recommended plugins installed.
        plugins: [createMattersPlugin({ coalesceMs: 50, starterTemplates: overlays })],
      });
      const base = await server.listen({ host: '127.0.0.1', port: 0 });
      const client = new PierClient({ baseUrl: base, token: journal.token });
      const matters = new MattersClient(client);
      return { server, base, token: journal.token, client, matters };
    };

    let inst = await startInstance();
    t.after(async () => {
      await inst.server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const sessions = (await inst.client.list()).sessions;
    const standaloneId = sessions.find((s) => s.nativeId === standaloneRec.session.nativeId)!.id;
    const organizeId = sessions.find((s) => s.nativeId === organizeRec.session.nativeId)!.id;
    const modeAId = sessions.find((s) => s.nativeId === modeARec.session.nativeId)!.id;

    // 1. GET /api/matters/templates returns all 4 built-in templates.
    const templates = await inst.matters.listTemplates();
    assert.deepEqual(
      templates.map((item) => item.id),
      [...builtinStarterTemplateIds],
    );

    // 2. Single-session share token is blocked with 403 on GET /api/matters/templates.
    const share = await inst.client.createSessionShare(standaloneId, {
      password: 'share-secret-pass',
      mode: 'read-only',
    });
    const shareLogin = await inst.client.loginShare(share.id, 'share-secret-pass');
    const shareRes = await fetch(`${inst.base}/api/matters/templates`, {
      headers: { Authorization: `Bearer ${shareLogin.token}` },
    });
    assert.equal(shareRes.status, 403);

    // 3. MCP matter_templates tool is read-only and routes to GET /api/matters/templates.
    const mcpTemplatesTool = matterTools.find((tool) => tool.name === 'matter_templates');
    assert.ok(mcpTemplatesTool);
    assert.equal(mcpTemplatesTool.access, 'read');
    assert.equal(mcpTemplatesTool.annotations?.readOnlyHint, true);
    const mcpRes = await mcpTemplatesTool.handler(
      {},
      {
        access: 'read',
        request: async (req) => {
          assert.equal(req.method, 'GET');
          assert.equal(req.url, '/api/matters/templates');
          return { templates };
        },
      },
    );
    assert.deepEqual((mcpRes as { templates: MatterStarterTemplate[] }).templates.length, 4);

    // 4. Invalid templateId returns 400 invalid_template.
    await assert.rejects(
      () =>
        inst.matters.bootstrapMatter({
          title: 'Bad Template',
          templateId: 'non_existent_template',
        }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 400 && err.code === 'invalid_template',
    );

    // 5. All 4 templates can be created in a pure environment with zero recommended plugins installed.
    for (const tplId of builtinStarterTemplateIds) {
      const created = await inst.matters.bootstrapMatter({
        title: `Pure ${tplId}`,
        templateId: tplId,
        locale: 'en',
      });
      assert.equal(created.templateId, tplId);
      const tpl = templates.find((item) => item.id === tplId)!;
      assert.equal(created.memories?.length, tpl.memorySkeletons.length);
      assert.equal(
        created.matter.policy.defaultMaxAutoRounds,
        tpl.defaultPolicy.defaultMaxAutoRounds,
      );
      assert.equal(
        created.matter.policy.defaultPermissionMode,
        tpl.defaultPolicy.defaultPermissionMode,
      );
    }

    // 6. Mode B (launchCoordinator) with templateId: single-turn hint add-on injection only.
    const modeB = await inst.matters.bootstrapMatter({
      title: 'Research Track',
      templateId: 'deep_research_and_docs',
      launchCoordinator: true,
      locale: 'en',
      cwd: workDir,
    });
    assert.ok(modeB.coordinatorSessionId);
    const researchTpl = templates.find((t) => t.id === 'deep_research_and_docs')!;
    assert.equal(modeB.coordinatorHint, researchTpl.coordinatorHintAddon.en);
    const modeBCoordNative = modeB.receipt!.nativeId;
    const modeBRec = fake.records.get(modeBCoordNative)!;
    assert.equal(modeBRec.received.length, 1);
    assert.ok(modeBRec.received[0].includes(researchTpl.starterPrompt.en));
    assert.ok(modeBRec.received[0].includes('<pier-matter>'));
    assert.ok(modeBRec.received[0].includes(researchTpl.coordinatorHintAddon.en));

    // Second turn on Mode B coordinator must NOT re-inject <pier-matter> or coordinatorHintAddon.
    await inst.client.send(modeB.coordinatorSessionId!, 'Second turn follow-up', randomUUID());
    assert.equal(modeBRec.received.length, 2);
    assert.equal(modeBRec.received[1], 'Second turn follow-up');
    assert.equal(modeBRec.received[1].includes('<pier-matter>'), false);
    assert.equal(modeBRec.received[1].includes(researchTpl.coordinatorHintAddon.en), false);

    // 7. Explicit params override template defaults (prompt, policy, initialMemories edited subset).
    const editedMemories = [
      {
        key: 'audience-and-goal',
        title: 'Custom Audience Title',
        content: 'Edited custom content for audience.',
      },
      {
        key: 'evidence-and-facts',
        title: 'Custom Evidence Title',
        content: 'Primary sources verified weekly.',
      },
    ];
    const overridden = await inst.matters.bootstrapMatter({
      title: 'Edited Research Matter',
      templateId: 'deep_research_and_docs',
      summary: 'User explicit summary',
      prompt: 'User explicit opening prompt',
      cwd: workDir,
      locale: 'zh',
      policy: {
        defaultMaxAutoRounds: 3,
        autoWakeSupervisors: false,
        defaultPermissionMode: 'read-only',
      },
      initialMemories: editedMemories,
    });
    assert.equal(overridden.matter.summary, 'User explicit summary');
    assert.equal(overridden.matter.policy.defaultMaxAutoRounds, 3);
    assert.equal(overridden.matter.policy.autoWakeSupervisors, false);
    assert.equal(overridden.matter.policy.defaultPermissionMode, 'read-only');
    assert.deepEqual(
      overridden.memories?.map((m) => ({ key: m.key, title: m.title, content: m.content })),
      editedMemories,
    );
    const overriddenNative = overridden.receipt!.nativeId;
    const overriddenRec = fake.records.get(overriddenNative)!;
    assert.ok(overriddenRec.received[0].startsWith('User explicit opening prompt'));

    // Empty initialMemories array explicitly suppresses template skeletons.
    const emptyMemMatter = await inst.matters.bootstrapMatter({
      title: 'Zero Memories Matter',
      templateId: 'personal_digest_and_cron',
      initialMemories: [],
    });
    assert.equal(emptyMemMatter.memory, undefined);
    assert.equal(emptyMemMatter.memories, undefined);
    assert.equal((await inst.matters.getMatterMemory(emptyMemMatter.matter.id)).own.length, 0);

    // 8. Standalone session & organize-mode member receive ZERO injection.
    await inst.matters.assignSessionMatter(overridden.matter.id, {
      sessionId: organizeId,
      role: 'member',
      contextMode: 'organize',
    });
    await inst.client.send(standaloneId, 'Standalone plain message', randomUUID());
    assert.equal(standaloneRec.received.at(-1), 'Standalone plain message');
    await inst.client.send(organizeId, 'Organize plain message', randomUUID());
    assert.equal(organizeRec.received.at(-1), 'Organize plain message');

    // 9. Mode A (in-place promotion) persists pendingHintAddon across daemon restart and injects ONCE.
    const opsTpl = templates.find((t) => t.id === 'inbox_triage_and_ops')!;
    const modeA = await inst.matters.bootstrapMatter({
      title: 'Triage Desk',
      templateId: 'inbox_triage_and_ops',
      coordinatorSessionId: modeAId,
      locale: 'en',
    });
    assert.ok(modeA.coordinatorHint?.includes(opsTpl.coordinatorHintAddon.en));

    // Restart daemon (brand new instance reading persisted SQLite) AND apply an overlay.
    await inst.server.close();
    inst = await startInstance([
      {
        id: 'inbox_triage_and_ops',
        mode: 'override',
        template: {
          title: { zh: '覆盖后的渠道分诊', en: 'Overridden Channel Triage' },
        },
      },
    ]);

    // Verify persisted edited memories survived restart identically.
    const persistedMem = await inst.matters.getMatterMemory(overridden.matter.id);
    assert.deepEqual(
      persistedMem.own
        .map((m) => ({ key: m.key, title: m.title, content: m.content }))
        .sort((a, b) => a.key.localeCompare(b.key)),
      [...editedMemories].sort((a, b) => a.key.localeCompare(b.key)),
    );

    // Verify overlay is active on GET /api/matters/templates.
    const overlaidList = await inst.matters.listTemplates();
    assert.equal(
      overlaidList.find((t) => t.id === 'inbox_triage_and_ops')?.title.en,
      'Overridden Channel Triage',
    );

    // First message to Mode A coordinator AFTER restart receives <pier-matter> + addon ONCE.
    await inst.client.send(modeAId, 'First turn after restart', randomUUID());
    assert.equal(modeARec.received.length, 1);
    assert.ok(modeARec.received[0].includes('<pier-matter>'));
    assert.ok(modeARec.received[0].includes(opsTpl.coordinatorHintAddon.en));

    // Second message to Mode A coordinator receives zero injection.
    await inst.client.send(modeAId, 'Second turn after restart', randomUUID());
    assert.equal(modeARec.received.length, 2);
    assert.equal(modeARec.received[1], 'Second turn after restart');

    // Restart again WITHOUT overlay -> cleanly restores open-source neutral default.
    await inst.server.close();
    inst = await startInstance();
    const restoredList = await inst.matters.listTemplates();
    assert.equal(
      restoredList.find((t) => t.id === 'inbox_triage_and_ops')?.title.en,
      'Silent Inbox Triage & Q&A',
    );
  },
);

test(
  'CLI pier matter templates and pier matter start --template work end-to-end with explicit overrides',
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-tpl-cli-'));
    const workDir = join(dir, 'repo');
    mkdirSync(workDir, { recursive: true });
    const fake = createFakeAdapter(workDir);
    const existingRec = fake.addSession('CLI Promote Candidate', workDir);

    const service = new PierService(
      [{ adapter: fake.adapter, source: workDir, label: 'Codex' }],
      () => true,
    );
    const journal = new SendJournal(dir);
    const server = buildServer({
      service,
      journal,
      plugins: [createMattersPlugin({ coalesceMs: 50 })],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const port = new URL(base).port;
    t.after(async () => {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const existingId = (await client.list()).sessions.find(
      (s) => s.nativeId === existingRec.session.nativeId,
    )!.id;

    const cliEnv = {
      ...process.env,
      HOME: dir,
      PIER_STATE_DIR: dir,
      PIER_PORT: port,
      PIER_PLUGINS: resolve('plugins/matters'),
    };
    const runCli = (args: string[]) =>
      execFileAsync(process.execPath, [cliEntry, ...args], {
        env: cliEnv,
        cwd: workDir,
      });

    // 1. pier matter templates --json & human-readable output
    const tplJson = await runCli(['matter', 'templates', '--json']);
    const parsedList = JSON.parse(tplJson.stdout) as { templates: MatterStarterTemplate[] };
    assert.deepEqual(
      parsedList.templates.map((item) => item.id),
      [...builtinStarterTemplateIds],
    );

    const tplHuman = await runCli(['matter', 'templates', '--locale', 'en']);
    assert.match(tplHuman.stdout, /parallel_engineering \| Parallel Engineering & Review/);
    assert.match(tplHuman.stdout, /personal_digest_and_cron \| Personal Digest & Scheduled Checks/);

    // 2. pier matter start "<title>" --template deep_research_and_docs --locale en
    const startDefault = await runCli([
      'matter',
      'start',
      'Q1 Competitive Brief',
      '--template',
      'deep_research_and_docs',
      '--locale',
      'en',
      '--cwd',
      workDir,
    ]);
    const startDefaultJson = JSON.parse(startDefault.stdout) as {
      matter: {
        id: string;
        policy: { defaultMaxAutoRounds: number; defaultPermissionMode?: string };
      };
      coordinatorSessionId?: string;
      receipt?: { nativeId: string };
      memories?: Array<{ key: string }>;
    };
    assert.ok(startDefaultJson.coordinatorSessionId);
    assert.ok(startDefaultJson.receipt?.nativeId);
    assert.equal(startDefaultJson.matter.policy.defaultMaxAutoRounds, 12);
    assert.equal(startDefaultJson.matter.policy.defaultPermissionMode, 'auto');
    assert.deepEqual(
      startDefaultJson.memories?.map((m) => m.key),
      ['audience-and-goal', 'evidence-and-facts', 'deliverable-spec'],
    );
    assert.ok(
      fake.records
        .get(startDefaultJson.receipt.nativeId)!
        .received[0].includes('Read the shared memory and scan existing notes'),
    );

    // 3. Explicit CLI flags override template defaults and preserve --memory compatibility.
    const startOverride = await runCli([
      'matter',
      'start',
      'Overridden Engineering',
      '--template',
      'parallel_engineering',
      '--prompt',
      'Run explicit architecture check',
      '--max-auto-rounds',
      '4',
      '--permission-mode',
      'read-only',
      '--no-auto-wake',
      '--memory',
      'Extra context note',
      '--cwd',
      workDir,
    ]);
    const startOverrideJson = JSON.parse(startOverride.stdout) as {
      matter: {
        id: string;
        policy: {
          defaultMaxAutoRounds: number;
          autoWakeSupervisors: boolean;
          defaultPermissionMode?: string;
        };
      };
      coordinatorSessionId?: string;
    };
    assert.equal(startOverrideJson.matter.policy.defaultMaxAutoRounds, 4);
    assert.equal(startOverrideJson.matter.policy.autoWakeSupervisors, false);
    assert.equal(startOverrideJson.matter.policy.defaultPermissionMode, 'read-only');
    const overrideMem = await matters.getMatterMemory(startOverrideJson.matter.id);
    assert.ok(
      overrideMem.own.some((m) => m.key === 'context' && m.content === 'Extra context note'),
    );
    assert.ok(overrideMem.own.some((m) => m.key === 'workspace-boundaries'));

    // 4. --template + --session promotes existing session in-place and appends coordinatorHintAddon.
    const startPromote = await runCli([
      'matter',
      'start',
      'In-Place Digest',
      '--template',
      'personal_digest_and_cron',
      '--session',
      existingId,
      '--locale',
      'zh',
    ]);
    const startPromoteJson = JSON.parse(startPromote.stdout) as {
      coordinatorSessionId?: string;
      coordinatorHint?: string;
    };
    assert.equal(startPromoteJson.coordinatorSessionId, existingId);
    assert.match(startPromoteJson.coordinatorHint ?? '', /定时巡检只读汇总进展/);
  },
);
