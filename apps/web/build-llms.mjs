import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  buildBuiltinDocLookup,
  buildPublishedRepoPathMap,
  formatStaticPath,
  rewriteStaticMarkdownContent,
} from './build-llms-links.mjs';

const SAFE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Built-in document metadata for `/llms.txt` index generation.
 * Order mirrors the primary docs portal navigation in `src/docs-site/catalog.ts`.
 */
export const BUILTIN_DOC_METADATA = [
  {
    slug: 'quick-start',
    titleZh: '从零安装与代码示例',
    titleEn: 'Quick Start & Examples',
    summaryZh: '1 行 npx 开箱（自动适配本机与 SSH 开发机）、样板间与 SDK 示例。',
    summaryEn: 'One-command npx setup (local & SSH devboxes), showcase, and SDK examples.',
  },
  {
    slug: 'zero-intrusion',
    titleZh: '零入侵理念与控制面协作原理',
    titleEn: 'Zero-Intrusion Philosophy & Mechanics',
    summaryZh: '无隐藏 Prompt 注入的事件驱动状态机、合并窗口与按需拉取协作机制。',
    summaryEn:
      'Event-driven state machines, batch windows, and pull-first collaboration without hidden prompts.',
  },
  {
    slug: 'workspace',
    titleZh: '工作台、工具菜单、通道与单会话分享',
    titleEn: 'Workspace, Tools Menu, Gateways & Sharing',
    summaryZh: '极简左栏、工具分栏、按协议默认网关、跨设备 @session 提及与单会话分享。',
    summaryEn:
      'Minimalist rail, Tools workbench, per-wireApi gateways, @session handoff & sharing.',
  },
  {
    slug: 'plugins',
    titleZh: 'PierPlugin v1 全栈插件与纯前端 WorkspaceView 开发指南',
    titleEn: 'PierPlugin v1 Standard & WorkspaceView Plugin Guide',
    summaryZh:
      '官方插件矩阵、5 文件纯前端 WorkspaceView Starter 模板、HUD 原语、OCC 状态锁与 --pier-hud-* 换肤变量。',
    summaryEn:
      'Official plugin suite, 5-file WorkspaceView starter, HUD primitives, OCC state KV & --pier-hud-* tokens.',
  },
  {
    slug: 'matters',
    titleZh: '事项、共享记忆与主控最佳实践',
    titleEn: 'Matters, Memory & Coordinator Playbook',
    summaryZh: '原地升级事项/主控（pier matter start）、祖先继承共享记忆与主控交接。',
    summaryEn:
      'In-place Matter promotion (pier matter start), inherited shared memory & coordinator handover.',
  },
  {
    slug: 'multi-device',
    titleZh: '多设备集中聚合、配对与子路径反代',
    titleEn: 'Multi-Device Hub, Pairing & Subpath Proxy',
    summaryZh: '证书指纹固定 WSS、局域网/自托管 HTTPS 配对、短配对码与子路径反代。',
    summaryEn:
      'Pinned WSS hub/node pairing, LAN HTTPS pairing, short pair codes & subpath reverse proxy.',
  },
  {
    slug: 'zero-server-tailscale',
    titleZh: '零服务器多机方案（Tailscale Serve）',
    titleEn: 'Zero-Server Personal Hub (Tailscale)',
    summaryZh: '一条 pier expose tailscale 即可获得电脑与手机直连的受信任 HTTPS 中心。',
    summaryEn: 'Expose a private trusted HTTPS hub with one command via Tailscale Serve.',
  },
  {
    slug: 'api',
    titleZh: 'CLI、MCP 与 HTTP/SSE 参考',
    titleEn: 'CLI, MCP & HTTP/SSE API Reference',
    summaryZh: '完整 CLI、Agent Skill、核心与插件 MCP 工具、权限锁与诊断接口。',
    summaryEn:
      'Complete CLI, Agent Skill, core & plugin MCP tools, permission locks & diagnostics.',
  },
  {
    slug: 'architecture',
    titleZh: '架构设计、SDK 与 React/Vue 嵌入',
    titleEn: 'Architecture, SDK & UI Embedding',
    summaryZh: '原生归属边界、同 turnId 多回复时间线与 React 19 / Vue 3 嵌入式组件。',
    summaryEn: 'Origin ownership, multi-answer timelines & React 19 / Vue 3 embeddable components.',
  },
  {
    slug: 'runtime-extensions',
    titleZh: '运行时扩展（RuntimeExtension v1）',
    titleEn: 'Runtime Extensions (Protocol v1)',
    summaryZh: '接入 Codex、Claude Code、Agy 等原生运行时或编写独立 ESM 适配器。',
    summaryEn: 'Integrate Codex, Claude Code, Agy or author a custom ESM runtime adapter.',
  },
  {
    slug: 'extensions',
    titleZh: '模型通道、默认网关与 CLI 扩展指南',
    titleEn: 'Provider Gateways, Defaults & CLI Extensions',
    summaryZh: '按 wireApi 设默认网关、一键换通道续聊与 CliExtension v1。',
    summaryEn:
      'Per-wireApi default gateways, context-preserving provider switch & CliExtension v1.',
  },
  {
    slug: 'hub-platform',
    titleZh: '团队与企业平台化集中接入（@ai-pier/hub）',
    titleEn: 'Platform & Enterprise Hub (@ai-pier/hub)',
    summaryZh: '嵌入式 Node 24 Hub、Webhook Hub、只读 Fork 锁与子路径反代适配。',
    summaryEn:
      'Embed createPierHub or deploy Webhook Hub with fork-readonly locks & subpath support.',
  },
  {
    slug: 'development',
    titleZh: '源码开发、测试与离线打包',
    titleEn: 'Development, Testing & Distribution',
    summaryZh: '本地源码构建、端到端测试与跨平台离线安装包构建。',
    summaryEn: 'Local source builds, E2E verification & portable tarball packaging.',
  },
  {
    slug: 'changelog',
    titleZh: '更新日志（Changelog）',
    titleEn: 'Changelog',
    summaryZh: '按版本记录 AI Pier 开源底座的新增能力、体验优化与问题修复。',
    summaryEn: 'Versioned release notes covering Added, Changed, and Fixed items.',
  },
];

