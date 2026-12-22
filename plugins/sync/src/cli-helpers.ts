import { readFile } from 'node:fs/promises';
import { PierPluginCliError } from '@ai-pier/core/plugin';
import {
  deviceTagPattern,
  syncAssetKeyPattern,
  syncAssetKinds,
  syncDeviceOsList,
  type AssetScope,
  type SyncAssetKind,
  type SyncAssetPayload,
  type SyncConflictResolution,
  type SyncDeviceOs,
} from './model.ts';

export const syncConflictResolutions = [
  'keep_hub',
  'keep_device',
  'adopt_device',
  'dismiss',
] as const;

export function parseBoolOption(raw: string, flagName: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') {
    return false;
  }
  throw new PierPluginCliError(
    'invalid_argument',
    `参数 ${flagName} 必须是布尔值（true/false），收到：${raw}`,
    { exitCode: 2, recoverable: true },
  );
}

export function parsePositiveIntOption(raw: string, flagName: string, max?: number): number {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new PierPluginCliError(
      'invalid_argument',
      `参数 ${flagName} 必须是正整数，收到：${raw}`,
      { exitCode: 2, recoverable: true },
    );
  }
  const value = Number(trimmed);
  if (max !== undefined && value > max) {
    throw new PierPluginCliError(
      'invalid_argument',
      `参数 ${flagName} 不能大于 ${max}，收到：${raw}`,
      { exitCode: 2, recoverable: true },
    );
  }
  return value;
}

export function parseAssetKindArg(raw: string): SyncAssetKind {
  const kind = raw.trim();
  if ((syncAssetKinds as readonly string[]).includes(kind)) {
    return kind as SyncAssetKind;
  }
  throw new PierPluginCliError(
    'invalid_argument',
    `不支持的资产类型 "${raw}"，可选值：${syncAssetKinds.join(', ')}。`,
    { exitCode: 2, recoverable: true },
  );
}

export function parseAssetKeyArg(raw: string, label = 'key'): string {
  const key = raw.trim();
  if (!syncAssetKeyPattern.test(key)) {
    throw new PierPluginCliError(
      'invalid_argument',
      `${label} "${key}" 格式无效，仅允许小写字母、数字及 ._-（1~64 字符）。`,
      { exitCode: 2, recoverable: true },
    );
  }
  return key;
}

export function parseDeviceTagsCsv(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const tags = trimmed
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  for (const tag of tags) {
    if (!deviceTagPattern.test(tag)) {
      throw new PierPluginCliError(
        'invalid_argument',
        `设备标签 "${tag}" 格式无效，仅允许小写字母、数字及 ._-（1~64 字符）。`,
        { exitCode: 2, recoverable: true },
      );
    }
  }
  return [...new Set(tags)].sort();
}

export function parseOsCsv(raw: string): SyncDeviceOs[] {
  const allowed = new Set<string>(syncDeviceOsList);
  const values = raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  for (const val of values) {
    if (!allowed.has(val)) {
      throw new PierPluginCliError(
        'invalid_argument',
        `--os 包含不支持的系统 "${val}"，可选值：${syncDeviceOsList.join(', ')}。`,
        { exitCode: 2, recoverable: true },
      );
    }
  }
  return [...new Set(values)] as SyncDeviceOs[];
}

