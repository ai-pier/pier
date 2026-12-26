import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { text as readText } from 'node:stream/consumers';
import { randomUUID } from 'node:crypto';
import { InvalidArgumentError, Option } from 'commander';
import {
  conversationLimits,
  sessionSearchScopes,
  type SessionSearchScope,
} from '@ai-pier/core/agent-view';
import {
  agentIdPattern,
  disallowedToolNamePattern,
  nativeIdPattern,
  peerMessageReplyModes,
  type PeerMessageReplyMode,
  pierMcpAccessModes,
  providerIdPattern,
  sessionMentionModes,
  type PierMcpAccess,
  type ReplySettings,
  type SessionMention,
  type SessionMentionMode,
} from '@ai-pier/core';

import type { CliContext } from './cli.ts';
import { registerMcpCommand } from './cli-mcp.ts';
import { countOption } from './cli-options.ts';

function normalizeDirPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed === '/' || trimmed === '\\') return trimmed;
  return trimmed.replace(/[/\\]+$/, '');
}

function buildCwdCandidates(filterDir: string): string[] {
  const candidates = new Set<string>();
  const raw = normalizeDirPrefix(filterDir);
  if (raw) candidates.add(raw);
  const resolved = normalizeDirPrefix(resolve(filterDir));
  if (resolved) candidates.add(resolved);
  if (resolved && existsSync(resolved)) {
    try {
      const real = normalizeDirPrefix(realpathSync(resolved));
      if (real) candidates.add(real);
    } catch {
      /* ignore realpath errors */
    }
  }
  return [...candidates];
}

function matchesCwdFilter(sessionCwd: string | undefined, candidates: readonly string[]): boolean {
  if (!sessionCwd) return false;
  const normalized = normalizeDirPrefix(sessionCwd);
  if (!normalized) return false;
  const fold = process.platform === 'win32';
  const target = fold ? normalized.toLowerCase() : normalized;
  for (const rawCandidate of candidates) {
    const candidate = fold ? rawCandidate.toLowerCase() : rawCandidate;
    if (candidate === '/' || candidate === '\\') {
      if (target.startsWith(candidate)) return true;
      continue;
    }
    if (
      target === candidate ||
      target.startsWith(candidate + '/') ||
      target.startsWith(candidate + '\\')
    ) {
      return true;
    }
  }
  return false;
}

