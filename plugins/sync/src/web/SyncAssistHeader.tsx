import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import {
  PierAssistBar,
  type PierAssistPreset,
} from '../../../../packages/react/src/primitives/PierAssistBar.tsx';
import type { GitBackupConfig } from '../model.ts';

export interface SyncAssistDeviceMetric {
  id: string;
  online: boolean;
  enabled?: boolean;
}

export interface SyncAssistHeaderProps {
  host: PierWebPluginHost;
  isEn: boolean;
  assetsCount: number;
  devices: readonly SyncAssistDeviceMetric[];
  openConflictsCount: number;
  canManageBackup?: boolean;
  backup: GitBackupConfig | null;
  editorOpen: boolean;
  onToggleEditor(): void;
}

export function SyncAssistHeader({
  host,
  isEn,
  assetsCount,
  devices,
  openConflictsCount,
  canManageBackup,
  backup,
  editorOpen,
  onToggleEditor,
}: SyncAssistHeaderProps) {
  const isAdmin = host.getState?.().principalRole !== 'user';
  const onlineCount = devices.filter((d) => d.online).length;
  const pausedCount = devices.filter((d) => d.enabled === false).length;
  const enabledCount = devices.length - pausedCount;

  const backupText = !canManageBackup
    ? null
    : backup?.enabled
      ? backup.autoBackup
        ? isEn
          ? 'Git auto-backup on'
          : 'Git 自动备份已开启'
        : isEn
          ? 'Git manual backup on'
          : 'Git 备份已开启（手动触发）'
      : isEn
        ? 'Git backup off'
        : 'Git 自动备份未开启';

  const statusSummary = isEn
    ? [
        `${assetsCount} managed ${assetsCount === 1 ? 'asset' : 'assets'}`,
        `${onlineCount}/${devices.length} devices online (${enabledCount} enabled${pausedCount > 0 ? `, ${pausedCount} paused` : ''})`,
        openConflictsCount > 0 ? `${openConflictsCount} open conflicts` : '0 open conflicts',
        ...(backupText ? [backupText] : []),
      ].join(' · ')
    : [
        `已纳管 ${assetsCount} 项资产`,
        `设备 ${onlineCount}/${devices.length} 台在线（${enabledCount} 台启用${pausedCount > 0 ? `，${pausedCount} 台已暂停` : ''}）`,
        openConflictsCount > 0 ? `${openConflictsCount} 项待解决冲突` : '无待解决冲突',
        ...(backupText ? [backupText] : []),
      ].join(' · ');

  const presets: readonly PierAssistPreset[] = [
    {
      id: 'sync-local-to-others',
      label: isEn ? 'Sync this device to others' : '把本机配置同步到其他设备',
      icon: 'sync',
      delivery: 'draft',
      intent: isEn
        ? 'Inspect my local rules, memories, skills, and MCP configs, onboard any missing canonical assets via pier sync asset create (with zero plaintext secrets), generate a dry-run plan with pier sync plan, and help me apply it to other devices after I confirm.'
        : '帮我梳理本机的规则、记忆、技能和 MCP 配置，按需用 pier sync asset create 纳管资产（严禁明文密钥），再运行 pier sync plan 生成同步差异计划，确认后应用到其他设备',
    },
    {
      id: 'check-resolve-conflicts',
      label: isEn ? 'Check & resolve conflicts' : '检查并帮我处理同步冲突',
      icon: 'shield',
      delivery: isAdmin ? 'send-if-ready' : 'draft',
      intent: isEn
        ? 'Check current cross-device sync conflicts, compare Hub vs device versions, and suggest the safest resolution for each conflict.'
        : '帮我检查当前跨设备同步冲突，逐项对比 Hub 版与设备版差异并给出处理建议',
    },
    ...(isAdmin && canManageBackup !== false
      ? [
          {
            id: 'configure-git-backup',
            label: isEn ? 'Set up Git auto-backup' : '配置 Git 自动备份',
            icon: 'compass' as const,
            delivery: 'draft' as const,
            intent: isEn
              ? 'Help me configure private Git one-way auto-backup via pier sync backup-config (confirm remote URL without embedded credentials, branch, and auto-backup after apply).'
              : '帮我通过 pier sync backup-config 配置私有 Git 单向自动备份（先和我确认不含明文凭据的私有仓库地址、分支名和自动备份时机）',
          },
        ]
      : []),
    {
      id: 'inspect-device-sync',
      label: isEn ? 'Inspect device sync status' : '查看各设备同步状态',
      icon: 'check',
      delivery: isAdmin ? 'send-if-ready' : 'draft',
      intent: isEn
        ? 'Run pier sync status to inspect each device’s online state, enabled/paused status, tags, and latest sync result, and flag anything needing attention.'
        : '帮我运行 pier sync status 查看各设备的在线状态、启停配置、标签和最近同步结果，总结是否有需要处理的异常',
    },
  ];

  return (
    <PierAssistBar
      testId="sync-assist-bar"
      capability="sync"
      pluginId="sync"
      targetScope="hub-local"
      skillHint="sync"
      locale={isEn ? 'en' : 'zh'}
      title={
        isEn
          ? 'Manage cross-device sync, conflicts, and Git backup with a new Agent session'
          : '用独立会话让 Agent 帮你同步配置、处理冲突或开启 Git 备份'
      }
      statusSummary={statusSummary}
      presets={presets}
      placeholder={
        isEn
          ? 'e.g. Sync coding-style only to macOS devices'
          : '例：只把 coding-style 规则同步到 Mac 设备'
      }
      submitLabel={isEn ? 'Ask Agent' : '让 Agent 帮我配'}
      inputDelivery={isAdmin ? 'send-if-ready' : 'draft'}
      host={host}
      manualAction={
        <button
          type="button"
          className="pier-assist-manual-btn"
          data-testid="sync-manual-add-btn"
          aria-expanded={editorOpen}
          onClick={onToggleEditor}
        >
          <span>
            {editorOpen
              ? isEn
                ? 'Hide Manual Editor'
                : '收起手动编辑'
              : isEn
                ? 'Manual Add Asset'
                : '手动新增资产'}
          </span>
        </button>
      }
    />
  );
}
