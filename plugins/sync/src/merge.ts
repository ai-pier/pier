import { randomUUID } from 'node:crypto';
import {
  assetCompositeKey,
  type AssetScope,
  type DeviceBaseline,
  type DeviceScanResult,
  type DeviceScannedItem,
  type DeviceTargetDescriptor,
  type SyncAsset,
  type SyncAssetKind,
  type SyncDeviceOs,
  type SyncPlanItem,
  type SyncPlanSummary,
  type TargetFormat,
} from './model.ts';
import { scanAssetForSecrets } from './security.ts';

export function targetAcceptsKind(format: TargetFormat, kind: SyncAssetKind): boolean {
  switch (format) {
    case 'markdown-block':
    case 'markdown-dir':
      return kind === 'memory' || kind === 'rule';
    case 'skills-dir':
      return kind === 'skill';
    case 'json-claude':
    case 'json-agy':
    case 'toml-codex':
      return kind === 'mcp';
  }
}

export function matchAssetScope(
  scope: AssetScope,
  device: { os: SyncDeviceOs; deviceTags: readonly string[]; runtimeIds: readonly string[] },
): { matched: true } | { matched: false; reason: string } {
  if (scope.os && scope.os.length > 0 && !scope.os.includes(device.os)) {
    return { matched: false, reason: `os_mismatch:${device.os}` };
  }
  if (
    scope.deviceTags &&
    scope.deviceTags.length > 0 &&
    !scope.deviceTags.some((tag) => device.deviceTags.includes(tag))
  ) {
    return { matched: false, reason: 'device_tag_mismatch' };
  }
  if (
    scope.runtimeIds &&
    scope.runtimeIds.length > 0 &&
    !scope.runtimeIds.some((rt) => device.runtimeIds.includes(rt))
  ) {
    return { matched: false, reason: 'runtime_mismatch' };
  }
  return { matched: true };
}

export function summarizePlanItems(items: readonly SyncPlanItem[]): SyncPlanSummary {
  const summary: SyncPlanSummary = {
    total: items.length,
    pushToDevice: 0,
    deleteOnDevice: 0,
    pruneUnscoped: 0,
    pullToHub: 0,
    deleteOnHub: 0,
    advanceBaseline: 0,
    conflicts: 0,
    skipped: 0,
    errors: 0,
  };
  for (const item of items) {
    switch (item.action) {
      case 'push_to_device':
        summary.pushToDevice++;
        break;
      case 'delete_on_device':
        summary.deleteOnDevice++;
        break;
      case 'prune_unscoped':
        summary.pruneUnscoped++;
        break;
      case 'pull_to_hub':
        summary.pullToHub++;
        break;
      case 'delete_on_hub':
        summary.deleteOnHub++;
        break;
      case 'advance_baseline':
        summary.advanceBaseline++;
        break;
      case 'conflict':
        summary.conflicts++;
        break;
      case 'skip':
        summary.skipped++;
        break;
      case 'error':
        summary.errors++;
        break;
      case 'noop':
        break;
    }
  }
  return summary;
}

function effectiveNote(target: DeviceTargetDescriptor): string | undefined {
  if (target.overrideDetected && target.fallbackFile) {
    return `检测到 AGENTS.override.md，Codex 实际生效文件为 ${target.filePath}（覆盖 ${target.fallbackFile}）`;
  }
  return undefined;
}

