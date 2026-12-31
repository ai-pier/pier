import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import {
  buildDurableAssetIdPreimage,
  controlledAssetRefSchema,
  inputBindingBaselineSchema,
  isValidImageAssetKey,
  PierError,
  type ControlledAssetRef,
  type InputBinding,
  type InputBindingBaseline,
  type InputBindingProofKind,
  type InputBindingState,
} from '@ai-pier/core';
import { rasterType } from '../../raster.ts';
import type { InputBindingRow } from './types.ts';

export const CONTROLLED_ASSETS_DIRNAME = 'session-assets';
export const MAX_CONTROLLED_ASSET_BYTES = 24 * 1024 * 1024;
export const DEFAULT_LEGACY_ALIAS_TTL_MS = 30 * 60 * 1000;
const RELATIVE_ASSET_PATH_PATTERN = /^[a-f0-9]{2}\/[a-f0-9]{64}$/;

export function computeDurableAssetId(input: {
  source: string;
  nativeSessionId: string;
  operationId: string;
  ordinal: number;
  sha256: string;
}): string {
  return createHash('sha256').update(buildDurableAssetIdPreimage(input)).digest('hex');
}

export function controlledAssetsRoot(stateDir: string): string {
  return join(stateDir, CONTROLLED_ASSETS_DIRNAME);
}

export function controlledAssetRelativeLocation(assetId: string): string {
  if (!isValidImageAssetKey(assetId)) {
    throw new PierError('invalid_request', '图片资源键格式无效。', 400);
  }
  return `${assetId.slice(0, 2)}/${assetId}`;
}

/**
 * Atomically write a verified raster image into `<stateDir>/session-assets/<prefix>/<assetId>`.
 * Returns the relative location only after the bytes are durably renamed into place.
 */
