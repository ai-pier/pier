import { maintenanceLabel } from '@ai-pier/core';
import type { PierDevice } from '@ai-pier/sdk';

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
  onRequestReconnect(pinOutdated: boolean): void;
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
  const isEditing = editing?.id === d.id;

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
            aria-label="设备名称"
            value={editing.name}
            maxLength={128}
            onChange={(event) => onEditChange(event.target.value)}
            disabled={renamePending}
          />
          <button type="submit" disabled={renamePending || !editing.name.trim()}>
            保存
          </button>
          <button type="button" disabled={renamePending} onClick={onEditCancel}>
            取消
          </button>
        </form>
      </li>
    );
  }

  return (
    <li className="paired-device-row" data-testid={'paired-device-' + d.id}>
      <div className="paired-device-main">
        <span className="paired-device-name">
          {d.name} · {maintenanceLabel(d.maintenance) || (d.online ? '在线' : '离线')}
        </span>
        {d.pinOutdated && (
          <span className="paired-device-badge is-warning" data-testid="device-pin-outdated-badge">
            证书已变更，需原地重配
          </span>
        )}
      </div>
      <div className="paired-device-actions">
        {!d.online && d.pinOutdated && (
          <button
            type="button"
            className="device-reconnect-primary"
            data-testid="device-reconnect-pin-btn"
            disabled={pairCodePending || !canIssuePairing}
            onClick={() => onRequestReconnect(true)}
          >
            生成原地重连命令
          </button>
        )}
        {!d.online && !d.pinOutdated && (
          <button
            type="button"
            data-testid="device-reconnect-btn"
            disabled={pairCodePending || !canIssuePairing}
            onClick={() => onRequestReconnect(false)}
          >
            重连命令
          </button>
        )}
        <button
          type="button"
          disabled={!!editing}
          onClick={() => onEditStart({ id: d.id, name: d.name })}
        >
          重命名
        </button>
        <button type="button" disabled={revokePending} onClick={() => onRevoke(d)}>
          移除
        </button>
      </div>
    </li>
  );
}