function hasExplicitIntegrationDoc(docsBundle) {
  if (!Object.hasOwn(docsBundle, 'integration')) return false;
  const entry = docsBundle.integration;
  return Boolean(
    (typeof entry?.zh === 'string' && entry.zh.trim()) ||
    (typeof entry?.en === 'string' && entry.en.trim()),
  );
}

function buildLlmsTxt({ basePrefix, docsBundle, docsOverlay, emitIntegrationAlias }) {
  const metadataBySlug = new Map(BUILTIN_DOC_METADATA.map((item) => [item.slug, item]));
  const overlayBySlug = new Map(
    (docsOverlay?.manifest?.extraDocs ?? []).map((doc) => [
      doc.slug,
      {
        slug: doc.slug,
        titleZh: doc.title?.zh || doc.slug,
        titleEn: doc.title?.en || doc.title?.zh || doc.slug,
        summaryZh: doc.summary?.zh || '',
        summaryEn: doc.summary?.en || doc.summary?.zh || '',
      },
    ]),
  );

  const orderedSlugs = [];
  const seen = new Set();
  for (const item of BUILTIN_DOC_METADATA) {
    if (Object.hasOwn(docsBundle, item.slug)) {
      orderedSlugs.push(item.slug);
      seen.add(item.slug);
    }
  }
  for (const slug of Object.keys(docsBundle)) {
    if (!seen.has(slug)) {
      orderedSlugs.push(slug);
      seen.add(slug);
    }
  }

  const lines = [
    '# AI Pier',
    '',
    '> Zero-hijack multi-device coding-agent substrate & Matter orchestration platform (Codex, Claude Code, Agy) with HTTP/SSE, SDK, MCP, React 19 / Vue 3 UI, and PierPlugin v1.',
    '',
    '## Quick Start: Scaffold a Custom WorkspaceView ADE Plugin',
    '',
    'Generate a ready-to-build 5-file pure-frontend `WorkspaceView` plugin with one CLI command:',
    '',
    '```sh',
    'pier plugin init <dir> --template workspace-view',
    'cd <dir> && npm install && npm run build',
    'pier plugin add ./ && pier restart --yes',
    '```',
    '',
    ...(Object.hasOwn(docsBundle, 'plugins')
      ? [
          `- Plugin standard & 5-file starter (中文): ${formatStaticPath(basePrefix, 'docs/plugins.md')}`,
          `- Plugin standard & 5-file starter (English): ${formatStaticPath(basePrefix, 'docs/plugins.en.md')}`,
          '',
        ]
      : []),
    '## Machine-Readable Documentation Index',
    '',
    'All documents below are emitted as raw plain-text Markdown (no SPA HTML shell) so headless agents and CLI tools can fetch them directly:',
    '',
  ];

  for (const slug of orderedSlugs) {
    const meta = metadataBySlug.get(slug) ??
      overlayBySlug.get(slug) ?? {
        slug,
        titleZh: slug,
        titleEn: slug,
        summaryZh: '',
        summaryEn: '',
      };
    const zhPath = formatStaticPath(basePrefix, `docs/${slug}.md`);
    const enPath = formatStaticPath(basePrefix, `docs/${slug}.en.md`);
    lines.push(`- **${slug}** — ${meta.titleEn} / ${meta.titleZh}`);
    if (meta.summaryEn || meta.summaryZh) {
      const summary =
        meta.summaryEn && meta.summaryZh && meta.summaryEn !== meta.summaryZh
          ? `${meta.summaryEn} (${meta.summaryZh})`
          : meta.summaryEn || meta.summaryZh;
      lines.push(`  - Summary: ${summary}`);
    }
    const pathParts = [`zh: \`${zhPath}\``, `en: \`${enPath}\``];
    if (slug === 'architecture' && emitIntegrationAlias) {
      pathParts.push(`zh alias: \`${formatStaticPath(basePrefix, 'docs/integration.md')}\``);
    }
    lines.push(`  - Raw Markdown: ${pathParts.join(' · ')}`);
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * Emit machine-readable `/llms.txt` and raw `/docs/<slug>.md` (+ `.en.md`) files
 * alongside `docs-bundle.json` so headless agents can fetch every document without
 * executing the client-side SPA. All relative links & images outside code blocks
 * are rewritten to valid site-relative paths or canonical public repository URLs.
 */
export async function emitMachineReadableDocs({
  staging,
  basePrefix,
  docsBundle,
  docsOverlay,
  builtinDocSources = {},
}) {
  const docsOutDir = join(staging, 'docs');
  await mkdir(docsOutDir, { recursive: true });

  const emitIntegrationAlias =
    !hasExplicitIntegrationDoc(docsBundle) && typeof docsBundle.architecture?.zh === 'string';
  const publishedByRepoPath = buildPublishedRepoPathMap(builtinDocSources, docsBundle);
  const builtinDocLookup = buildBuiltinDocLookup(builtinDocSources);

  // Deduplicate output paths in a single map so no file is ever written concurrently twice.
  const outputFiles = new Map();
  const scheduleWrite = (relPath, content) => {
    if (outputFiles.has(relPath)) {
      throw new Error(`Duplicate static docs output path "${relPath}".`);
    }
    outputFiles.set(relPath, content);
  };

  let rewrittenArchitectureZh = '';

  for (const [slug, entry] of Object.entries(docsBundle)) {
    if (!SAFE_SLUG_PATTERN.test(slug)) {
      throw new Error(`Refusing to emit static markdown for invalid doc slug "${slug}".`);
    }
    const sources = builtinDocSources[slug];
    const zhRaw = typeof entry?.zh === 'string' ? entry.zh : '';
    const enRaw = typeof entry?.en === 'string' ? entry.en : zhRaw;

    const zhRewritten = rewriteStaticMarkdownContent(zhRaw, {
      basePrefix,
      lang: 'zh',
      sourceRepoPath: sources?.zh,
      publishedByRepoPath,
      builtinDocLookup,
      docsBundle,
      emitIntegrationAlias,
    });
    const enRewritten = rewriteStaticMarkdownContent(enRaw, {
      basePrefix,
      lang: 'en',
      sourceRepoPath: sources?.en,
      publishedByRepoPath,
      builtinDocLookup,
      docsBundle,
      emitIntegrationAlias,
    });

    if (slug === 'architecture') {
      rewrittenArchitectureZh = zhRewritten;
    }

    scheduleWrite(`docs/${slug}.md`, zhRewritten);
    scheduleWrite(`docs/${slug}.en.md`, enRewritten);
  }

  // Only emit `/docs/integration.md` as an alias for Chinese architecture docs when no
  // explicit `integration` overlay doc is present in `docsBundle`.
  if (emitIntegrationAlias) {
    scheduleWrite('docs/integration.md', rewrittenArchitectureZh);
  }

  const llmsTxt = buildLlmsTxt({ basePrefix, docsBundle, docsOverlay, emitIntegrationAlias });
  scheduleWrite('llms.txt', llmsTxt);

  await Promise.all(
    [...outputFiles.entries()].map(([relPath, content]) =>
      writeFile(join(staging, relPath), content, 'utf8'),
    ),
  );
}
