import { randomUUID } from 'node:crypto';
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PierError } from '@ai-pier/core';
import type { PierNodePluginHost } from '@ai-pier/core/plugin';
import {
  assetCompositeKey,
  canonicalizePayload,
  hashPayload,
  sha256,
  type DeviceScanResult,
  type DeviceScannedItem,
  type DeviceTargetDescriptor,
  type McpPayload,
  type MemoryPayload,
  type RulePayload,
  type SkillPayload,
  type SyncAssetKind,
  type SyncDeviceOs,
  type SyncPlanItem,
  type SyncPluginOptions,
} from './model.ts';
import {
  assertNoSecrets,
  assertNoSymlinkEscape,
  assertSafeRelativePath,
  scanAssetForSecrets,
} from './security.ts';
import { DeviceSyncStore, readLocalOverlay, syncPluginDir } from './store.ts';
import {
  atomicWriteFile,
  fileContentHash,
  resolveRuntimeTargets,
  safeReadFile,
  type ResolvedTargets,
} from './writers/index.ts';
import {
  agyManagedRuleFilePath,
  parseManagedMarkdown,
  payloadToMarkdownItem,
  renderManagedMarkdownBlock,
  rollbackManagedMarkdownFile,
  writeManagedMarkdownFile,
  type ManagedMarkdownItem,
  type MarkdownRollbackSnapshot,
} from './writers/markdown.ts';
import {
  fromNativeJsonMcp,
  parseJsonMcpServers,
  rollbackJsonMcpFile,
  toNativeJsonMcp,
  writeJsonMcpFile,
  type JsonMcpFormat,
  type JsonRollbackSnapshot,
} from './writers/json.ts';
import {
  fromNativeTomlMcp,
  parseTomlMcpServers,
  renderTomlMcpServerBlock,
  rollbackTomlMcpFile,
  writeTomlMcpFile,
  type TomlRollbackSnapshot,
} from './writers/toml.ts';
import {
  readManagedSkill,
  readSkillsManifest,
  rollbackManagedSkill,
  SKILL_MANIFEST_FILE,
  writeManagedSkill,
  writeSkillsManifest,
  type SkillRollbackSnapshot,
} from './writers/skills.ts';

function detectDeviceOs(override?: SyncDeviceOs): SyncDeviceOs {
  if (override) return override;
  if (process.platform === 'darwin' || process.platform === 'win32') return process.platform;
  return 'linux';
}

export interface DeviceOwnerContext {
  workspaceId?: string;
  ownerKey?: string;
}

export interface DeviceScanInput extends DeviceOwnerContext {
  knownAssets?: Array<{ kind: SyncAssetKind; key: string }>;
}

export interface DevicePlanInput extends DeviceOwnerContext {
  items: SyncPlanItem[];
}

export interface DevicePlanOutput {
  items: SyncPlanItem[];
  fileHashes: Record<string, string>;
  deviceConfigHash: string;
}

export interface DeviceVerifyInput extends DeviceOwnerContext {
  expectedFileHashes: Record<string, string>;
  expectedDeviceConfigHash?: string;
}

export interface DeviceApplyInput extends DeviceOwnerContext {
  planId: string;
  expectedFileHashes: Record<string, string>;
  expectedDeviceConfigHash?: string;
  items: SyncPlanItem[];
}

export interface DeviceReadUnmanagedInput extends DeviceOwnerContext {
  targetKey: string;
  kind: SyncAssetKind;
  key: string;
}

export interface DeviceAppliedSnapshotSummary {
  id: string;
  targetKey: string;
  filePath: string;
  kind: string;
  summary: string;
  createdAt: string;
}

export interface DeviceApplyOutput {
  snapshots: DeviceAppliedSnapshotSummary[];
  conflictCopies: Record<string, string>;
}

export interface DeviceCommitBaselinesInput extends DeviceOwnerContext {
  planId?: string;
  updates: Array<{
    targetKey: string;
    kind: SyncAssetKind;
    key: string;
    baseRevision: number;
    baseHash: string;
    baseDeleted: boolean;
    filePath?: string;
    markManaged?: boolean;
    skillFiles?: string[];
    adoptMarkdownPayload?: MemoryPayload | RulePayload;
  }>;
}

interface MarkdownAdoptRollbackSnapshot {
  kind: 'markdown-adopt';
  filePath: string;
  beforeRawText: string;
  afterManagedBlock: string;
}

type StoredRollbackSnapshot =
  | MarkdownRollbackSnapshot
  | MarkdownAdoptRollbackSnapshot
  | JsonRollbackSnapshot
  | TomlRollbackSnapshot
  | SkillRollbackSnapshot;

function previewText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.slice(0, 4000);
  return JSON.stringify(value, null, 2).slice(0, 4000);
}