export function computeDeviceMergePlan(input: {
  deviceId: string;
  scan: DeviceScanResult;
  hubAssets: readonly SyncAsset[];
  extraDeviceTags?: readonly string[];
}): SyncPlanItem[] {
  const { deviceId, scan, hubAssets } = input;
  const deviceTags = [...new Set([...scan.deviceTags, ...(input.extraDeviceTags ?? [])])];
  const disabledSet = new Set(scan.disabledAssets);

  const hubByComp = new Map<string, SyncAsset>();
  for (const asset of hubAssets) {
    hubByComp.set(assetCompositeKey(asset.kind, asset.key), asset);
  }

  const baselineMap = new Map<string, DeviceBaseline>();
  for (const b of scan.baselines) {
    baselineMap.set(`${b.targetKey}::${assetCompositeKey(b.kind, b.key)}`, b);
  }

  const scannedMap = new Map<string, DeviceScannedItem>();
  for (const s of scan.items) {
    scannedMap.set(`${s.targetKey}::${assetCompositeKey(s.kind, s.key)}`, s);
  }

  const planItems: SyncPlanItem[] = [];

  for (const target of scan.targets) {
    const candidateKeys = new Set<string>();
    for (const asset of hubAssets) {
      if (targetAcceptsKind(target.format, asset.kind)) {
        candidateKeys.add(assetCompositeKey(asset.kind, asset.key));
      }
    }
    for (const b of scan.baselines) {
      if (b.targetKey === target.targetKey && targetAcceptsKind(target.format, b.kind)) {
        candidateKeys.add(assetCompositeKey(b.kind, b.key));
      }
    }
    for (const s of scan.items) {
      if (
        s.targetKey === target.targetKey &&
        targetAcceptsKind(target.format, s.kind) &&
        s.managed
      ) {
        candidateKeys.add(assetCompositeKey(s.kind, s.key));
      }
    }

    for (const comp of [...candidateKeys].sort()) {
      const colonIdx = comp.indexOf(':');
      const kind = comp.slice(0, colonIdx) as SyncAssetKind;
      const key = comp.slice(colonIdx + 1);
      const mapKey = `${target.targetKey}::${comp}`;

      const H = hubByComp.get(comp);
      const B = baselineMap.get(mapKey);
      const L = scannedMap.get(mapKey);
      const filePath = L?.filePath ?? target.filePath;
      const note = effectiveNote(target);

      const baseFields = {
        id: randomUUID(),
        deviceId,
        targetKey: target.targetKey,
        runtimeIds: [...target.runtimeIds],
        kind,
        key,
        filePath,
        ...(note ? { effectiveFileNote: note } : {}),
      };

      // 1. Local scan error (corrupt file, duplicate markers, symlink escape, etc.)
      if (L?.errorCode) {
        planItems.push({
          ...baseFields,
          action: 'error',
          errorCode: L.errorCode,
          errorMessage: L.errorMessage ?? '本地文件校验失败。',
          ...(B
            ? { baseRevision: B.baseRevision, baseHash: B.baseDeleted ? null : B.baseHash }
            : {}),
          ...(H ? { hubRevision: H.revision, hubHash: H.deleted ? null : H.contentHash } : {}),
        });
        continue;
      }

      // 2. Local overlay disable check — skip without ever treating as delete
      if (disabledSet.has(comp)) {
        planItems.push({
          ...baseFields,
          action: 'skip',
          reason: 'locally_disabled',
          ...(H ? { hubRevision: H.revision, hubHash: H.deleted ? null : H.contentHash } : {}),
        });
        continue;
      }

      // 3. Scope check (OS / deviceTags / runtimeIds)
      if (H && !H.deleted) {
        const scopeCheck = matchAssetScope(H.scope, {
          os: scan.os,
          deviceTags,
          runtimeIds: target.runtimeIds,
        });
        if (!scopeCheck.matched) {
          // Never treat out-of-scope absence as a deletion on Hub!
          if (B && !B.baseDeleted && L?.present && L.managed) {
            if (L.contentHash === B.baseHash) {
              planItems.push({
                ...baseFields,
                action: 'prune_unscoped',
                reason: scopeCheck.reason,
                baseRevision: B.baseRevision,
                hubRevision: H.revision,
                baseHash: B.baseHash,
                localHash: L.contentHash ?? null,
                hubHash: H.contentHash,
              });
            } else {
              // Locally modified while scope changed — preserve as conflict WITHOUT sending out-of-scope Hub payload to this device!
              planItems.push({
                ...baseFields,
                action: 'conflict',
                reason: scopeCheck.reason,
                conflictReason: 'hub_deleted_local_modified',
                baseRevision: B.baseRevision,
                hubRevision: H.revision,
                baseHash: B.baseHash,
                localHash: L.contentHash ?? null,
                hubHash: null,
                ...(L.payload ? { localPayload: L.payload } : {}),
              });
            }
          } else {
            planItems.push({
              ...baseFields,
              action: 'skip',
              reason: scopeCheck.reason,
              hubRevision: H.revision,
              hubHash: H.contentHash,
            });
          }
          continue;
        }
      }

      const localPresent = Boolean(L?.present);
      const localManaged = Boolean(L?.managed);
      const localHash = localPresent ? (L?.contentHash ?? null) : null;
      const hubActive = Boolean(H && !H.deleted);
      const hubHash = hubActive ? H!.contentHash : null;
      const baseHash = B ? (B.baseDeleted ? null : B.baseHash) : null;

      // 4. First-time collision with unmanaged local content — never violently overwrite!
      if (!B && localPresent && !localManaged && hubActive) {
        planItems.push({
          ...baseFields,
          action: 'conflict',
          conflictReason: 'unmanaged_collision',
          reason: '目标位置已存在同名非托管内容，请显式接管或改名，绝不暴力覆盖。',
          hubRevision: H!.revision,
          hubHash,
          localHash,
          payload: H!.payload,
          ...(L?.payload ? { localPayload: L.payload } : {}),
        });
        continue;
      }

      // 5. Never synced before (no baseline B)
      if (!B) {
        if (hubActive && !localPresent) {
          planItems.push({
            ...baseFields,
            action: 'push_to_device',
            hubRevision: H!.revision,
            baseHash: null,
            localHash: null,
            hubHash,
            payload: H!.payload,
          });
        } else if (hubActive && localPresent && localManaged) {
          if (localHash === hubHash) {
            planItems.push({
              ...baseFields,
              action: 'advance_baseline',
              hubRevision: H!.revision,
              baseHash: null,
              localHash,
              hubHash,
            });
          } else {
            planItems.push({
              ...baseFields,
              action: 'conflict',
              conflictReason: 'both_modified',
              hubRevision: H!.revision,
              baseHash: null,
              localHash,
              hubHash,
              payload: H!.payload,
              ...(L?.payload ? { localPayload: L.payload } : {}),
            });
          }
        } else if (!hubActive && localPresent && localManaged && L?.payload) {
          const secrets = scanAssetForSecrets(kind, L.payload);
          if (secrets.length > 0) {
            planItems.push({
              ...baseFields,
              action: 'error',
              errorCode: 'secret_rejected',
              errorMessage: `检测到明文密钥，禁止上传至 Hub（${secrets.map((s) => s.field).join(', ')}）。`,
              localHash,
            });
          } else {
            planItems.push({
              ...baseFields,
              action: 'pull_to_hub',
              ...(H ? { hubRevision: H.revision } : {}),
              baseHash: null,
              localHash,
              hubHash: null,
              localPayload: L.payload,
            });
          }
        }
        continue;
      }

      // 6. Strict 3-way comparison (B, L, H)
      // Protect device files if Hub lost its asset record without an explicit deleted tombstone
      // (e.g. Hub local sync DB wiped/rebuilt while paired device still holds active baseline).
      if (!H && !B.baseDeleted) {
        planItems.push({
          ...baseFields,
          action: 'error',
          errorCode: 'hub_asset_missing',
          errorMessage:
            'Hub 上缺少该资产的历史记录（可能因服务端数据重置导致），已暂停同步以避免误删本机配置；请恢复 Hub 数据或在确认后重新导入。',
          baseRevision: B.baseRevision,
          baseHash,
          localHash,
          hubHash: null,
          ...(L?.payload ? { localPayload: L.payload } : {}),
        });
        continue;
      }

      // 6a. L === H -> already converged; advance baseline only if needed (ZERO disk write!)
      if (localHash === hubHash) {
        const expectedRev = H?.revision ?? B.baseRevision;
        if (B.baseRevision !== expectedRev || baseHash !== hubHash) {
          planItems.push({
            ...baseFields,
            action: 'advance_baseline',
            baseRevision: B.baseRevision,
            hubRevision: expectedRev,
            baseHash,
            localHash,
            hubHash,
          });
        }
        continue;
      }

      // 6b. L === B && H !== B -> Hub changed, Device unchanged -> Push Hub -> Device
      if (localHash === baseHash && hubHash !== baseHash) {
        if (hubHash === null) {
          planItems.push({
            ...baseFields,
            action: 'delete_on_device',
            baseRevision: B.baseRevision,
            hubRevision: H?.revision ?? B.baseRevision,
            baseHash,
            localHash,
            hubHash: null,
          });
        } else {
          planItems.push({
            ...baseFields,
            action: 'push_to_device',
            baseRevision: B.baseRevision,
            hubRevision: H!.revision,
            baseHash,
            localHash,
            hubHash,
            payload: H!.payload,
          });
        }
        continue;
      }

      // 6c. H === B && L !== B -> Device changed, Hub unchanged -> Pull Device -> Hub
      if (hubHash === baseHash && localHash !== baseHash) {
        if (localHash === null) {
          planItems.push({
            ...baseFields,
            action: 'delete_on_hub',
            baseRevision: B.baseRevision,
            hubRevision: H?.revision ?? B.baseRevision,
            baseHash,
            localHash: null,
            hubHash,
          });
        } else if (L?.payload) {
          const secrets = scanAssetForSecrets(kind, L.payload);
          if (secrets.length > 0) {
            planItems.push({
              ...baseFields,
              action: 'error',
              errorCode: 'secret_rejected',
              errorMessage: `检测到明文密钥，禁止上传至 Hub（${secrets.map((s) => s.field).join(', ')}）。`,
              baseRevision: B.baseRevision,
              hubRevision: H?.revision ?? B.baseRevision,
              baseHash,
              localHash,
              hubHash,
            });
          } else {
            planItems.push({
              ...baseFields,
              action: 'pull_to_hub',
              baseRevision: B.baseRevision,
              hubRevision: H?.revision ?? B.baseRevision,
              baseHash,
              localHash,
              hubHash,
              localPayload: L.payload,
            });
          }
        }
        continue;
      }

      // 6d. Both sides diverged (L !== B && H !== B && L !== H) -> Conflict!
      const conflictReason =
        hubHash === null
          ? 'hub_deleted_local_modified'
          : localHash === null
            ? 'local_deleted_hub_modified'
            : 'both_modified';
      planItems.push({
        ...baseFields,
        action: 'conflict',
        conflictReason,
        baseRevision: B.baseRevision,
        hubRevision: H?.revision ?? B.baseRevision,
        baseHash,
        localHash,
        hubHash,
        ...(H && !H.deleted ? { payload: H.payload } : {}),
        ...(L?.payload ? { localPayload: L.payload } : {}),
      });
    }
  }

  return planItems;
}
