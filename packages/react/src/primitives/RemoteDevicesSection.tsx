import { maintenanceLabel } from '@ai-pier/core';
import type { PierDevice, WorkspaceDeviceSummary } from '@ai-pier/sdk';
import {
  formatRelativeTime,
  formatRuntimeLabel,
  platformLabel,
  type PierLocale,
} from './shared.ts';

export interface RemoteDeviceEditState {
  id: string;
  name: string;
}

export interface RemoteDevicesSectionProps {
  devices: PierDevice[];
  inventoryById: Map<string, WorkspaceDeviceSummary>;
  locale: PierLocale;
  allowRename: boolean;
  allowRevoke: boolean;
  renameAvailable: boolean;
  revokeAvailable: boolean;
  renaming: boolean;
  revokingId: string;
  editing: RemoteDeviceEditState | null;
  confirmRevokeId: string;
  onEditingChange: (next: RemoteDeviceEditState | null) => void;
  onConfirmRevokeChange: (deviceId: string) => void;
  onRenameSubmit: () => void;
  onRevoke: (deviceId: string) => void;
  onSelectDevice: (device: PierDevice) => void;
}

export function RemoteDevicesSection({
  devices,
  inventoryById,
  locale,
  allowRename,
  allowRevoke,
  renameAvailable,
  revokeAvailable,
  renaming,
  revokingId,
  editing,
  confirmRevokeId,
  onEditingChange,
  onConfirmRevokeChange,
  onRenameSubmit,
  onRevoke,
  onSelectDevice,
}: RemoteDevicesSectionProps) {
  const isEn = locale === 'en';
  return (
    <div className="pier-section">
      <div className="pier-section-title">
        <span>{isEn ? 'Paired Remote Devices' : '远端配对设备'}</span>
        <small>{devices.length}</small>
      </div>
      {devices.length === 0 ? (
        <div className="pier-empty-box">
          {isEn
            ? 'No remote devices paired yet. Generate a pair code below to connect another machine.'
            : '暂未配对远端设备，可在下方一键生成配对码接入其他机器。'}
        </div>
      ) : (
        <ul className="pier-list" role="list" data-testid="pier-devices-list">
          {devices.map((dev) => {
            const inv = inventoryById.get(dev.id);
            const badge = platformLabel(dev.platform);
            const runtimes = inv?.creationAgents ?? [];
            const isEditing = editing?.id === dev.id;
            const isConfirmingRevoke = confirmRevokeId === dev.id;
            return (
              <li key={dev.id} className="pier-device-card" data-testid="pier-device-item">
                <div className="pier-device-head">
                  {isEditing ? (
                    <form
                      className="pier-inline-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        onRenameSubmit();
                      }}
                    >
                      <input
                        type="text"
                        className="pier-input"
                        aria-label={isEn ? 'Device name' : '设备名称'}
                        value={editing!.name}
                        maxLength={128}
                        disabled={renaming}
                        onChange={(e) => onEditingChange({ id: dev.id, name: e.target.value })}
                      />
                      <button
                        type="submit"
                        className="pier-btn is-primary"
                        disabled={renaming || !editing!.name.trim()}
                      >
                        {isEn ? 'Save' : '保存'}
                      </button>
                      <button
                        type="button"
                        className="pier-btn"
                        disabled={renaming}
                        onClick={() => onEditingChange(null)}
                      >
                        {isEn ? 'Cancel' : '取消'}
                      </button>
                    </form>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="pier-device-name pier-plain-btn"
                        onClick={() => onSelectDevice(dev)}
                      >
                        <span
                          className={`pier-status-dot ${dev.online ? 'is-success' : 'is-muted'}`}
                          aria-hidden="true"
                        />
                        <strong>{dev.name}</strong>
                        {badge && <span className="pier-pill">{badge}</span>}
                        <span className={`pier-tag ${dev.online ? 'is-success' : 'is-muted'}`}>
                          {maintenanceLabel(dev.maintenance, isEn) ||
                            (dev.online ? (isEn ? 'Online' : '在线') : isEn ? 'Offline' : '离线')}
                        </span>
                      </button>
                      <div className="pier-device-actions">
                        {allowRename && renameAvailable && !isConfirmingRevoke && (
                          <button
                            type="button"
                            className="pier-btn is-subtle"
                            onClick={() => onEditingChange({ id: dev.id, name: dev.name })}
                          >
                            {isEn ? 'Rename' : '重命名'}
                          </button>
                        )}
                        {allowRevoke &&
                          revokeAvailable &&
                          (isConfirmingRevoke ? (
                            <>
                              <button
                                type="button"
                                className="pier-btn is-danger"
                                disabled={revokingId === dev.id}
                                data-testid="pier-device-revoke-confirm"
                                onClick={() => onRevoke(dev.id)}
                              >
                                {revokingId === dev.id
                                  ? isEn
                                    ? 'Revoking…'
                                    : '撤销中…'
                                  : isEn
                                    ? 'Confirm revoke'
                                    : '确认撤销'}
                              </button>
                              <button
                                type="button"
                                className="pier-btn"
                                disabled={revokingId === dev.id}
                                onClick={() => onConfirmRevokeChange('')}
                              >
                                {isEn ? 'Cancel' : '取消'}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="pier-btn is-danger-ghost"
                              data-testid="pier-device-revoke"
                              onClick={() => onConfirmRevokeChange(dev.id)}
                            >
                              {isEn ? 'Revoke' : '撤销'}
                            </button>
                          ))}
                      </div>
                    </>
                  )}
                </div>

                <div className="pier-row-meta">
                  {dev.nodeVersion && <span>Node {dev.nodeVersion}</span>}
                  {inv?.sessionCount !== undefined && (
                    <span>
                      {isEn ? `${inv.sessionCount} sessions` : `${inv.sessionCount} 条会话`}
                    </span>
                  )}
                  {dev.lastSeen && (
                    <span>
                      {isEn ? 'Seen ' : '最近在线 '}
                      {formatRelativeTime(dev.lastSeen, locale)}
                    </span>
                  )}
                </div>

                {runtimes.length > 0 && (
                  <div className="pier-runtime-pills">
                    {runtimes.map((agent) => (
                      <span key={agent} className="pier-pill">
                        {formatRuntimeLabel(agent, inv?.creationAgentLabels?.[agent])}
                      </span>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