export function registerSyncDevice(
  host: PierNodePluginHost,
  pluginOptions: SyncPluginOptions = {},
): { close(): void } {
  const store = new DeviceSyncStore(host.stateDir);
  const optHome =
    pluginOptions.homeDir ??
    (typeof host.config.homeDir === 'string' && host.config.homeDir.trim()
      ? host.config.homeDir.trim()
      : undefined);
  const optOs =
    pluginOptions.os ??
    (host.config.os === 'darwin' || host.config.os === 'linux' || host.config.os === 'win32'
      ? host.config.os
      : undefined);
  const optTags = [
    ...(pluginOptions.deviceTags ?? []),
    ...(Array.isArray(host.config.deviceTags)
      ? host.config.deviceTags.filter((t): t is string => typeof t === 'string')
      : []),
  ];

  const getContextInfo = async () => {
    const overlay = readLocalOverlay(host.stateDir);
    const homeDir = resolve(overlay.homeDirOverride || optHome || homedir());
    const os = detectDeviceOs(optOs);
    const deviceTags = [...new Set([...optTags, ...(overlay.deviceTags ?? [])])].sort();
    const runtimeSources = (host.listRuntimeRoots?.() ?? []).map((root) => ({
      agent: root.agent,
      sourceId: root.sourcePrefix,
      source: root.rootDir,
    }));
    const resolved: ResolvedTargets = await resolveRuntimeTargets(runtimeSources, {
      homeDir,
      overlay,
      runtimeEnvRefCapabilities: pluginOptions.runtimeEnvRefCapabilities,
    });
    const deviceConfigHash = sha256(
      JSON.stringify({
        os,
        deviceTags,
        disabledAssets: [...(overlay.disabledAssets ?? [])].sort(),
        disabledRuntimes: [...(overlay.disabledRuntimes ?? [])].sort(),
        pathOverrides: overlay.pathOverrides
          ? Object.entries(overlay.pathOverrides).sort(([a], [b]) => a.localeCompare(b))
          : [],
        homeDir,
        targets: resolved.targets.map((t) => ({
          targetKey: t.targetKey,
          format: t.format,
          filePath: t.filePath,
          runtimeIds: [...t.runtimeIds].sort(),
          supportsEnvVarRef: t.supportsEnvVarRef !== false,
        })),
      }),
    );
    return { overlay, homeDir, os, deviceTags, resolved, deviceConfigHash };
  };

  const scanTargetItems = async (
    target: DeviceTargetDescriptor,
    allowedRoot: string,
    homeDir: string,
    knownAssets: ReadonlyArray<{ kind: SyncAssetKind; key: string }>,
    fileHashes: Record<string, string>,
  ): Promise<DeviceScannedItem[]> => {
    const out: DeviceScannedItem[] = [];
    const managedForTarget = store.listManagedKeys(target.targetKey);
    const managedKeySet = new Set(managedForTarget.map((m) => assetCompositeKey(m.kind, m.key)));
    const baselinesForTarget = store
      .listBaselines()
      .filter((b) => b.targetKey === target.targetKey);

    const pushError = (kind: SyncAssetKind, key: string, filePath: string, err: unknown) => {
      const code = err instanceof PierError ? err.code : 'scan_error';
      const message = err instanceof Error ? err.message : String(err);
      out.push({
        targetKey: target.targetKey,
        runtimeIds: [...target.runtimeIds],
        kind,
        key,
        filePath,
        present: false,
        managed: managedKeySet.has(assetCompositeKey(kind, key)),
        errorCode: code,
        errorMessage: message,
      });
    };

    if (target.format === 'markdown-block') {
      const candidateAssets = new Map<string, { kind: 'memory' | 'rule'; key: string }>();
      for (const ka of knownAssets) {
        if (ka.kind === 'memory' || ka.kind === 'rule') {
          candidateAssets.set(assetCompositeKey(ka.kind, ka.key), { kind: ka.kind, key: ka.key });
        }
      }
      for (const b of baselinesForTarget) {
        if (b.kind === 'memory' || b.kind === 'rule') {
          candidateAssets.set(assetCompositeKey(b.kind, b.key), { kind: b.kind, key: b.key });
        }
      }
      try {
        fileHashes[target.filePath] = await fileContentHash(allowedRoot, target.filePath);
        const text = await safeReadFile(allowedRoot, target.filePath);
        const parsed = text !== null ? parseManagedMarkdown(text) : null;
        for (const item of parsed?.items ?? []) {
          const payload = canonicalizePayload(item.kind, {
            ...(item.title ? { title: item.title } : {}),
            content: item.content,
          });
          const secretFindings = scanAssetForSecrets(item.kind, payload);
          if (secretFindings.length > 0) {
            out.push({
              targetKey: target.targetKey,
              runtimeIds: [...target.runtimeIds],
              kind: item.kind,
              key: item.key,
              filePath: target.filePath,
              present: true,
              managed: true,
              errorCode: 'secret_rejected',
              errorMessage: `本地受管 ${item.kind}:${item.key} 包含明文密钥，已禁止上传或同步。`,
            });
            continue;
          }
          out.push({
            targetKey: target.targetKey,
            runtimeIds: [...target.runtimeIds],
            kind: item.kind,
            key: item.key,
            filePath: target.filePath,
            present: true,
            managed: true,
            contentHash: hashPayload(item.kind, payload),
            payload,
          });
        }
      } catch (err) {
        if (candidateAssets.size === 0) {
          pushError('rule', '_file', target.filePath, err);
        } else {
          for (const c of candidateAssets.values()) {
            pushError(c.kind, c.key, target.filePath, err);
          }
        }
      }
      return out;
    }

    if (target.format === 'markdown-dir') {
      const candidates = new Map<string, { kind: 'memory' | 'rule'; key: string }>();
      for (const ka of knownAssets) {
        if (ka.kind === 'memory' || ka.kind === 'rule') {
          candidates.set(assetCompositeKey(ka.kind, ka.key), { kind: ka.kind, key: ka.key });
        }
      }
      for (const m of managedForTarget) {
        if (m.kind === 'memory' || m.kind === 'rule') {
          candidates.set(assetCompositeKey(m.kind, m.key), { kind: m.kind, key: m.key });
        }
      }
      for (const b of baselinesForTarget) {
        if (b.kind === 'memory' || b.kind === 'rule') {
          candidates.set(assetCompositeKey(b.kind, b.key), { kind: b.kind, key: b.key });
        }
      }

      for (const c of candidates.values()) {
        const filePath = agyManagedRuleFilePath(target.filePath, c.kind, c.key);
        const comp = assetCompositeKey(c.kind, c.key);
        const isTracked = managedKeySet.has(comp);
        try {
          fileHashes[filePath] = await fileContentHash(allowedRoot, filePath);
          const text = await safeReadFile(allowedRoot, filePath);
          if (text === null) continue;
          const parsed = parseManagedMarkdown(text);
          if (!parsed.hasBlock && !isTracked) {
            out.push({
              targetKey: target.targetKey,
              runtimeIds: [...target.runtimeIds],
              kind: c.kind,
              key: c.key,
              filePath,
              present: true,
              managed: false,
            });
            continue;
          }
          const matched = parsed.items.find((i) => i.kind === c.kind && i.key === c.key);
          if (matched) {
            const payload = canonicalizePayload(c.kind, {
              ...(matched.title ? { title: matched.title } : {}),
              content: matched.content,
            });
            const secretFindings = scanAssetForSecrets(c.kind, payload);
            if (secretFindings.length > 0) {
              out.push({
                targetKey: target.targetKey,
                runtimeIds: [...target.runtimeIds],
                kind: c.kind,
                key: c.key,
                filePath,
                present: true,
                managed: true,
                errorCode: 'secret_rejected',
                errorMessage: `本地受管 ${c.kind}:${c.key} 包含明文密钥，已禁止上传或同步。`,
              });
              continue;
            }
            out.push({
              targetKey: target.targetKey,
              runtimeIds: [...target.runtimeIds],
              kind: c.kind,
              key: c.key,
              filePath,
              present: true,
              managed: true,
              contentHash: hashPayload(c.kind, payload),
              payload,
            });
          }
        } catch (err) {
          pushError(c.kind, c.key, filePath, err);
        }
      }
      return out;
    }

    if (target.format === 'json-claude' || target.format === 'json-agy') {
      const mcpKeys = new Set<string>();
      for (const ka of knownAssets) if (ka.kind === 'mcp') mcpKeys.add(ka.key);
      for (const m of managedForTarget) if (m.kind === 'mcp') mcpKeys.add(m.key);
      for (const b of baselinesForTarget) if (b.kind === 'mcp') mcpKeys.add(b.key);

      try {
        fileHashes[target.filePath] = await fileContentHash(allowedRoot, target.filePath);
        const text = await safeReadFile(allowedRoot, target.filePath);
        const servers = parseJsonMcpServers(text);
        for (const key of mcpKeys) {
          if (!Object.hasOwn(servers, key)) continue;
          const isManaged = managedKeySet.has(assetCompositeKey('mcp', key));
          try {
            const payload = fromNativeJsonMcp(servers[key], target.format, homeDir);
            const secretFindings = scanAssetForSecrets('mcp', payload);
            if (isManaged && secretFindings.length > 0) {
              out.push({
                targetKey: target.targetKey,
                runtimeIds: [...target.runtimeIds],
                kind: 'mcp',
                key,
                filePath: target.filePath,
                present: true,
                managed: true,
                errorCode: 'secret_rejected',
                errorMessage: `本地 MCP "${key}" 包含明文密钥，已禁止同步（${secretFindings.map((f) => f.field).join(', ')}）。`,
              });
              continue;
            }
            out.push({
              targetKey: target.targetKey,
              runtimeIds: [...target.runtimeIds],
              kind: 'mcp',
              key,
              filePath: target.filePath,
              present: true,
              managed: isManaged,
              contentHash: hashPayload('mcp', payload),
              ...(isManaged && secretFindings.length === 0 ? { payload } : {}),
            });
          } catch (err) {
            pushError('mcp', key, target.filePath, err);
          }
        }
      } catch (err) {
        if (mcpKeys.size === 0) pushError('mcp', '_file', target.filePath, err);
        else for (const key of mcpKeys) pushError('mcp', key, target.filePath, err);
      }
      return out;
    }

    if (target.format === 'toml-codex') {
      const mcpKeys = new Set<string>();
      for (const ka of knownAssets) if (ka.kind === 'mcp') mcpKeys.add(ka.key);
      for (const m of managedForTarget) if (m.kind === 'mcp') mcpKeys.add(m.key);
      for (const b of baselinesForTarget) if (b.kind === 'mcp') mcpKeys.add(b.key);

      try {
        fileHashes[target.filePath] = await fileContentHash(allowedRoot, target.filePath);
        const text = await safeReadFile(allowedRoot, target.filePath);
        const servers = parseTomlMcpServers(text);
        for (const key of mcpKeys) {
          if (!Object.hasOwn(servers, key)) continue;
          const isManaged = managedKeySet.has(assetCompositeKey('mcp', key));
          try {
            const payload = fromNativeTomlMcp(servers[key], homeDir);
            const secretFindings = scanAssetForSecrets('mcp', payload);
            if (isManaged && secretFindings.length > 0) {
              out.push({
                targetKey: target.targetKey,
                runtimeIds: [...target.runtimeIds],
                kind: 'mcp',
                key,
                filePath: target.filePath,
                present: true,
                managed: true,
                errorCode: 'secret_rejected',
                errorMessage: `本地 Codex MCP "${key}" 包含明文密钥，已禁止同步。`,
              });
              continue;
            }
            out.push({
              targetKey: target.targetKey,
              runtimeIds: [...target.runtimeIds],
              kind: 'mcp',
              key,
              filePath: target.filePath,
              present: true,
              managed: isManaged,
              contentHash: hashPayload('mcp', payload),
              ...(isManaged && secretFindings.length === 0 ? { payload } : {}),
            });
          } catch (err) {
            pushError('mcp', key, target.filePath, err);
          }
        }
      } catch (err) {
        if (mcpKeys.size === 0) pushError('mcp', '_file', target.filePath, err);
        else for (const key of mcpKeys) pushError('mcp', key, target.filePath, err);
      }
      return out;
    }

    if (target.format === 'skills-dir') {
      const skillKeys = new Set<string>();
      for (const ka of knownAssets) if (ka.kind === 'skill') skillKeys.add(ka.key);
      for (const m of managedForTarget) if (m.kind === 'skill') skillKeys.add(m.key);
      for (const b of baselinesForTarget) if (b.kind === 'skill') skillKeys.add(b.key);

      try {
        const manifestPath = join(target.filePath, SKILL_MANIFEST_FILE);
        fileHashes[manifestPath] = await fileContentHash(allowedRoot, manifestPath);
        const manifest = await readSkillsManifest(target.filePath);
        for (const k of Object.keys(manifest.skills)) skillKeys.add(k);

        for (const key of skillKeys) {
          const skillMdPath = join(target.filePath, key, 'SKILL.md');
          try {
            fileHashes[skillMdPath] = await fileContentHash(allowedRoot, skillMdPath);
            for (const rel of manifest.skills[key]?.files ?? []) {
              const p = join(target.filePath, key, assertSafeRelativePath(rel));
              fileHashes[p] = await fileContentHash(allowedRoot, p);
            }
            const info = await readManagedSkill(target.filePath, key, manifest);
            if (!info.present) continue;
            if (!info.managed) {
              // Unmanaged collision: NEVER upload raw content or secrets during scan/preview!
              out.push({
                targetKey: target.targetKey,
                runtimeIds: [...target.runtimeIds],
                kind: 'skill',
                key,
                filePath: skillMdPath,
                present: true,
                managed: false,
                ...(info.payload ? { contentHash: hashPayload('skill', info.payload) } : {}),
              });
              continue;
            }
            if (info.payload) {
              const secretFindings = scanAssetForSecrets('skill', info.payload);
              if (secretFindings.length > 0) {
                out.push({
                  targetKey: target.targetKey,
                  runtimeIds: [...target.runtimeIds],
                  kind: 'skill',
                  key,
                  filePath: skillMdPath,
                  present: true,
                  managed: true,
                  errorCode: 'secret_rejected',
                  errorMessage: `本地受管 Skill "${key}" 包含明文密钥，已禁止上传或同步。`,
                });
                continue;
              }
            }
            out.push({
              targetKey: target.targetKey,
              runtimeIds: [...target.runtimeIds],
              kind: 'skill',
              key,
              filePath: skillMdPath,
              present: true,
              managed: true,
              ...(info.payload
                ? {
                    contentHash: hashPayload('skill', info.payload),
                    payload: info.payload,
                  }
                : {}),
            });
          } catch (err) {
            pushError('skill', key, skillMdPath, err);
          }
        }
      } catch (err) {
        if (skillKeys.size === 0) pushError('skill', '_dir', target.filePath, err);
        else for (const key of skillKeys) pushError('skill', key, join(target.filePath, key), err);
      }
      return out;
    }

    return out;
  };

  host.registerMethod('scan', async (rawInput) => {
    const input = (rawInput ?? {}) as DeviceScanInput;
    store.assertOwnerBinding(input.workspaceId, input.ownerKey, false);
    const knownAssets = Array.isArray(input.knownAssets) ? input.knownAssets : [];
    const { overlay, homeDir, os, deviceTags, resolved, deviceConfigHash } = await getContextInfo();
    const fileHashes: Record<string, string> = {};
    const items: DeviceScannedItem[] = [];

    for (const target of resolved.targets) {
      const allowedRoot = resolved.allowedRoots.get(target.targetKey) ?? dirname(target.filePath);
      const scanned = await scanTargetItems(target, allowedRoot, homeDir, knownAssets, fileHashes);
      items.push(...scanned);
    }

    const result: DeviceScanResult = {
      deviceId: host.deviceId,
      os,
      platform: `${process.platform}/${process.arch}`,
      deviceTags,
      disabledAssets: [...(overlay.disabledAssets ?? [])],
      targets: resolved.targets,
      unsupportedSources: resolved.unsupportedSources,
      baselines: store.listBaselines(),
      items,
      fileHashes,
      deviceConfigHash,
      scannedAt: new Date().toISOString(),
    };
    return result;
  });

  host.registerMethod('plan', async (rawInput) => {
    const input = (rawInput ?? {}) as DevicePlanInput;
    store.assertOwnerBinding(input.workspaceId, input.ownerKey, false);
    const { homeDir, resolved, deviceConfigHash } = await getContextInfo();
    const targetByKey = new Map(resolved.targets.map((t) => [t.targetKey, t]));
    const fileHashes: Record<string, string> = {};
    const refined: SyncPlanItem[] = [];

    for (const item of input.items ?? []) {
      const target = targetByKey.get(item.targetKey);
      if (!target) {
        refined.push({
          ...item,
          action: 'error',
          errorCode: 'target_not_found',
          errorMessage: `设备上找不到目标配置映射 ${item.targetKey}。`,
        });
        continue;
      }
      const allowedRoot = resolved.allowedRoots.get(target.targetKey) ?? dirname(target.filePath);
      let filePath = item.filePath;
      if (target.format === 'markdown-dir' && (item.kind === 'memory' || item.kind === 'rule')) {
        filePath = agyManagedRuleFilePath(target.filePath, item.kind, item.key);
      } else if (target.format === 'skills-dir' && item.kind === 'skill') {
        filePath = join(target.filePath, item.key, 'SKILL.md');
      }

      try {
        // Record fresh file hash for plan_stale check
        if (target.format === 'skills-dir') {
          const manifestPath = join(target.filePath, SKILL_MANIFEST_FILE);
          fileHashes[manifestPath] = await fileContentHash(allowedRoot, manifestPath);
          fileHashes[filePath] = await fileContentHash(allowedRoot, filePath);
          if (item.payload && item.kind === 'skill') {
            for (const f of (item.payload as SkillPayload).files) {
              const safeRel = assertSafeRelativePath(f.path);
              const abs = join(target.filePath, item.key, safeRel);
              await assertNoSymlinkEscape(allowedRoot, abs);
              fileHashes[abs] = await fileContentHash(allowedRoot, abs);
            }
          }
        } else {
          fileHashes[filePath] = await fileContentHash(allowedRoot, filePath);
        }

        if (item.action === 'push_to_device' && item.payload) {
          if (target.format === 'json-claude' || target.format === 'json-agy') {
            const curServers = parseJsonMcpServers(await safeReadFile(allowedRoot, filePath));
            const nativeObj = toNativeJsonMcp(
              item.payload as McpPayload,
              target.format,
              homeDir,
              target.supportsEnvVarRef !== false,
              curServers[item.key],
            );
            refined.push({
              ...item,
              filePath,
              beforePreview: previewText(curServers[item.key]),
              afterPreview: previewText(nativeObj),
            });
            continue;
          }
          if (target.format === 'toml-codex') {
            const curServers = parseTomlMcpServers(await safeReadFile(allowedRoot, filePath));
            const block = renderTomlMcpServerBlock(
              item.key,
              item.payload as McpPayload,
              homeDir,
              target.supportsEnvVarRef !== false,
              curServers[item.key],
            );
            refined.push({
              ...item,
              filePath,
              beforePreview: previewText(curServers[item.key]),
              afterPreview: block,
            });
            continue;
          }
          if (target.format === 'markdown-block' || target.format === 'markdown-dir') {
            const mdItem = payloadToMarkdownItem(
              item.kind as 'memory' | 'rule',
              item.key,
              item.payload as MemoryPayload | RulePayload,
            );
            const existingText = await safeReadFile(allowedRoot, filePath);
            const parsed = existingText ? parseManagedMarkdown(existingText) : null;
            const prevItem = parsed?.items.find((x) => x.kind === item.kind && x.key === item.key);
            refined.push({
              ...item,
              filePath,
              beforePreview: prevItem ? prevItem.content : '',
              afterPreview: renderManagedMarkdownBlock([mdItem]) ?? '',
            });
            continue;
          }
          if (target.format === 'skills-dir') {
            const manifest = await readSkillsManifest(target.filePath);
            const cur = await readManagedSkill(target.filePath, item.key, manifest);
            refined.push({
              ...item,
              filePath,
              beforePreview: cur.payload ? previewText(cur.payload.files.map((f) => f.path)) : '',
              afterPreview: previewText((item.payload as SkillPayload).files.map((f) => f.path)),
            });
            continue;
          }
        }

        if (item.action === 'delete_on_device' || item.action === 'prune_unscoped') {
          refined.push({
            ...item,
            filePath,
            beforePreview: item.localPayload ? previewText(item.localPayload) : '(present)',
            afterPreview: '(removed)',
          });
          continue;
        }

        if (item.action === 'pull_to_hub') {
          refined.push({
            ...item,
            filePath,
            beforePreview: item.payload ? previewText(item.payload) : '',
            afterPreview: item.localPayload ? previewText(item.localPayload) : '',
          });
          continue;
        }

        refined.push({ ...item, filePath });
      } catch (err) {
        if (
          err instanceof PierError &&
          (err.code === 'env_ref_unsupported' || err.code === 'transport_unsupported')
        ) {
          refined.push({
            ...item,
            filePath,
            action: 'skip',
            reason: err.code,
            errorCode: err.code,
            errorMessage: err.message,
          });
        } else {
          refined.push({
            ...item,
            filePath,
            action: 'error',
            errorCode: err instanceof PierError ? err.code : 'plan_error',
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    const output: DevicePlanOutput = { items: refined, fileHashes, deviceConfigHash };
    return output;
  });

  const verifyPreconditions = async (
    expectedFileHashes: Record<string, string> | undefined,
    expectedDeviceConfigHash: string | undefined,
    resolved: ResolvedTargets,
    currentDeviceConfigHash: string,
  ) => {
    if (expectedDeviceConfigHash && expectedDeviceConfigHash !== currentDeviceConfigHash) {
      throw new PierError(
        'plan_stale',
        '设备本机同步配置（local.json 或目标映射）在预览后已变更，请重新生成同步计划。',
        409,
      );
    }
    const findAllowedRootForPath = (filePath: string): string => {
      const abs = resolve(filePath);
      for (const target of resolved.targets) {
        const root = resolved.allowedRoots.get(target.targetKey) ?? dirname(target.filePath);
        if (abs === resolve(target.filePath) || abs.startsWith(resolve(root) + '/')) {
          return root;
        }
      }
      return dirname(abs);
    };
    for (const [filePath, expectedHash] of Object.entries(expectedFileHashes ?? {})) {
      const root = findAllowedRootForPath(filePath);
      const currentHash = await fileContentHash(root, filePath);
      if (currentHash !== expectedHash) {
        throw new PierError(
          'plan_stale',
          `设备文件 ${filePath} 在预览后已发生变更，请重新生成同步计划。`,
          409,
        );
      }
    }
  };

  host.registerMethod('verify', async (rawInput) => {
    const input = (rawInput ?? {}) as DeviceVerifyInput;
    store.assertOwnerBinding(input.workspaceId, input.ownerKey, false);
    const { resolved, deviceConfigHash } = await getContextInfo();
    await verifyPreconditions(
      input.expectedFileHashes,
      input.expectedDeviceConfigHash,
      resolved,
      deviceConfigHash,
    );
    return { ok: true };
  });

  host.registerMethod('readUnmanagedForAdopt', async (rawInput) => {
    const input = (rawInput ?? {}) as DeviceReadUnmanagedInput;
    store.assertOwnerBinding(input.workspaceId, input.ownerKey, false);
    const { homeDir, resolved } = await getContextInfo();
    const target = resolved.targets.find((t) => t.targetKey === input.targetKey);
    if (!target) {
      throw new PierError('target_not_found', `设备上找不到目标配置映射 ${input.targetKey}。`, 404);
    }
    const allowedRoot = resolved.allowedRoots.get(target.targetKey) ?? dirname(target.filePath);
    if (target.format === 'skills-dir' && input.kind === 'skill') {
      const manifest = await readSkillsManifest(target.filePath);
      const info = await readManagedSkill(target.filePath, input.key, manifest);
      if (!info.present || !info.payload) {
        throw new PierError('asset_not_found', `设备上未找到待接管的 Skill "${input.key}"。`, 404);
      }
      assertNoSecrets('skill', info.payload);
      return { payload: info.payload, contentHash: hashPayload('skill', info.payload) };
    }
    if ((target.format === 'json-claude' || target.format === 'json-agy') && input.kind === 'mcp') {
      const servers = parseJsonMcpServers(await safeReadFile(allowedRoot, target.filePath));
      if (!Object.hasOwn(servers, input.key)) {
        throw new PierError('asset_not_found', `设备上未找到待接管的 MCP "${input.key}"。`, 404);
      }
      const payload = fromNativeJsonMcp(servers[input.key], target.format, homeDir);
      assertNoSecrets('mcp', payload);
      return { payload, contentHash: hashPayload('mcp', payload) };
    }
    if (target.format === 'toml-codex' && input.kind === 'mcp') {
      const servers = parseTomlMcpServers(await safeReadFile(allowedRoot, target.filePath));
      if (!Object.hasOwn(servers, input.key)) {
        throw new PierError(
          'asset_not_found',
          `设备上未找到待接管的 Codex MCP "${input.key}"。`,
          404,
        );
      }
      const payload = fromNativeTomlMcp(servers[input.key], homeDir);
      assertNoSecrets('mcp', payload);
      return { payload, contentHash: hashPayload('mcp', payload) };
    }
    if (target.format === 'markdown-dir' && (input.kind === 'memory' || input.kind === 'rule')) {
      const filePath = agyManagedRuleFilePath(target.filePath, input.kind, input.key);
      const raw = await safeReadFile(allowedRoot, filePath);
      if (raw === null) {
        throw new PierError('asset_not_found', `设备上未找到待接管的规则文件 ${filePath}。`, 404);
      }
      const payload = canonicalizePayload(input.kind, { content: raw });
      assertNoSecrets(input.kind, payload);
      return { payload, contentHash: hashPayload(input.kind, payload) };
    }
    throw new PierError('invalid_request', '不支持接管该目标类型。', 400);
  });

  host.registerMethod('apply', async (rawInput) => {
    const input = rawInput as DeviceApplyInput;
    store.assertOwnerBinding(input.workspaceId, input.ownerKey, true);
    const { homeDir, resolved, deviceConfigHash } = await getContextInfo();
    const targetByKey = new Map(resolved.targets.map((t) => [t.targetKey, t]));

    // 1. Strict stale check BEFORE touching a single file!
    await verifyPreconditions(
      input.expectedFileHashes,
      input.expectedDeviceConfigHash,
      resolved,
      deviceConfigHash,
    );

    const snapshots: DeviceAppliedSnapshotSummary[] = [];
    const conflictCopies: Record<string, string> = {};

    // Group write items by targetKey
    const writeByTarget = new Map<string, SyncPlanItem[]>();
    for (const item of input.items ?? []) {
      if (
        item.action === 'push_to_device' ||
        item.action === 'delete_on_device' ||
        item.action === 'prune_unscoped'
      ) {
        const list = writeByTarget.get(item.targetKey) ?? [];
        list.push(item);
        writeByTarget.set(item.targetKey, list);
      } else if (item.action === 'advance_baseline') {
        store.upsertBaseline({
          targetKey: item.targetKey,
          kind: item.kind,
          key: item.key,
          baseRevision: item.hubRevision ?? item.baseRevision ?? 1,
          baseHash: item.hubHash ?? '',
          lastProjectedHash: item.localHash ?? item.hubHash ?? '',
          baseDeleted: item.hubHash === null,
        });
      } else if (item.action === 'conflict') {
        // Write conflict copy inside isolated plugin state dir without overwriting target config!
        const conflictsDir = join(syncPluginDir(host.stateDir), 'conflicts');
        await mkdir(conflictsDir, { recursive: true, mode: 0o700 });
        const copyFile = join(conflictsDir, `${item.id}.json`);
        const tmp = `${copyFile}.${randomUUID()}.tmp`;
        const copyDoc = {
          conflictItemId: item.id,
          planId: input.planId,
          deviceId: host.deviceId,
          kind: item.kind,
          key: item.key,
          filePath: item.filePath,
          reason: item.conflictReason ?? 'both_modified',
          hubRevision: item.hubRevision ?? 0,
          localHash: item.localHash ?? null,
          localPayload: item.localPayload ?? null,
          hubHash: item.hubHash ?? null,
          hubPayload: item.payload ?? null,
          savedAt: new Date().toISOString(),
        };
        await writeFile(tmp, JSON.stringify(copyDoc, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        await chmod(tmp, 0o600).catch(() => {});
        await rename(tmp, copyFile);
        conflictCopies[item.id] = copyFile;
      }
    }

    const recordSnapshot = (
      targetKey: string,
      filePath: string,
      kind: string,
      summary: string,
      snapshotData: StoredRollbackSnapshot,
      affectedItems: SyncPlanItem[],
    ) => {
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      const beforeBaselines = affectedItems.map((it) => ({
        targetKey: it.targetKey,
        kind: it.kind,
        key: it.key,
        baseline: store.getBaseline(it.targetKey, it.kind, it.key) ?? null,
        wasManaged: store.isManagedKey(it.targetKey, it.kind, it.key),
      }));
      store.saveSnapshot({
        id,
        planId: input.planId,
        targetKey,
        filePath,
        kind,
        payload: { snapshot: snapshotData, beforeBaselines },
        createdAt,
      });
      snapshots.push({ id, targetKey, filePath, kind, summary, createdAt });
    };

    for (const [targetKey, items] of writeByTarget.entries()) {
      const target = targetByKey.get(targetKey);
      if (!target) continue;
      const allowedRoot = resolved.allowedRoots.get(targetKey) ?? dirname(target.filePath);

      if (target.format === 'markdown-block') {
        const existingText = await safeReadFile(allowedRoot, target.filePath);
        const parsed = existingText ? parseManagedMarkdown(existingText) : null;
        const itemMap = new Map<string, ManagedMarkdownItem>();
        for (const existing of parsed?.items ?? []) {
          itemMap.set(assetCompositeKey(existing.kind, existing.key), existing);
        }

        for (const it of items) {
          const comp = assetCompositeKey(it.kind, it.key);
          if (it.action === 'push_to_device' && it.payload) {
            itemMap.set(
              comp,
              payloadToMarkdownItem(
                it.kind as 'memory' | 'rule',
                it.key,
                it.payload as MemoryPayload | RulePayload,
              ),
            );
          } else {
            itemMap.delete(comp);
          }
        }

        const snap = await writeManagedMarkdownFile(
          allowedRoot,
          target.filePath,
          [...itemMap.values()],
          'markdown-block',
        );
        recordSnapshot(
          targetKey,
          target.filePath,
          target.format,
          `更新受管 Markdown 区块（${items.length} 项）`,
          snap,
          items,
        );

        for (const it of items) {
          if (it.action === 'push_to_device') {
            store.markManagedKey(targetKey, target.filePath, it.kind, it.key);
            store.upsertBaseline({
              targetKey,
              kind: it.kind,
              key: it.key,
              baseRevision: it.hubRevision ?? 1,
              baseHash: it.hubHash ?? '',
              lastProjectedHash: it.hubHash ?? '',
              baseDeleted: false,
            });
          } else if (it.action === 'delete_on_device') {
            store.unmarkManagedKey(targetKey, it.kind, it.key);
            store.upsertBaseline({
              targetKey,
              kind: it.kind,
              key: it.key,
              baseRevision: it.hubRevision ?? 1,
              baseHash: '',
              lastProjectedHash: '',
              baseDeleted: true,
            });
          } else if (it.action === 'prune_unscoped') {
            store.unmarkManagedKey(targetKey, it.kind, it.key);
            store.deleteBaseline(targetKey, it.kind, it.key);
          }
        }
        continue;
      }

      if (target.format === 'markdown-dir') {
        for (const it of items) {
          const filePath = agyManagedRuleFilePath(
            target.filePath,
            it.kind as 'memory' | 'rule',
            it.key,
          );
          const nextItems =
            it.action === 'push_to_device' && it.payload
              ? [
                  payloadToMarkdownItem(
                    it.kind as 'memory' | 'rule',
                    it.key,
                    it.payload as MemoryPayload | RulePayload,
                  ),
                ]
              : [];
          const snap = await writeManagedMarkdownFile(
            allowedRoot,
            filePath,
            nextItems,
            'markdown-dir',
          );
          recordSnapshot(
            targetKey,
            filePath,
            target.format,
            `${it.action === 'push_to_device' ? '写入' : '移除'}受管规则文件 ${it.kind}:${it.key}`,
            snap,
            [it],
          );

          if (it.action === 'push_to_device') {
            store.markManagedKey(targetKey, filePath, it.kind, it.key);
            store.upsertBaseline({
              targetKey,
              kind: it.kind,
              key: it.key,
              baseRevision: it.hubRevision ?? 1,
              baseHash: it.hubHash ?? '',
              lastProjectedHash: it.hubHash ?? '',
              baseDeleted: false,
            });
          } else if (it.action === 'delete_on_device') {
            store.unmarkManagedKey(targetKey, it.kind, it.key);
            store.upsertBaseline({
              targetKey,
              kind: it.kind,
              key: it.key,
              baseRevision: it.hubRevision ?? 1,
              baseHash: '',
              lastProjectedHash: '',
              baseDeleted: true,
            });
          } else if (it.action === 'prune_unscoped') {
            store.unmarkManagedKey(targetKey, it.kind, it.key);
            store.deleteBaseline(targetKey, it.kind, it.key);
          }
        }
        continue;
      }

      if (target.format === 'json-claude' || target.format === 'json-agy') {
        const existingServers = parseJsonMcpServers(
          await safeReadFile(allowedRoot, target.filePath),
        );
        const mutations: Array<{ key: string; value: Record<string, unknown> | undefined }> = [];
        for (const it of items) {
          if (
            it.action === 'push_to_device' &&
            Object.hasOwn(existingServers, it.key) &&
            !store.isManagedKey(targetKey, 'mcp', it.key)
          ) {
            throw new PierError(
              'unmanaged_collision',
              `JSON 配置 ${target.filePath} 中已存在未托管 MCP "${it.key}"，已拒绝覆盖。`,
              409,
            );
          }
          if (it.action === 'push_to_device' && it.payload) {
            mutations.push({
              key: it.key,
              value: toNativeJsonMcp(
                it.payload as McpPayload,
                target.format as JsonMcpFormat,
                homeDir,
                target.supportsEnvVarRef !== false,
                existingServers[it.key],
              ),
            });
          } else {
            mutations.push({ key: it.key, value: undefined });
          }
        }

        const snap = await writeJsonMcpFile(
          allowedRoot,
          target.filePath,
          target.format as JsonMcpFormat,
          mutations,
        );
        recordSnapshot(
          targetKey,
          target.filePath,
          target.format,
          `局部更新 JSON MCP 配置（${items.length} 项）`,
          snap,
          items,
        );

        for (const it of items) {
          if (it.action === 'push_to_device') {
            store.markManagedKey(targetKey, target.filePath, 'mcp', it.key);
            store.upsertBaseline({
              targetKey,
              kind: 'mcp',
              key: it.key,
              baseRevision: it.hubRevision ?? 1,
              baseHash: it.hubHash ?? '',
              lastProjectedHash: it.hubHash ?? '',
              baseDeleted: false,
            });
          } else if (it.action === 'delete_on_device') {
            store.unmarkManagedKey(targetKey, 'mcp', it.key);
            store.upsertBaseline({
              targetKey,
              kind: 'mcp',
              key: it.key,
              baseRevision: it.hubRevision ?? 1,
              baseHash: '',
              lastProjectedHash: '',
              baseDeleted: true,
            });
          } else if (it.action === 'prune_unscoped') {
            store.unmarkManagedKey(targetKey, 'mcp', it.key);
            store.deleteBaseline(targetKey, 'mcp', it.key);
          }
        }
        continue;
      }

      if (target.format === 'toml-codex') {
        const existingServers = parseTomlMcpServers(
          await safeReadFile(allowedRoot, target.filePath),
        );
        const mutations: Array<{ key: string; block: string | null }> = [];
        for (const it of items) {
          if (
            it.action === 'push_to_device' &&
            Object.hasOwn(existingServers, it.key) &&
            !store.isManagedKey(targetKey, 'mcp', it.key)
          ) {
            throw new PierError(
              'unmanaged_collision',
              `Codex config.toml 中已存在未托管 MCP "${it.key}"，已拒绝覆盖。`,
              409,
            );
          }
          if (it.action === 'push_to_device' && it.payload) {
            mutations.push({
              key: it.key,
              block: renderTomlMcpServerBlock(
                it.key,
                it.payload as McpPayload,
                homeDir,
                target.supportsEnvVarRef !== false,
                existingServers[it.key],
              ),
            });
          } else {
            mutations.push({ key: it.key, block: null });
          }
        }

        const snap = await writeTomlMcpFile(allowedRoot, target.filePath, mutations);
        recordSnapshot(
          targetKey,
          target.filePath,
          target.format,
          `局部更新 Codex TOML MCP 配置（${items.length} 项）`,
          snap,
          items,
        );

        for (const it of items) {
          if (it.action === 'push_to_device') {
            store.markManagedKey(targetKey, target.filePath, 'mcp', it.key);
            store.upsertBaseline({
              targetKey,
              kind: 'mcp',
              key: it.key,
              baseRevision: it.hubRevision ?? 1,
              baseHash: it.hubHash ?? '',
              lastProjectedHash: it.hubHash ?? '',
              baseDeleted: false,
            });
          } else if (it.action === 'delete_on_device') {
            store.unmarkManagedKey(targetKey, 'mcp', it.key);
            store.upsertBaseline({
              targetKey,
              kind: 'mcp',
              key: it.key,
              baseRevision: it.hubRevision ?? 1,
              baseHash: '',
              lastProjectedHash: '',
              baseDeleted: true,
            });
          } else if (it.action === 'prune_unscoped') {
            store.unmarkManagedKey(targetKey, 'mcp', it.key);
            store.deleteBaseline(targetKey, 'mcp', it.key);
          }
        }
        continue;
      }

      if (target.format === 'skills-dir') {
        for (const it of items) {
          const payload =
            it.action === 'push_to_device' && it.payload ? (it.payload as SkillPayload) : null;
          const snap = await writeManagedSkill(target.filePath, it.key, payload);
          const skillPath = join(target.filePath, it.key, 'SKILL.md');
          recordSnapshot(
            targetKey,
            skillPath,
            target.format,
            `${payload ? '同步' : '移除'} Skill ${it.key}`,
            snap,
            [it],
          );

          if (it.action === 'push_to_device') {
            store.markManagedKey(targetKey, skillPath, 'skill', it.key);
            store.upsertBaseline({
              targetKey,
              kind: 'skill',
              key: it.key,
              baseRevision: it.hubRevision ?? 1,
              baseHash: it.hubHash ?? '',
              lastProjectedHash: it.hubHash ?? '',
              baseDeleted: false,
            });
          } else if (it.action === 'delete_on_device') {
            store.unmarkManagedKey(targetKey, 'skill', it.key);
            store.upsertBaseline({
              targetKey,
              kind: 'skill',
              key: it.key,
              baseRevision: it.hubRevision ?? 1,
              baseHash: '',
              lastProjectedHash: '',
              baseDeleted: true,
            });
          } else if (it.action === 'prune_unscoped') {
            store.unmarkManagedKey(targetKey, 'skill', it.key);
            store.deleteBaseline(targetKey, 'skill', it.key);
          }
        }
      }
    }

    const result: DeviceApplyOutput = { snapshots, conflictCopies };
    return result;
  });

  host.registerMethod('commitBaselines', async (rawInput) => {
    const input = rawInput as DeviceCommitBaselinesInput;
    store.assertOwnerBinding(input.workspaceId, input.ownerKey, true);
    const { resolved } = await getContextInfo();
    const targetByKey = new Map(resolved.targets.map((t) => [t.targetKey, t]));
    const snapshots: DeviceAppliedSnapshotSummary[] = [];

    for (const u of input.updates ?? []) {
      const target = targetByKey.get(u.targetKey);
      if (u.markManaged && u.filePath) {
        // Explicit adoption of an unmarked Agy markdown-dir rule: atomically wrap in standard managed block
        // and preserve a lossless rollback snapshot of the original raw file BEFORE registering managed status.
        if (
          target?.format === 'markdown-dir' &&
          (u.kind === 'memory' || u.kind === 'rule') &&
          u.adoptMarkdownPayload
        ) {
          const allowedRoot = resolved.allowedRoots.get(target.targetKey) ?? dirname(u.filePath);
          const ruleFile = agyManagedRuleFilePath(target.filePath, u.kind, u.key);
          const beforeRaw = await safeReadFile(allowedRoot, ruleFile);
          const parsedBefore = beforeRaw !== null ? parseManagedMarkdown(beforeRaw) : null;
          if (beforeRaw !== null && !parsedBefore?.hasBlock) {
            const mdItem = payloadToMarkdownItem(u.kind, u.key, u.adoptMarkdownPayload);
            const block = renderManagedMarkdownBlock([mdItem])!;
            await atomicWriteFile(allowedRoot, ruleFile, block + '\n');
            const snapId = randomUUID();
            const createdAt = new Date().toISOString();
            const adoptSnap: MarkdownAdoptRollbackSnapshot = {
              kind: 'markdown-adopt',
              filePath: ruleFile,
              beforeRawText: beforeRaw,
              afterManagedBlock: block,
            };
            const prevBaseline = store.getBaseline(u.targetKey, u.kind, u.key) ?? null;
            const prevManaged = store.isManagedKey(u.targetKey, u.kind, u.key);
            store.saveSnapshot({
              id: snapId,
              planId: input.planId ?? 'adopt',
              targetKey: u.targetKey,
              filePath: ruleFile,
              kind: 'markdown-adopt',
              payload: {
                snapshot: adoptSnap,
                beforeBaselines: [
                  {
                    targetKey: u.targetKey,
                    kind: u.kind,
                    key: u.key,
                    baseline: prevBaseline,
                    wasManaged: prevManaged,
                  },
                ],
              },
              createdAt,
            });
            snapshots.push({
              id: snapId,
              targetKey: u.targetKey,
              filePath: ruleFile,
              kind: 'markdown-adopt',
              summary: `显式接管并转换为受管规则区块 ${u.kind}:${u.key}`,
              createdAt,
            });
          }
        }

        store.markManagedKey(u.targetKey, u.filePath, u.kind, u.key);
        if (u.kind === 'skill' && target?.format === 'skills-dir') {
          const manifest = await readSkillsManifest(target.filePath);
          const existingFiles = manifest.skills[u.key]?.files ?? [];
          const nextFiles = [
            ...new Set([
              ...existingFiles,
              ...(u.skillFiles?.length ? u.skillFiles : ['SKILL.md']).map(assertSafeRelativePath),
            ]),
          ].sort();
          manifest.skills[u.key] = {
            ...(manifest.skills[u.key]?.description
              ? { description: manifest.skills[u.key].description }
              : {}),
            files: nextFiles,
          };
          await writeSkillsManifest(target.filePath, manifest);
        }
      } else if (u.baseDeleted) {
        store.unmarkManagedKey(u.targetKey, u.kind, u.key);
      }
      store.upsertBaseline({
        targetKey: u.targetKey,
        kind: u.kind,
        key: u.key,
        baseRevision: u.baseRevision,
        baseHash: u.baseHash,
        lastProjectedHash: u.baseHash,
        baseDeleted: u.baseDeleted,
      });
    }
    return { ok: true, ...(snapshots.length ? { snapshots } : {}) };
  });

  host.registerMethod('status', async () => {
    const { os, deviceTags, resolved } = await getContextInfo();
    return {
      deviceId: host.deviceId,
      os,
      platform: `${process.platform}/${process.arch}`,
      deviceTags,
      targets: resolved.targets,
      unsupportedSources: resolved.unsupportedSources,
      baselineCount: store.listBaselines().length,
    };
  });

  host.registerMethod('rollback', async (rawInput) => {
    const input = rawInput as { snapshotId?: string; workspaceId?: string; ownerKey?: string };
    store.assertOwnerBinding(input?.workspaceId, input?.ownerKey, false);
    if (!input?.snapshotId || typeof input.snapshotId !== 'string') {
      throw new PierError('invalid_request', '缺少 snapshotId。', 400);
    }
    const record = store.getSnapshot(input.snapshotId);
    if (!record) {
      throw new PierError('snapshot_not_found', '设备上未找到该同步快照。', 404);
    }
    if (record.rolledBackAt) {
      throw new PierError('already_rolled_back', '该快照已经回滚过。', 409);
    }

    const { resolved } = await getContextInfo();
    const allowedRoot = resolved.allowedRoots.get(record.targetKey) ?? dirname(record.filePath);

    const payload = record.payload as {
      snapshot: StoredRollbackSnapshot;
      beforeBaselines?: Array<{
        targetKey: string;
        kind: SyncAssetKind;
        key: string;
        baseline: {
          baseRevision: number;
          baseHash: string;
          lastProjectedHash: string;
          baseDeleted: boolean;
        } | null;
        wasManaged: boolean;
      }>;
    };
    const snap = payload.snapshot;

    if (snap.kind === 'markdown-block' || snap.kind === 'markdown-dir') {
      await rollbackManagedMarkdownFile(allowedRoot, snap);
    } else if (snap.kind === 'markdown-adopt') {
      const current = await safeReadFile(allowedRoot, snap.filePath);
      const currentParsed = current !== null ? parseManagedMarkdown(current) : null;
      if (!currentParsed?.hasBlock || currentParsed.block !== snap.afterManagedBlock) {
        throw new PierError(
          'rollback_conflict',
          `文件 ${snap.filePath} 的受管区块在接管后被手工修改，已拒绝覆盖回滚。`,
          409,
        );
      }
      const { before, after } = currentParsed;
      let restored: string;
      if (before === '' && (after === '' || after === '\n' || after === '\r\n')) {
        restored = snap.beforeRawText;
      } else {
        const needLeadingSep =
          before.length > 0 && !before.endsWith('\n') && !snap.beforeRawText.startsWith('\n');
        const trimmedAfter =
          snap.beforeRawText.endsWith('\r\n') && after.startsWith('\r\n')
            ? after.slice(2)
            : snap.beforeRawText.endsWith('\n') && after.startsWith('\n')
              ? after.slice(1)
              : after;
        const needTrailingSep =
          trimmedAfter.length > 0 &&
          !snap.beforeRawText.endsWith('\n') &&
          !trimmedAfter.startsWith('\n');
        restored =
          before +
          (needLeadingSep ? '\n' : '') +
          snap.beforeRawText +
          (needTrailingSep ? '\n' : '') +
          trimmedAfter;
      }
      await atomicWriteFile(allowedRoot, snap.filePath, restored);
    } else if (snap.kind === 'json-claude' || snap.kind === 'json-agy') {
      await rollbackJsonMcpFile(allowedRoot, snap);
    } else if (snap.kind === 'toml-codex') {
      await rollbackTomlMcpFile(allowedRoot, snap);
    } else if (snap.kind === 'skills-dir') {
      await rollbackManagedSkill(snap);
    } else {
      throw new PierError('invalid_request', '不支持的快照类型。', 400);
    }

    // Restore baselines & managed markers to pre-apply state
    for (const prev of payload.beforeBaselines ?? []) {
      if (prev.baseline) {
        store.upsertBaseline({
          targetKey: prev.targetKey,
          kind: prev.kind,
          key: prev.key,
          baseRevision: prev.baseline.baseRevision,
          baseHash: prev.baseline.baseHash,
          lastProjectedHash: prev.baseline.lastProjectedHash,
          baseDeleted: prev.baseline.baseDeleted,
        });
      } else {
        store.deleteBaseline(prev.targetKey, prev.kind, prev.key);
      }
      if (prev.wasManaged) {
        store.markManagedKey(prev.targetKey, record.filePath, prev.kind, prev.key);
      } else {
        store.unmarkManagedKey(prev.targetKey, prev.kind, prev.key);
      }
    }

    store.markSnapshotRolledBack(record.id);
    return {
      rolledBack: true,
      snapshotId: record.id,
      filePath: record.filePath,
    };
  });

  return {
    close() {
      store.close();
    },
  };
}
