import { maintenanceLabel, type SuggestedOriginSource } from '@ai-pier/core';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PierClient, PierDevice } from '@ai-pier/sdk';
import { problem } from './environment.ts';
import { useConfirm } from './ConfirmDialog.tsx';
import { useLocale } from './i18n.tsx';
import { usePwaInstall, type PwaInstallTarget } from './pwa-install.ts';
import { PairedDeviceRow } from './PairedDeviceRow.tsx';
import { UplinkManagerSection } from './UplinkManagerSection.tsx';
import { WebSessionsSection } from './WebSessionsSection.tsx';

function isLoopbackOrigin(value: string): boolean {
  try {
    const parsed = new URL(value.trim());
    const host = parsed.hostname.toLowerCase().replace(/^\[(.+)\]$/, '$1');
    if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
    const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    return Boolean(match && match.slice(1).every((part) => Number(part) <= 255));
  } catch {
    return false;
  }
}

function suggestedOriginCaption(source: SuggestedOriginSource | undefined): string {
  if (source === 'lan-https') return '已启用局域网 HTTPS 入口（自动附带证书指纹）：';
  if (source === 'tailscale') return '已探测到 Tailscale 私有 HTTPS 入口：';
  return '已识别当前工作区 HTTPS 入口：';
}

async function copyText(value: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* fallback below */
  }
  try {
    const el = document.createElement('textarea');
    el.value = value;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

function nodeConnectionLabel(
  state: 'disconnected' | 'connecting' | 'connected' | 'revoked' | undefined,
  pick: (zh: string, en: string) => string,
): string {
  if (state === 'connected') return pick('已连接', 'Connected');
  if (state === 'connecting') return pick('连接中', 'Connecting');
  if (state === 'revoked') return pick('配对已被中心移除', 'Removed by Hub');
  return pick('未连接', 'Disconnected');
}

interface PairCodeTargetContext {
  deviceId: string;
  deviceName: string;
  pinOutdated: boolean;
  matchedOrigin?: string;
}

export function Devices({
  client,
  close,
  onOpenInstallGuide,
  onLoggedOut,
}: {
  client: PierClient;
  close(): void;
  onOpenInstallGuide(target: PwaInstallTarget): void;
  onLoggedOut?: () => void;
}) {
  const { pick } = useLocale();
  const pwa = usePwaInstall();
  const cache = useQueryClient();
  const confirm = useConfirm();
  const devices = useQuery({
    queryKey: ['devices'],
    queryFn: ({ signal }) => client.devices({ signal }),
    refetchInterval: 5000,
    retry: false,
  });
  const [origin, setOrigin] = useState(location.origin);
  const [originTouched, setOriginTouched] = useState(false);
  const [invitation, setInvitation] = useState('');
  const [copied, setCopied] = useState(false);
  const [copiedPairCmd, setCopiedPairCmd] = useState(false);
  const [pairCodeTarget, setPairCodeTarget] = useState<PairCodeTargetContext | null>(null);
  const [editing, setEditing] = useState<{ id: string; name: string }>();

  const trimmedOrigin = origin.trim();
  const originIsLoopback = Boolean(trimmedOrigin) && isLoopbackOrigin(trimmedOrigin);
  const canIssuePairing = Boolean(trimmedOrigin) && !originIsLoopback;

  const generatedPassword = useMutation({ mutationFn: () => client.generatedAccessPassword() });
  const invite = useMutation({
    mutationFn: () => {
      if (!canIssuePairing) {
        return Promise.reject(new Error('请先开启局域网 HTTPS 入口或填写非回环 HTTPS 地址。'));
      }
      return client.deviceInvitation(trimmedOrigin);
    },
  });
  const pairCode = useMutation({
    mutationFn: (opts?: { origin?: string; target?: PairCodeTargetContext | null }) => {
      const targetOrigin = opts?.origin?.trim() || trimmedOrigin;
      if (!targetOrigin || (!opts?.origin && isLoopbackOrigin(targetOrigin))) {
        return Promise.reject(
          new Error(
            pick(
              '请先开启局域网 HTTPS 入口或填写非回环 HTTPS 地址。',
              'Enable LAN HTTPS or enter a non-loopback HTTPS address first.',
            ),
          ),
        );
      }
      return client.createDevicePairCode({ origin: targetOrigin });
    },
    onSuccess: (_data, vars) => {
      setPairCodeTarget(vars?.target ?? null);
    },
  });
  const enableLan = useMutation({
    mutationFn: () => client.enableLanExposure(),
    onSuccess: (status) => {
      if (status.origin) {
        setOrigin(status.origin);
        setOriginTouched(false);
      }
      void cache.invalidateQueries({ queryKey: ['devices'] });
    },
  });
  const disableLan = useMutation({
    mutationFn: () => client.disableLanExposure(),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: ['devices'] });
    },
  });

  useEffect(() => {
    const suggested = devices.data?.suggestedOrigin;
    if (!suggested || originTouched) return;
    if (!origin.trim() || isLoopbackOrigin(origin)) {
      setOrigin(suggested);
    }
  }, [devices.data?.suggestedOrigin, origin, originTouched]);

  const join = useMutation({
    mutationFn: () => client.joinDevice(invitation.trim()),
    onSuccess: () => {
      setInvitation('');
      void cache.invalidateQueries({ queryKey: ['devices'] });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => client.revokeDevice(id),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: ['devices'] });
      void cache.invalidateQueries({ queryKey: ['pier'] });
    },
  });
  const rename = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) => client.renameDevice(id, name),
    onSuccess: () => {
      setEditing(undefined);
      void cache.invalidateQueries({ queryKey: ['devices'] });
      void cache.invalidateQueries({ queryKey: ['pier'] });
    },
  });
  const leave = useMutation({
    mutationFn: () => client.leaveDevice(),
    onSuccess: () => void cache.invalidateQueries({ queryKey: ['devices'] }),
  });

  const error =
    devices.error ||
    enableLan.error ||
    disableLan.error ||
    invite.error ||
    pairCode.error ||
    join.error ||
    rename.error ||
    revoke.error ||
    leave.error;

  const lanExposure = devices.data?.lanExposure;

  return (
    <div className="new-session-overlay">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="devices-title"
        className="new-session devices-panel"
      >
        <header>
          <h2 id="devices-title">设备与工作区</h2>
          <button type="button" aria-label="关闭" onClick={close}>
            ×
          </button>
        </header>
        {error && (
          <p role="alert" className="problem">
            {problem(error)}
          </p>
        )}
        {devices.data?.maintenance && (
          <p role="status">{maintenanceLabel(devices.data.maintenance)}</p>
        )}
        <section className="device-password">
          <h3>远程访问密码</h3>
          <p>用工作区密码在其他设备登录。</p>
          {!generatedPassword.data && (
            <button
              type="button"
              disabled={generatedPassword.isPending}
              onClick={() => generatedPassword.mutate()}
            >
              查看自动生成的密码
            </button>
          )}
          {generatedPassword.data && (
            <p role="status">
              {generatedPassword.data.password ? (
                <>
                  自动生成的密码：<code>{generatedPassword.data.password}</code>
                </>
              ) : (
                '当前使用自定义密码。'
              )}
            </p>
          )}
          {generatedPassword.error && <p role="alert">{problem(generatedPassword.error)}</p>}
        </section>
        <WebSessionsSection client={client} onLoggedOut={onLoggedOut} />
        {devices.data && (
          <>
            <p>
              本机：<strong>{devices.data.name}</strong> ·{' '}
              {devices.data.role === 'hub' ? '汇总中心' : '采集节点'}
            </p>
            {devices.data.role === 'hub' ? (
              <>
                <p>其他设备连接此中心后，会话会出现在同一个列表。</p>
                <label>
                  其他设备可访问的工作区地址
                  <input
                    aria-label="工作区地址"
                    placeholder="https://192.168.x.x:4477"
                    value={origin}
                    onChange={(e) => {
                      setOriginTouched(true);
                      setOrigin(e.target.value);
                    }}
                  />
                </label>
                {originIsLoopback && (
                  <p
                    role="alert"
                    className="device-origin-warning"
                    data-testid="devices-loopback-warning"
                  >
                    当前地址为本机回环（<code>127.0.0.1</code>
                    ），直接复制到其他电脑无法连接；请开启局域网 HTTPS 入口或填写其他设备可访问的
                    HTTPS 地址。
                  </p>
                )}
                {lanExposure && (
                  <div className="device-lan-bar" data-testid="devices-lan-bar">
                    {lanExposure.active && lanExposure.origin ? (
                      <>
                        <span className="device-lan-meta">
                          局域网 HTTPS 已开启：<code>{lanExposure.origin}</code>
                        </span>
                        <button
                          type="button"
                          className="device-lan-secondary"
                          data-testid="devices-disable-lan-https"
                          disabled={disableLan.isPending}
                          onClick={() => disableLan.mutate()}
                        >
                          {disableLan.isPending ? '关闭中…' : '关闭局域网 HTTPS'}
                        </button>
                        {lanExposure.caAvailable && pwa.status !== 'unavailable' && (
                          <button
                            type="button"
                            className="device-lan-primary"
                            data-testid="devices-open-install-guide"
                            onClick={() => {
                              close();
                              onOpenInstallGuide('phone');
                            }}
                          >
                            {pick('安装到电脑 / 手机', 'Install on computer / phone')}
                          </button>
                        )}
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="device-lan-primary"
                          data-testid="devices-enable-lan-https"
                          disabled={enableLan.isPending}
                          onClick={() => enableLan.mutate()}
                        >
                          {enableLan.isPending
                            ? '正在开启局域网 HTTPS…'
                            : '一键开启局域网 HTTPS 入口'}
                        </button>
                        {lanExposure.detectedLanIp && (
                          <span className="device-lan-meta">
                            探测到局域网 IP：<code>{lanExposure.detectedLanIp}</code>
                          </span>
                        )}
                        {lanExposure.error && (
                          <span className="device-lan-meta" role="alert">
                            {lanExposure.error}
                          </span>
                        )}
                      </>
                    )}
                  </div>
                )}
                {devices.data.suggestedOrigin && (
                  <p className="device-origin-hint" data-testid="devices-suggested-origin">
                    {suggestedOriginCaption(devices.data.suggestedOriginSource)}
                    <code>{devices.data.suggestedOrigin}</code>
                  </p>
                )}
                <div className="device-invite-actions">
                  <button
                    type="button"
                    disabled={invite.isPending || !canIssuePairing}
                    onClick={() => {
                      if (!canIssuePairing) return;
                      setCopied(false);
                      invite.mutate();
                    }}
                  >
                    生成设备配对链接
                  </button>
                  <button
                    type="button"
                    disabled={pairCode.isPending || !canIssuePairing}
                    onClick={() => {
                      if (!canIssuePairing) return;
                      setCopiedPairCmd(false);
                      pairCode.mutate({ target: null });
                    }}
                  >
                    生成命令行一键接入码
                  </button>
                </div>
                {pairCode.data && (
                  <div className="device-invitation" data-testid="devices-pair-command-box">
                    {pairCodeTarget && (
                      <p
                        className="device-pin-reconnect-hint"
                        role="status"
                        data-testid="devices-pin-reconnect-hint"
                      >
                        <strong data-testid="devices-pair-target-device">
                          {pick(
                            `目标设备：${pairCodeTarget.deviceName}`,
                            `Target device: ${pairCodeTarget.deviceName}`,
                          )}
                        </strong>
                        {' · '}
                        {pairCodeTarget.matchedOrigin
                          ? pick(
                              `已按原接入入口（${pairCodeTarget.matchedOrigin}）生成命令；作为普通采集节点执行即可原地刷新配对并保留会话。若原为本地 Hub 上行模式（Uplink），请附加 --keep-local-hub。`,
                              `Generated for its verified entry (${pairCodeTarget.matchedOrigin}); run on a regular collector node to refresh pairing in place and keep sessions. For Multi-Hub Uplink mode, append --keep-local-hub.`,
                            )
                          : pick(
                              '未记录历史接入入口，请先确认上方工作区地址与原连接方式一致；若原为本地 Hub 上行模式（Uplink），请附加 --keep-local-hub。',
                              'No recorded entry origin for this device. Confirm the workspace address above matches its original link; for Multi-Hub Uplink mode, append --keep-local-hub.',
                            )}
                      </p>
                    )}
                    <label>
                      命令行一键接入（10 分钟内有效，适合无浏览器开发机）
                      <textarea
                        aria-label="命令行一键接入命令"
                        value={pairCode.data.command ?? pairCode.data.code}
                        readOnly
                        rows={2}
                      />
                    </label>
                    <div className="device-pair-copy-row">
                      <button
                        type="button"
                        data-testid="devices-copy-pair-cmd"
                        onClick={() =>
                          void copyText(pairCode.data!.command ?? pairCode.data!.code).then(
                            (ok) => {
                              if (ok) setCopiedPairCmd(true);
                            },
                          )
                        }
                      >
                        {copiedPairCmd ? '已复制' : '复制命令'}
                      </button>
                      {pairCode.data.pin && (
                        <span className="device-pair-pin-meta">
                          已自动附带证书指纹校验（<code>--pin</code>）
                        </span>
                      )}
                    </div>
                  </div>
                )}
                {invite.data && (
                  <div className="device-invitation">
                    <label>
                      配对链接（10 分钟内有效）
                      <textarea
                        aria-label="设备配对链接"
                        value={invite.data.link}
                        readOnly
                        rows={3}
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() =>
                        void copyText(invite.data!.link).then((ok) => {
                          if (ok) setCopied(true);
                        })
                      }
                    >
                      {copied ? '已复制' : '复制链接'}
                    </button>
                  </div>
                )}
                <h3>已连接的设备</h3>
                {devices.data.devices.length ? (
                  <ul>
                    {devices.data.devices.map((d) => (
                      <PairedDeviceRow
                        key={d.id}
                        device={d}
                        editing={editing}
                        renamePending={rename.isPending}
                        revokePending={revoke.isPending}
                        canIssuePairing={canIssuePairing}
                        pairCodePending={pairCode.isPending}
                        onEditStart={(target) => setEditing(target)}
                        onEditChange={(name) => setEditing({ id: d.id, name })}
                        onEditSubmit={() => {
                          if (editing) rename.mutate(editing);
                        }}
                        onEditCancel={() => {
                          rename.reset();
                          setEditing(undefined);
                        }}
                        onRequestReconnect={(targetDevice: PierDevice) => {
                          const matchedOrigin = targetDevice.lastVerifiedOrigin;
                          if (!matchedOrigin && !canIssuePairing) return;
                          setCopiedPairCmd(false);
                          pairCode.mutate({
                            ...(matchedOrigin && { origin: matchedOrigin }),
                            target: {
                              deviceId: targetDevice.id,
                              deviceName: targetDevice.name,
                              pinOutdated: Boolean(targetDevice.pinOutdated),
                              ...(matchedOrigin && { matchedOrigin }),
                            },
                          });
                        }}
                        onRevoke={async (target) => {
                          const accepted = await confirm({
                            title: `移除设备「${target.name}」？`,
                            description:
                              '移除后该设备将断开与当前工作区的配对连接，需要重新配对才能恢复同步。',
                            confirmLabel: '确认移除',
                            cancelLabel: '取消',
                            tone: 'danger',
                            testId: 'device-revoke-confirm-dialog',
                          });
                          if (accepted) revoke.mutate(target.id);
                        }}
                      />
                    ))}
                  </ul>
                ) : (
                  <p>还没有其他设备。</p>
                )}
              </>
            ) : (
              <div>
                <p data-testid="node-hub-connection-status">
                  {pick('已加入工作区：', 'Joined workspace: ')}
                  {devices.data.hub?.origin} ·{' '}
                  {nodeConnectionLabel(devices.data.hub?.connection, pick)}
                </p>
                {devices.data.hub?.lastError && (
                  <div
                    role="alert"
                    className="device-node-error"
                    data-testid="node-connection-error"
                  >
                    <strong>{devices.data.hub.lastError.message}</strong>
                    {devices.data.hub.lastError.hint && (
                      <p className="device-node-error-hint">{devices.data.hub.lastError.hint}</p>
                    )}
                  </div>
                )}
                {devices.data.hub?.connection === 'revoked' && (
                  <button type="button" disabled={leave.isPending} onClick={() => leave.mutate()}>
                    解除本机配对
                  </button>
                )}
              </div>
            )}
            {devices.data.role === 'hub' && devices.data.devices.length === 0 && (
              <div className="device-join">
                <h3>加入已有工作区</h3>
                <p>如果这台设备要作为采集节点，在另一台设备生成配对链接并粘贴到这里。</p>
                <label>
                  配对链接
                  <textarea
                    aria-label="输入设备配对链接"
                    value={invitation}
                    onChange={(e) => setInvitation(e.target.value)}
                    rows={3}
                  />
                </label>
                <button
                  type="button"
                  disabled={!invitation.trim() || join.isPending}
                  onClick={() => join.mutate()}
                >
                  加入工作区
                </button>
              </div>
            )}
            {devices.data.uplinks !== undefined && (
              <UplinkManagerSection client={client} uplinks={devices.data.uplinks} />
            )}
            {join.isSuccess && <p role="status">已加入工作区，正在连接。</p>}
          </>
        )}
      </section>
    </div>
  );
}