export function parseRuntimesCsv(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

export interface AssetWriteCliOptions {
  title?: string;
  content?: string;
  file?: string;
  payloadJson?: string;
  os?: string;
  tags?: string;
  runtimes?: string;
  expectedRevision?: string;
}

export async function parseAssetWriteInput(
  kind: SyncAssetKind,
  opts: AssetWriteCliOptions,
): Promise<{
  title?: string;
  payload: SyncAssetPayload;
  scope?: AssetScope;
  expectedRevision?: number;
}> {
  const sourcesCount = [opts.content, opts.file, opts.payloadJson].filter(
    (v) => v !== undefined,
  ).length;
  if (sourcesCount === 0) {
    throw new PierPluginCliError(
      'invalid_argument',
      '必须通过 --content、--file 或 --payload-json 提供资产内容。',
      { exitCode: 2, recoverable: true },
    );
  }
  if (sourcesCount > 1) {
    throw new PierPluginCliError(
      'invalid_argument',
      '--content、--file 与 --payload-json 只能三选一。',
      { exitCode: 2, recoverable: true },
    );
  }

  let payload: SyncAssetPayload;
  if (opts.payloadJson !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(opts.payloadJson);
    } catch {
      throw new PierPluginCliError(
        'invalid_argument',
        '--payload-json 必须是合法的 JSON 字符串。',
        {
          exitCode: 2,
          recoverable: true,
        },
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new PierPluginCliError('invalid_argument', '--payload-json 必须是 JSON 对象。', {
        exitCode: 2,
        recoverable: true,
      });
    }
    payload = parsed as SyncAssetPayload;
  } else {
    if (kind === 'mcp') {
      throw new PierPluginCliError(
        'invalid_argument',
        'mcp 类型资产请通过 --payload-json 提供配置（敏感变量须使用 ${ENV_VAR} 引用）。',
        { exitCode: 2, recoverable: true },
      );
    }
    const rawContent =
      opts.file !== undefined ? await readFile(opts.file, 'utf8') : (opts.content ?? '');
    const trimmedTitle = opts.title?.trim();
    if (kind === 'skill') {
      payload = {
        ...(trimmedTitle ? { description: trimmedTitle } : {}),
        files: [{ path: 'SKILL.md', content: rawContent }],
      };
    } else {
      payload = {
        ...(trimmedTitle ? { title: trimmedTitle } : {}),
        content: rawContent,
      };
    }
  }

  const hasScope = opts.os !== undefined || opts.tags !== undefined || opts.runtimes !== undefined;
  const scope: AssetScope | undefined = hasScope
    ? {
        ...(opts.os !== undefined && opts.os.trim() ? { os: parseOsCsv(opts.os) } : {}),
        ...(opts.tags !== undefined && opts.tags.trim()
          ? { deviceTags: parseDeviceTagsCsv(opts.tags) }
          : {}),
        ...(opts.runtimes !== undefined && opts.runtimes.trim()
          ? { runtimeIds: parseRuntimesCsv(opts.runtimes) }
          : {}),
      }
    : undefined;

  let expectedRevision: number | undefined;
  if (opts.expectedRevision !== undefined) {
    const trimmed = opts.expectedRevision.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new PierPluginCliError('invalid_argument', '--expected-revision 必须是非负整数。', {
        exitCode: 2,
        recoverable: true,
      });
    }
    expectedRevision = Number(trimmed);
  }

  return {
    ...(opts.title?.trim() ? { title: opts.title.trim() } : {}),
    payload,
    ...(scope ? { scope } : {}),
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  };
}

export function buildDevicePatch(opts: {
  enable?: boolean;
  disable?: boolean;
  enabled?: string;
  tags?: string;
}): { enabled?: boolean; deviceTags?: string[] } {
  if (opts.enable && opts.disable) {
    throw new PierPluginCliError('invalid_argument', '--enable 与 --disable 不能同时指定。', {
      exitCode: 2,
      recoverable: true,
    });
  }
  if ((opts.enable || opts.disable) && opts.enabled !== undefined) {
    throw new PierPluginCliError(
      'invalid_argument',
      '--enable/--disable 不能与 --enabled 同时指定。',
      { exitCode: 2, recoverable: true },
    );
  }
  const patch: { enabled?: boolean; deviceTags?: string[] } = {};
  if (opts.enable) patch.enabled = true;
  if (opts.disable) patch.enabled = false;
  if (opts.enabled !== undefined) patch.enabled = parseBoolOption(opts.enabled, '--enabled');
  if (opts.tags !== undefined) {
    patch.deviceTags = parseDeviceTagsCsv(opts.tags);
  }
  return patch;
}

export function resolveConflictStrategy(opts: {
  strategy?: SyncConflictResolution;
  resolution?: SyncConflictResolution;
}): SyncConflictResolution {
  if (opts.strategy && opts.resolution && opts.strategy !== opts.resolution) {
    throw new PierPluginCliError(
      'invalid_argument',
      '--strategy 与 --resolution 取值不一致，请只传其中一个。',
      { exitCode: 2, recoverable: true },
    );
  }
  const chosen = opts.strategy ?? opts.resolution;
  if (!chosen) {
    throw new PierPluginCliError(
      'invalid_argument',
      `必须指定 --strategy <${syncConflictResolutions.join('|')}>。`,
      { exitCode: 2, recoverable: true },
    );
  }
  return chosen;
}