export function registerSessionsCommands(cli: CliContext) {
  const { program, client, output } = cli;
  program
    .command('find [query]')
    .description(
      '从授权目录中按标题、项目、会话 ID 或对话正文查找（有关键词时默认同时检索元数据与正文，默认列出最近 10 条）',
    )
    .addOption(
      new Option('--agent <agent>', '限定原生来源').argParser((id) => {
        if (!agentIdPattern.test(id)) throw new InvalidArgumentError('无效的运行时 ID');
        return id;
      }),
    )
    .addOption(
      new Option(
        '--scope <scope>',
        '检索范围：all（元数据与对话正文）、meta（仅元数据）、content（仅对话正文）',
      ).choices([...sessionSearchScopes]),
    )
    .option('--cwd <dir>', '按工作目录过滤（精确匹配目录或其子目录）')
    .option('--limit <n>', '最多返回的匹配条数', countOption(conversationLimits.maxMatches))
    .option('--workspace', '检索配对工作区中的所有设备')
    .option('--device <id>', '限定工作区设备 ID')
    .option('--cursor <cursor>', '继续查看上次工作区检索的下一页')
    .option('--if-revision <revision>', '复核同一页检索，未变化时仅返回版本')
    .action(
      async (
        query: string | undefined,
        opts: {
          agent?: string;
          scope?: SessionSearchScope;
          cwd?: string;
          limit?: number;
          workspace?: boolean;
          device?: string;
          cursor?: string;
          ifRevision?: string;
        },
      ) => {
        const cwdCandidates = opts.cwd ? buildCwdCandidates(opts.cwd) : undefined;
        const effectiveLimit = opts.limit ?? conversationLimits.defaultMatches;
        const fetchLimit = cwdCandidates ? conversationLimits.maxMatches : opts.limit;
        const hasQuery = Boolean(query && query.trim());
        const effectiveScope: SessionSearchScope = opts.scope ?? (hasQuery ? 'all' : 'meta');
        if (opts.workspace || opts.device || opts.cursor || opts.ifRevision) {
          const result = await client().findWorkspaceSessions(query, {
            ...(opts.agent !== undefined && { agent: opts.agent }),
            ...(effectiveScope !== 'meta' && { scope: effectiveScope }),
            ...(fetchLimit !== undefined && { limit: fetchLimit }),
            ...(opts.device !== undefined && { deviceId: opts.device }),
            ...(opts.cursor !== undefined && { cursor: opts.cursor }),
            ...(opts.ifRevision !== undefined && { ifRevision: opts.ifRevision }),
          });
          if (cwdCandidates && result.changed) {
            const filtered = result.sessions.filter((s) => matchesCwdFilter(s.cwd, cwdCandidates));
            const sliced = filtered.slice(0, effectiveLimit);
            const filteredContent = result.contentMatches
              ?.filter((m) => matchesCwdFilter(m.cwd, cwdCandidates))
              .slice(0, effectiveLimit);
            output({
              ...result,
              sessions: sliced,
              ...(filteredContent !== undefined && { contentMatches: filteredContent }),
              totalMatches: filtered.length,
              omittedMatches: Math.max(0, filtered.length - sliced.length),
            });
            return;
          }
          output(result);
          return;
        }
        const result = await client().find(query, {
          ...(opts.agent !== undefined && { agent: opts.agent }),
          ...(effectiveScope !== 'meta' && { scope: effectiveScope }),
          ...(fetchLimit !== undefined && { limit: fetchLimit }),
        });
        if (cwdCandidates) {
          const filtered = result.sessions.filter((s) => matchesCwdFilter(s.cwd, cwdCandidates));
          const sliced = filtered.slice(0, effectiveLimit);
          const filteredContent = result.contentMatches
            ?.filter((m) => matchesCwdFilter(m.cwd, cwdCandidates))
            .slice(0, effectiveLimit);
          output({
            ...result,
            sessions: sliced,
            ...(filteredContent !== undefined && { contentMatches: filteredContent }),
            totalMatches: filtered.length,
            omittedMatches: Math.max(0, filtered.length - sliced.length),
          });
          return;
        }
        output(result);
      },
    );
  program
    .command('workspace-devices')
    .description('查看配对工作区的设备、在线状态和已发布会话数')
    .option('--if-revision <revision>', '复核上次读取，未变化时仅返回版本')
    .action(async ({ ifRevision }) => output(await client().workspaceDevices({ ifRevision })));
  program
    .command('read <session>')
    .description('读取最近几段对话、工具摘要与当前可发送状态，默认 2 段')
    .option('--turns <n>', '读取最近 1 至 10 段', countOption(conversationLimits.maxTurns))
    .option(
      '--tail <n>',
      '读取最近 1 至 10 段（--turns 的兼容别名）',
      countOption(conversationLimits.maxTurns),
    )
    .option('--workspace', '通过配对中心读取工作区检索返回的完整会话 ID')
    .option('--if-revision <revision>', '复核上次读取，未变化时仅返回版本')
    .action(
      async (
        id: string,
        opts: { turns?: number; tail?: number; workspace?: boolean; ifRevision?: string },
      ) => {
        if (opts.turns !== undefined && opts.tail !== undefined && opts.turns !== opts.tail) {
          throw new InvalidArgumentError('--turns 与 --tail 指定了不同的值，请只传其一');
        }
        const readOptions = {
          ...(opts.turns !== undefined || opts.tail !== undefined
            ? { turns: opts.turns ?? opts.tail }
            : {}),
          ...(opts.ifRevision !== undefined && { ifRevision: opts.ifRevision }),
        };
        output(
          opts.workspace
            ? await client().readWorkspaceConversation(id, readOptions)
            : await client().readConversation(id, readOptions),
        );
      },
    );
  registerMcpCommand(cli);
  function parseHintOption(value: string, prev: Record<string, string>): Record<string, string> {
    const eq = value.indexOf('=');
    if (eq <= 0) {
      throw new InvalidArgumentError('hint 格式必须为 key=value，且 key 不能为空');
    }
    const key = value.slice(0, eq);
    const val = value.slice(eq + 1);
    if (key.length > 512 || val.length > 512) {
      throw new InvalidArgumentError('hint 键值长度不能超过 512 个字符');
    }
    const next = { ...prev, [key]: val };
    if (Object.keys(next).length > 16) {
      throw new InvalidArgumentError('hint 最多允许 16 个键值');
    }
    return next;
  }

  function parseDisallowedToolOption(value: string, prev: string[]): string[] {
    if (!disallowedToolNamePattern.test(value)) {
      throw new InvalidArgumentError(`无效的工具名称: ${value}`);
    }
    return prev.includes(value) ? prev : [...prev, value];
  }

  program
    .command('resolve')
    .description('按原生会话 ID 或运行时提示瞬时解析单条会话并写入本机目录（可选增量同步到中心）')
    .requiredOption('--agent <agent>', '目标运行时 ID（如 codex、claude）', (id) => {
      if (!agentIdPattern.test(id)) throw new InvalidArgumentError('无效的运行时 ID');
      return id;
    })
    .option('--native-id <id>', '原生会话 ID（直接按 ID 查找，不扫全盘）', (id) => {
      if (!nativeIdPattern.test(id)) throw new InvalidArgumentError('无效的原生会话 ID');
      return id;
    })
    .option('--hint <key=val>', '运行时解析提示键值（可重复，最多 16 个）', parseHintOption, {})
    .option('--no-sync', '仅写入本机目录，不立即同步到工作区中心')
    .action(
      async (options: {
        agent: string;
        nativeId?: string;
        hint: Record<string, string>;
        sync?: boolean;
      }) => {
        const hasHint = Object.keys(options.hint).length > 0;
        if (!options.nativeId && !hasHint) {
          throw new InvalidArgumentError('必须提供 --native-id 或至少一个 --hint key=val');
        }
        output(
          await client().resolveSession({
            agent: options.agent,
            ...(options.nativeId && { nativeId: options.nativeId }),
            ...(hasHint && { hint: options.hint }),
            ...(options.sync === false && { syncToHub: false }),
          }),
        );
      },
    );

  program
    .command('list')
    .description('输出授权范围内的会话目录（支持按 --agent、--cwd、--limit 轻量筛选）')
    .addOption(
      new Option('--agent <agent>', '按原生运行时 ID 过滤').argParser((id) => {
        if (!agentIdPattern.test(id)) throw new InvalidArgumentError('无效的运行时 ID');
        return id;
      }),
    )
    .option('--cwd <dir>', '按工作目录过滤（精确匹配目录或其子目录）')
    .option('--limit <n>', '最多返回的会话条数', countOption(10_000))
    .action(async (opts: { agent?: string; cwd?: string; limit?: number }) => {
      const result = await client().list();
      let sessions = result.sessions;
      if (opts.agent) {
        sessions = sessions.filter((s) => s.agent === opts.agent);
      }
      if (opts.cwd) {
        const candidates = buildCwdCandidates(opts.cwd);
        sessions = sessions.filter((s) => matchesCwdFilter(s.cwd, candidates));
      }
      if (opts.limit !== undefined) {
        sessions = sessions.slice(0, opts.limit);
      }
      output({ ...result, sessions });
    });
  program
    .command('show <session>')
    .description('读取指定原会话、历史和当前能力')
    .action(async (id) => output(await client().read(id)));
  program
    .command('rename <session> [title]')
    .description('重命名会话显示标题，或使用 --reset 恢复运行时原始标题')
    .option('--reset', '清除自定义标题并恢复运行时原始标题')
    .action(async (id: string, title: string | undefined, opts: { reset?: boolean }) => {
      if (opts.reset && title !== undefined) {
        throw new InvalidArgumentError('不能同时传入 <title> 与 --reset');
      }
      if (!opts.reset && title === undefined) {
        throw new InvalidArgumentError('请传入新的会话标题，或使用 --reset 恢复默认标题');
      }
      output(await client().renameSession(id, opts.reset ? null : (title ?? null)));
    });
  function parseMentionOption(value: string, prev: SessionMention[]): SessionMention[] {
    const trimmed = value.trim();
    if (!trimmed) throw new InvalidArgumentError('提及会话 ID 不能为空');
    const match = /:([a-z]+)$/.exec(trimmed);
    if (match && (sessionMentionModes as readonly string[]).includes(match[1])) {
      const id = trimmed.slice(0, match.index).trim();
      if (!id) throw new InvalidArgumentError('提及会话 ID 不能为空');
      return [...prev, { sessionId: id, mode: match[1] as SessionMentionMode }];
    }
    return [...prev, { sessionId: trimmed, mode: 'auto' }];
  }

  program
    .command('create')
    .description(
      '新建原生或代理通道 Agent 会话（支持本机及跨设备）；未显式指定权限档位时，按调用会话、通用插件策略、工作区默认与运行时原生默认的顺序继承，不会越权',
    )
    .requiredOption('--agent <agent>', '目标运行时 ID（如 codex、claude）', (id) => {
      if (!agentIdPattern.test(id)) throw new InvalidArgumentError('无效的运行时 ID');
      return id;
    })
    .option('--cwd <dir>', '工作目录绝对路径（默认当前目录）')
    .option('--device <deviceId>', '可选：在指定配对工作区设备上新建协作会话')
    .option('--provider <id>', '模型通道 ID（native 或自定义/扩展网关 ID）')
    .option('--model <model>', '可选模型名称')
    .option('--effort <effort>', '可选思考深度')
    .option(
      '--permission-mode <mode>',
      '显式权限档位；省略时依次继承调用会话（PIER_SESSION_ID）、通用插件策略与工作区默认档位，并按目标运行时能力对称映射',
    )
    .option(
      '--disallow-tool <name>',
      '按次禁用的工具名（可重复，目标运行时不支持时将显式报错）',
      parseDisallowedToolOption,
      [] as string[],
    )
    .addOption(
      new Option('--mcp <mode>', '接入 Pier MCP 访问模式').choices([...pierMcpAccessModes]),
    )
    .option(
      '--mention <sessionId[:mode]>',
      '提及关联会话（可重复，支持 :auto / :reference / :summary）',
      parseMentionOption,
      [] as SessionMention[],
    )
    .option('--text <text>', '首条消息文本（省略时从标准输入读取）')
    .option('--stdin', '强制从标准输入读取首条消息')
    .option('--request-id <uuid>', '调用者生成的幂等操作标识')
    .option('--title <title>', '可选短标题（最多 160 个字符；留空则使用运行时原始标题）')
    .action(
      async (options: {
        agent: string;
        cwd?: string;
        device?: string;
        provider?: string;
        model?: string;
        effort?: string;
        permissionMode?: string;
        disallowTool: string[];
        mcp?: PierMcpAccess;
        mention: SessionMention[];
        text?: string;
        stdin?: boolean;
        requestId?: string;
        title?: string;
      }) => {
        if (options.provider && !providerIdPattern.test(options.provider))
          throw new InvalidArgumentError('无效的通道 ID');
        const requestId = options.requestId ?? randomUUID();
        const cwd = options.cwd ?? process.cwd();
        const text =
          options.stdin || options.text === undefined
            ? await readText(process.stdin)
            : options.text;
        const settings: ReplySettings | undefined =
          options.provider ||
          options.model ||
          options.effort ||
          options.permissionMode ||
          options.disallowTool.length > 0
            ? {
                ...(options.provider && { provider: options.provider }),
                ...(options.model && { model: options.model }),
                ...(options.effort && { effort: options.effort }),
                ...(options.permissionMode && { permissionMode: options.permissionMode }),
                ...(options.disallowTool.length > 0 && { disallowedTools: options.disallowTool }),
              }
            : undefined;
        console.error('operationId=' + requestId);
        // When this CLI itself runs inside a Pier agent session, inherit that
        // session's effective permission tier through the shared creation chain.
        const callerSessionId = process.env.PIER_SESSION_ID?.trim() || undefined;
        if (options.device) {
          output(
            await client().createWorkspaceSession({
              deviceId: options.device,
              agent: options.agent,
              cwd,
              text,
              requestId,
              ...(options.title !== undefined && { title: options.title }),
              pierMcp: options.mcp ?? 'read-write',
              ...(settings && { settings }),
              ...(options.mention.length && { mentions: options.mention }),
              ...(callerSessionId && { callerSessionId }),
            }),
          );
          return;
        }
        output(
          await client().create(options.agent, cwd, text, requestId, {
            ...(options.title !== undefined && { title: options.title }),
            ...(settings && { settings }),
            ...(options.mention.length && { mentions: options.mention }),
            ...(options.mcp && { pierMcp: options.mcp }),
            ...(callerSessionId && { callerSessionId }),
          }),
        );
      },
    );
  program
    .command('send <session>')
    .option('--as-agent', '作为 Agent 发送，使用已绑定的 PIER_SESSION_ID，不触发人工接管')
    .option('--from <sessionId>', '发送方完整会话 ID（隐含 --as-agent，默认 caller-waits）')
    .addOption(
      new Option(
        '--reply-mode <mode>',
        'send-back 回传一次，caller-waits 由发送方等待读取，none 单向通知或回执（隐含 --as-agent）',
      ).choices([...peerMessageReplyModes]),
    )
    .addOption(
      new Option('--reply-back', '等价于 --reply-mode send-back，需要来源 ID').conflicts(
        'replyMode',
      ),
    )
    .description('向指定原会话发送追问（支持 --text 或标准输入）')
    .option('--text <text>', '追问文本（省略时从标准输入读取）')
    .option('--model <model>', '可选本轮模型名称')
    .option('--effort <effort>', '可选本轮思考深度')
    .option('--permission-mode <mode>', '可选本轮权限模式')
    .option('--queue', '显式加入该会话的持久消息队列，空闲时按 FIFO 顺序自动发送')
    .option('--no-queue', '目标会话忙碌时直接返回冲突错误，不自动排队')
    .option(
      '--mention <sessionId[:mode]>',
      '提及关联会话（可重复，支持 :auto / :reference / :summary）',
      parseMentionOption,
      [] as SessionMention[],
    )
    .option('--request-id <uuid>', '调用者生成的幂等操作标识')
    .action(
      async (
        id: string,
        options: {
          text?: string;
          model?: string;
          effort?: string;
          permissionMode?: string;
          asAgent?: boolean;
          from?: string;
          replyMode?: PeerMessageReplyMode;
          replyBack?: boolean;
          queue?: boolean;
          mention: SessionMention[];
          requestId?: string;
        },
      ) => {
        const replyMode = options.replyBack ? 'send-back' : options.replyMode;
        const asAgent = options.asAgent || options.from !== undefined || replyMode !== undefined;
        const fromSessionId = options.from ?? (asAgent ? process.env.PIER_SESSION_ID : undefined);
        if (replyMode === 'send-back' && !fromSessionId)
          throw new InvalidArgumentError('send-back 需要 --from <sessionId> 或已绑定的会话。');
        const requestId = options.requestId ?? randomUUID();
        const text = options.text !== undefined ? options.text : await readText(process.stdin);
        const settings: ReplySettings | undefined =
          options.model || options.effort || options.permissionMode
            ? {
                ...(options.model && { model: options.model }),
                ...(options.effort && { effort: options.effort }),
                ...(options.permissionMode && { permissionMode: options.permissionMode }),
              }
            : undefined;
        console.error('operationId=' + requestId);
        const receipt = await client().send(id, text, requestId, {
          ...(asAgent && { actor: 'agent', fromSessionId, replyMode }),
          ...(settings && { settings }),
          ...(options.mention.length && { mentions: options.mention }),
          ...(options.queue === true && { delivery: { mode: 'queue' } }),
          ...(options.queue === false && { queueIfBusy: false }),
        });
        if (receipt.queued) {
          const pos = receipt.queuePosition !== undefined ? `#${receipt.queuePosition}` : '';
          console.error(
            `queued=true queuedId=${receipt.queuedId ?? ''}${pos ? ` position=${pos}` : ''}`,
          );
        }
        output(receipt);
      },
    );
  program
    .command('fork <session>')
    .description('从已有会话 Fork 一个新会话（支持切换 Runtime/原生或代理模型通道）')
    .option(
      '--agent <id>',
      '目标 Runtime/Agent ID；与源会话不同时按跨 Runtime 切换接续并继承血缘',
      (id) => {
        if (!agentIdPattern.test(id)) throw new InvalidArgumentError('无效的运行时 ID');
        return id;
      },
    )
    .option('--provider <id>', '目标模型通道 ID（如 native 或自定义网关 ID）')
    .option('--model <model>', '可选覆盖目标模型名称')
    .option('--effort <level>', '可选覆盖推理强度（如 low/medium/high）')
    .option('--permission-mode <mode>', '可选覆盖权限模式（不得突破源会话上限）')
    .option(
      '--disallow-tool <name>',
      '按次禁用的工具名（可重复，目标运行时不支持时将显式报错）',
      parseDisallowedToolOption,
      [] as string[],
    )
    .option('--text <text>', '可选在 Fork 后立即发送的首条消息')
    .option('--stdin', '从标准输入读取首条消息')
    .option(
      '--mention <sessionId[:mode]>',
      '提及关联会话（可重复，支持 :auto / :reference / :summary）',
      parseMentionOption,
      [] as SessionMention[],
    )
    .option('--request-id <uuid>', '调用者生成的幂等操作标识')
    .action(
      async (
        id: string,
        options: {
          agent?: string;
          provider?: string;
          model?: string;
          effort?: string;
          permissionMode?: string;
          disallowTool: string[];
          text?: string;
          stdin?: boolean;
          mention: SessionMention[];
          requestId?: string;
        },
      ) => {
        if (options.provider && !providerIdPattern.test(options.provider))
          throw new InvalidArgumentError('无效的通道 ID');
        const requestId = options.requestId ?? randomUUID();
        const text = options.stdin ? await readText(process.stdin) : options.text;
        const settings: ReplySettings | undefined =
          options.provider ||
          options.model ||
          options.effort ||
          options.permissionMode ||
          options.disallowTool.length > 0
            ? {
                ...(options.provider && { provider: options.provider }),
                ...(options.model && { model: options.model }),
                ...(options.effort && { effort: options.effort }),
                ...(options.permissionMode && { permissionMode: options.permissionMode }),
                ...(options.disallowTool.length > 0 && { disallowedTools: options.disallowTool }),
              }
            : undefined;
        console.error('operationId=' + requestId);
        output(
          await client().fork(id, requestId, {
            ...(options.agent && { agent: options.agent }),
            ...(text !== undefined && { text }),
            ...(settings && { settings }),
            ...(options.mention.length && { mentions: options.mention }),
          }),
        );
      },
    );
}
