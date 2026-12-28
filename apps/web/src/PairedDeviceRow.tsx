import { maintenanceLabel } from '@ai-pier/core';
import type { PierDevice } from '@ai-pier/sdk';
import { useLocale } from './i18n.tsx';

export interface PairedDeviceRowProps {
  device: PierDevice;
  editing?: { id: string; name: string };
  renamePending: boolean;
  revokePending: boolean;
  canIssuePairing: boolean;
  pairCodePending: boolean;
  onEditStart(device: { id: string; name: string }): void;
  onEditChange(name: string): void;
  onEditSubmit(): void;
  onEditCancel(): void;
  onRevoke(device: PierDevice): void;
  onRequestReconnect(device: PierDevice): void;
}

export function PairedDeviceRow({
  device: d,
  editing,
  renamePending,
  revokePending,
  canIssuePairing,
  pairCodePending,
  onEditStart,
  onEditChange,
  onEditSubmit,
  onEditCancel,
  onRevoke,
  onRequestReconnect,
}: PairedDeviceRowProps) {
  const { pick } = useLocale();
  const isEditing = editing?.id === d.id;
  const canReconnect = Boolean(d.lastVerifiedOrigin) || canIssuePairing;

  if (isEditing && editing) {
    return (
      <li>
        <form
          className="device-rename"
          onSubmit={(event) => {
            event.preventDefault();
            if (editing.name.trim() && !renamePending) onEditSubmit();
          }}
        >
          <input
            aria-label={pick('设备名称', 'Device name')}
            value={editing.name}
            maxLength={128}
            onChange={(event) => onEditChange(event.target.value)}
            disabled={renamePending}
          />
          <button type="submit" disabled={renamePending || !editing.name.trim()}>
            {pick('保存', 'Save')}
          </button>
          <button type="button" disabled={renamePending} onClick={onEditCancel}>
            {pick('取消', 'Cancel')}
          </button>
        </form>
      </li>
    );
  }

  return (
    <li className="paired-device-row" data-testid={'paired-device-' + d.id}>
      <div className="paired-device-main">
        <span className="paired-device-name">
          {d.name} ·{' '}
          {maintenanceLabel(d.maintenance) ||
            (d.online ? pick('在线', 'Online') : pick('离线', 'Offline'))}
        </span>
        {d.pinOutdated && (
          <span className="paired-device-badge is-warning" data-testid="device-pin-outdated-badge">
            {pick('证书已变更，需原地重配', 'Certificate changed, re-pair in place')}
          </span>
        )}
      </div>
      <div className="paired-device-actions">
        {!d.online && d.pinOutdated && (
          <button
            type="button"
            className="device-reconnect-primary"
            data-testid="device-reconnect-pin-btn"
            disabled={pairCodePending || !canReconnect}
            onClick={() => onRequestReconnect(d)}
          >
            {pick('生成原地重连命令', 'Generate reconnect command')}
          </button>
        )}
        {!d.online && !d.pinOutdated && (
          <button
            type="button"
            data-testid="device-reconnect-btn"
            disabled={pairCodePending || !canReconnect}
            onClick={() => onRequestReconnect(d)}
          >
            {pick('重连命令', 'Reconnect command')}
          </button>
        )}
        <button
          type="button"
          disabled={!!editing}
          onClick={() => onEditStart({ id: d.id, name: d.name })}
        >
          {pick('重命名', 'Rename')}
        </button>
        <button type="button" disabled={revokePending} onClick={() => onRevoke(d)}>
          {pick('移除', 'Remove')}
        </button>
      </div>
    </li>
  );
}