export function writeControlledAssetFile(
  stateDir: string,
  assetId: string,
  bytes: Uint8Array,
  expectedSha256: string,
): { relativeLocation: string; byteLength: number } {
  const relativeLocation = controlledAssetRelativeLocation(assetId);
  if (bytes.byteLength <= 0 || bytes.byteLength > MAX_CONTROLLED_ASSET_BYTES) {
    throw new PierError('image_too_large', '图片超过受控资源大小限制。', 413);
  }
  const buf = Buffer.from(bytes);
  if (!rasterType(buf)) {
    throw new PierError('image_format', '受控资源不是受支持的栅格图像。', 415);
  }
  const actualSha = createHash('sha256').update(buf).digest('hex');
  if (actualSha !== expectedSha256) {
    throw new PierError('invalid_image', '图片校验值不一致。', 400);
  }
  const root = controlledAssetsRoot(stateDir);
  const target = join(root, relativeLocation);
  const shardDir = dirname(target);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(shardDir, { recursive: true, mode: 0o700 });
  const tempPath = join(shardDir, `${assetId}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, buf, { mode: 0o600 });
    renameSync(tempPath, target);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Ignore best-effort temp cleanup after write failure.
    }
    throw error;
  }
  return { relativeLocation, byteLength: buf.byteLength };
}

/**
 * Read a controlled asset strictly by its relative location inside `<stateDir>/session-assets`.
 * Enforces root containment, realpath, regular-file (no symlinks), size, format, and SHA-256 checks.
 * Throws explicit `image_unavailable` (404) when the backing file is deleted or fails verification.
 */
export function readControlledAssetFile(
  stateDir: string,
  relativeLocation: string,
  expectedSha256: string,
): Uint8Array {
  if (!RELATIVE_ASSET_PATH_PATTERN.test(relativeLocation)) {
    throw new PierError('image_unavailable', '受控图片路径无效。', 404);
  }
  const root = controlledAssetsRoot(stateDir);
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    throw new PierError('image_unavailable', '受控图片存储目录不可用。', 404);
  }
  const candidate = join(rootReal, relativeLocation);
  let linkStat;
  try {
    linkStat = lstatSync(candidate);
  } catch {
    throw new PierError('image_unavailable', '该图片源文件已不存在。', 404);
  }
  if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
    throw new PierError('image_unavailable', '受控图片目标不是普通文件。', 404);
  }
  let fileReal: string;
  try {
    fileReal = realpathSync(candidate);
  } catch {
    throw new PierError('image_unavailable', '该图片源文件不可访问。', 404);
  }
  const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  if (!fileReal.startsWith(prefix)) {
    throw new PierError('image_unavailable', '图片路径超出受控根目录边界。', 404);
  }
  if (linkStat.size <= 0 || linkStat.size > MAX_CONTROLLED_ASSET_BYTES) {
    throw new PierError('image_too_large', '受控图片大小超出允许范围。', 413);
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(fileReal);
  } catch {
    throw new PierError('image_unavailable', '无法读取图片源文件。', 404);
  }
  if (!rasterType(bytes)) {
    throw new PierError('image_format', '受控图片格式校验失败。', 415);
  }
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  if (actualSha !== expectedSha256) {
    throw new PierError('image_unavailable', '受控图片内容校验不匹配。', 404);
  }
  return bytes;
}

export function deleteControlledAssetFile(stateDir: string, relativeLocation: string): void {
  if (!RELATIVE_ASSET_PATH_PATTERN.test(relativeLocation)) return;
  const target = join(controlledAssetsRoot(stateDir), relativeLocation);
  try {
    rmSync(target, { force: true });
  } catch {
    // Best-effort cleanup of unreferenced staged files.
  }
}

function parseJsonStringArray(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const valid = parsed.filter(
      (item): item is string => typeof item === 'string' && item.length > 0,
    );
    return valid.length ? valid : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonAssets(raw: string | null): ControlledAssetRef[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const valid: ControlledAssetRef[] = [];
    for (const item of parsed) {
      const checked = controlledAssetRefSchema.safeParse(item);
      if (checked.success) valid.push(checked.data);
    }
    return valid.length ? valid : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonBaseline(raw: string | null): InputBindingBaseline | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    const checked = inputBindingBaselineSchema.safeParse(parsed);
    return checked.success ? checked.data : undefined;
  } catch {
    return undefined;
  }
}

export function mapInputBindingRow(row: InputBindingRow): InputBinding {
  const nativeInputIds = parseJsonStringArray(row.native_input_ids_json);
  const assets = parseJsonAssets(row.assets_json);
  const baseline = parseJsonBaseline(row.baseline_json);
  return {
    workspaceId: row.workspace_id,
    source: row.source,
    sessionId: row.session_id,
    nativeSessionId: row.native_session_id,
    operationId: row.operation_id,
    ordinal: Number(row.ordinal),
    ...(row.client_message_id ? { clientMessageId: row.client_message_id } : {}),
    ...(row.native_group_id ? { nativeGroupId: row.native_group_id } : {}),
    ...(row.native_turn_id ? { nativeTurnId: row.native_turn_id } : {}),
    ...(nativeInputIds ? { nativeInputIds } : {}),
    ...(assets ? { assets } : {}),
    ...(baseline ? { baseline } : {}),
    proofKind: row.proof_kind as InputBindingProofKind,
    state: row.state as InputBindingState,
    revision: Number(row.revision),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function parsePublicSessionParts(
  sessionId: string,
): { source: string; nativeSessionId: string } | undefined {
  const hashed = /^([^.]+\.[a-f0-9]{24})\.(.+)$/.exec(sessionId);
  if (hashed) {
    return { source: hashed[1]!, nativeSessionId: hashed[2]! };
  }
  const split = sessionId.lastIndexOf('.');
  if (split <= 0 || split >= sessionId.length - 1) return undefined;
  return {
    source: sessionId.slice(0, split),
    nativeSessionId: sessionId.slice(split + 1),
  };
}
