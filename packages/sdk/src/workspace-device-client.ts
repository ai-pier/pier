import type {
  DeviceAutoUpdateApplyResponse,
  DeviceAutoUpdateResponse,
  DeviceEnrollInput,
  DeviceEnrollResult,
  DevicePairCodeResult,
  DevicePairRedeemInput,
  EnableLanExposureInput,
  HubUplinkSummary,
  LanExposureStatus,
  PairHubUplinkInput,
  UpdateHubUplinkInput,
} from '@ai-pier/core';
import { PierTransport } from './transport.ts';
import type {
  DeviceInvitation,
  DeviceRegistration,
  LanCaCertificateDownload,
  PierWorkspace,
  WebSessionSummary,
  WorkspacePermissionDefault,
  WorkspacePermissionDefaultSnapshot,
} from './workspace-types.ts';

/**
 * Device federation, pairing, LAN exposure, Multi-Hub uplinks, and remote auto-update
 * client methods shared by `WorkspaceClient`.
 */
export class WorkspaceDeviceClient extends PierTransport {
  devices(options: { signal?: AbortSignal } = {}) {
    return this.request<PierWorkspace>('/api/devices', options);
  }
  lanExposure(options: { signal?: AbortSignal } = {}) {
    return this.request<LanExposureStatus>('/api/devices/lan-exposure', options);
  }
  enableLanExposure(input: EnableLanExposureInput = {}, options: { signal?: AbortSignal } = {}) {
    return this.request<LanExposureStatus>('/api/devices/lan-exposure', {
      ...options,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(input.host !== undefined && { host: input.host }),
        ...(input.port !== undefined && { port: input.port }),
      }),
    });
  }
  disableLanExposure(options: { signal?: AbortSignal } = {}) {
    return this.request<LanExposureStatus>('/api/devices/lan-exposure', {
      ...options,
      method: 'DELETE',
    });
  }
  createLanCaDownload(options: { signal?: AbortSignal } = {}) {
    return this.request<{
      url: string;
      certUrl?: string;
      cerUrl?: string;
      mobileConfigUrl?: string;
      expiresIn: number;
      fingerprint: string;
    }>('/api/devices/lan-exposure/ca-download', { ...options, method: 'POST' });
  }
  createLanCaBrowserTicket(options: { signal?: AbortSignal } = {}) {
    return this.request<{
      token: string;
      expiresIn: number;
      mobileConfigUrl: string;
      crtUrl: string;
      cerUrl: string;
    }>('/api/devices/lan-exposure/ca-ticket', { ...options, method: 'POST' });
  }
  async downloadLanCaCer(options: { signal?: AbortSignal } = {}) {
    const res = await this.response('/api/devices/lan-exposure/ca.cer', options);
    return res.arrayBuffer();
  }
  async downloadLanCaCertificate(
    options: { signal?: AbortSignal } = {},
  ): Promise<LanCaCertificateDownload> {
    const res = await this.response('/api/devices/lan-exposure/ca.crt', {
      ...options,
      method: 'GET',
      headers: { Accept: 'application/x-x509-ca-cert, application/x-pem-file, text/plain' },
    });
    const pem = await res.text();
    const disposition = res.headers.get('content-disposition') ?? '';
    const filenameMatch = /filename="([^"]+)"/.exec(disposition);
    const filename = filenameMatch?.[1] || 'ai-pier-root-ca.crt';
    const fingerprint = res.headers.get('x-pier-ca-fingerprint') || undefined;
    const expiresAt = res.headers.get('x-pier-ca-expires-at') || undefined;
    return {
      pem,
      filename,
      ...(fingerprint && { fingerprint }),
      ...(expiresAt && { expiresAt }),
    };
  }
  async getWorkspacePermissionDefaultSnapshot(
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspacePermissionDefaultSnapshot> {
    const res = await this.request<{
      defaultDispatchPermissionMode: WorkspacePermissionDefault['defaultDispatchPermissionMode'];
      revision?: number;
    }>('/api/workspace/permission-default', options);
    return {
      defaultDispatchPermissionMode: res.defaultDispatchPermissionMode,
      revision:
        typeof res.revision === 'number' && Number.isSafeInteger(res.revision) && res.revision >= 0
          ? res.revision
          : 0,
    };
  }
  async getWorkspacePermissionDefault(
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspacePermissionDefault> {
    const res = await this.getWorkspacePermissionDefaultSnapshot(options);
    return { defaultDispatchPermissionMode: res.defaultDispatchPermissionMode };
  }
  async setWorkspacePermissionDefaultSnapshot(
    defaultDispatchPermissionMode:
      | WorkspacePermissionDefault['defaultDispatchPermissionMode']
      | 'unset',
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspacePermissionDefaultSnapshot> {
    const res = await this.request<{
      defaultDispatchPermissionMode: WorkspacePermissionDefault['defaultDispatchPermissionMode'];
      revision?: number;
    }>('/api/workspace/permission-default', {
      ...options,
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultDispatchPermissionMode }),
    });
    return {
      defaultDispatchPermissionMode: res.defaultDispatchPermissionMode,
      revision:
        typeof res.revision === 'number' && Number.isSafeInteger(res.revision) && res.revision >= 0
          ? res.revision
          : 0,
    };
  }
  async setWorkspacePermissionDefault(
    defaultDispatchPermissionMode:
      | WorkspacePermissionDefault['defaultDispatchPermissionMode']
      | 'unset',
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspacePermissionDefault> {
    const res = await this.setWorkspacePermissionDefaultSnapshot(
      defaultDispatchPermissionMode,
      options,
    );
    return { defaultDispatchPermissionMode: res.defaultDispatchPermissionMode };
  }
  deviceInvitation(origin: string) {
    return this.request<DeviceInvitation>('/api/devices/invitation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ origin }),
    });
  }
  createDevicePairCode(
    options: { origin?: string; consoleUrl?: string; signal?: AbortSignal } = {},
  ) {
    return this.request<DevicePairCodeResult>('/api/devices/pair-code', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(options.origin ? { origin: options.origin } : {}),
        ...(options.consoleUrl ? { consoleUrl: options.consoleUrl } : {}),
      }),
    });
  }
  joinDevice(invitation: string) {
    return this.registerDevice(invitation);
  }
  /** Register this client's node using a hub invitation. The node owns identity and reconnection. */
  registerDevice(invitation: string, options: { signal?: AbortSignal } = {}) {
    return this.request<DeviceRegistration>('/api/devices/join', {
      ...options,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invitation }),
    });
  }
  /** Pair this client's node using a short one-time pair code from the Hub Web/API. */
  pairDeviceWithCode(input: DevicePairRedeemInput, options: { signal?: AbortSignal } = {}) {
    return this.request<DeviceRegistration>('/api/devices/pair-with-code', {
      ...options,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        origin: input.origin,
        code: input.code,
        ...(input.pin !== undefined && { pin: input.pin }),
        ...(input.name !== undefined && { name: input.name }),
        ...(input.consoleUrl !== undefined && { consoleUrl: input.consoleUrl }),
      }),
    });
  }
  /** Enroll this client's node directly into a managed Hub using a host auth token. */
  enrollDevice(input: DeviceEnrollInput, options: { signal?: AbortSignal } = {}) {
    return this.request<DeviceEnrollResult>('/api/devices/enroll', {
      ...options,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        origin: input.origin,
        authToken: input.authToken,
        ...(input.pin !== undefined && { pin: input.pin }),
        ...(input.name !== undefined && { name: input.name }),
        ...(input.consoleUrl !== undefined && { consoleUrl: input.consoleUrl }),
      }),
    });
  }
  leaveDevice(options: { force?: boolean; signal?: AbortSignal } = {}) {
    return this.request<{ ok: boolean }>('/api/devices/leave', {
      signal: options.signal,
      method: 'POST',
      ...(options.force
        ? {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ force: true }),
          }
        : {}),
    });
  }
  pruneOfflineDevices(maxAgeDays = 7, options: { signal?: AbortSignal } = {}) {
    return this.request<{ removed: string[] }>(
      '/api/devices/offline?maxAgeDays=' + encodeURIComponent(String(maxAgeDays)),
      { signal: options.signal, method: 'DELETE' },
    );
  }
  renameDevice(id: string, name: string) {
    return this.request<{ id: string; name: string }>('/api/devices/' + encodeURIComponent(id), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  }
  revokeDevice(id: string) {
    return this.request<{ ok: true }>('/api/devices/' + encodeURIComponent(id), {
      method: 'DELETE',
    });
  }
  /** List configured outbound Multi-Hub uplinks (admin only; never returns credentials). */
  listUplinks(options: { signal?: AbortSignal } = {}) {
    return this.request<HubUplinkSummary[]>('/api/devices/uplinks', options);
  }
  /** Pair and add (or refresh) an outbound Multi-Hub uplink while preserving the local Hub role. */
  pairUplink(input: PairHubUplinkInput, options: { signal?: AbortSignal } = {}) {
    return this.request<HubUplinkSummary>('/api/devices/uplinks/pair', {
      ...options,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
  /** Update an uplink's enabled state, label, console URL, or access/workspace policy. */
  updateUplink(id: string, input: UpdateHubUplinkInput, options: { signal?: AbortSignal } = {}) {
    return this.request<HubUplinkSummary>('/api/devices/uplinks/' + encodeURIComponent(id), {
      ...options,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
  /** Disconnect and delete an outbound Multi-Hub uplink. */
  deleteUplink(id: string, options: { signal?: AbortSignal } = {}) {
    return this.request<{ ok: true }>('/api/devices/uplinks/' + encodeURIComponent(id), {
      ...options,
      method: 'DELETE',
    });
  }
  deviceAutoUpdateStatus(deviceId: string, options: { signal?: AbortSignal } = {}) {
    return this.request<DeviceAutoUpdateResponse>(
      '/api/devices/' + encodeURIComponent(deviceId) + '/auto-update',
      options,
    );
  }
  checkDeviceAutoUpdate(deviceId: string, options: { signal?: AbortSignal } = {}) {
    return this.request<DeviceAutoUpdateResponse>(
      '/api/devices/' + encodeURIComponent(deviceId) + '/auto-update/check',
      { ...options, method: 'POST' },
    );
  }
  applyDeviceAutoUpdate(deviceId: string, options: { force?: boolean; signal?: AbortSignal } = {}) {
    return this.request<DeviceAutoUpdateApplyResponse>(
      '/api/devices/' + encodeURIComponent(deviceId) + '/auto-update/apply',
      {
        signal: options.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: options.force === true }),
      },
    );
  }
  listWebSessions(options: { signal?: AbortSignal } = {}) {
    return this.request<{ sessions: WebSessionSummary[] }>('/api/access/sessions', options);
  }
  revokeWebSession(sessionId: string, options: { signal?: AbortSignal } = {}) {
    return this.request<{ ok: true; id: string }>(
      '/api/access/sessions/' + encodeURIComponent(sessionId),
      { signal: options.signal, method: 'DELETE' },
    );
  }
}
