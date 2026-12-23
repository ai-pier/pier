import { maintenanceLabel, type SuggestedOriginSource } from '@ai-pier/core';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { QRCodeSVG } from 'qrcode.react';
import { useLocale } from './i18n.tsx';
import type { PierClient } from '@ai-pier/sdk';
import { problem } from './environment.ts';
import { useConfirm } from './ConfirmDialog.tsx';
import { LanCaTrustGuide } from './LanCaTrustGuide.tsx';
import { usePwaInstall } from './pwa-install.ts';
import { UplinkManagerSection } from './UplinkManagerSection.tsx';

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

function MobileCaDownload({ client, subject }: { client: PierClient; subject?: string }) {
  const { locale, pick } = useLocale();
  const { data, error, isPending, mutate, reset } = useMutation({
    mutationFn: () => client.createLanCaDownload(),
    gcTime: 0,
    retry: false,
  });
  useEffect(() => {
    if (!data) return;
    const timer = window.setTimeout(reset, data.expiresIn * 1000);
    return () => window.clearTimeout(timer);
  }, [data, reset]);

  return (
    <>
      <button
        type="button"
        className="lan-ca-secondary-btn"
        data-testid="create-lan-ca-qr"
        disabled={isPending}
        onClick={() => mutate()}
      >
        {isPending
          ? pick('正在生成…', 'Generating…')
          : data
            ? pick('重新生成二维码', 'New QR code')
            : pick('手机扫码下载根证书', 'Download CA on phone')}
      </button>
      {error && (
        <p role="alert" className="lan-ca-feedback is-err">
          {problem(error, locale)}
        </p>
      )}
      {data && (
        <div className="lan-ca-qr" data-testid="lan-ca-qr">
          <QRCodeSVG
            value={data.url}
            size={184}
            marginSize={4}
            level="M"
            title={pick('手机扫码下载根证书', 'Scan to download the Root CA')}
          />
          <div className="lan-ca-meta">
            <strong>
              {pick(
                `同一局域网扫码，${data.expiresIn} 秒内限下载一次`,
                `Scan on this LAN for one download within ${data.expiresIn} seconds`,
              )}
            </strong>
            <span>
              {pick(
                '通过临时 HTTP 地址下载。安装前请逐位核对完整证书指纹。无法核对或指纹不同，请勿安装，改用可信方式传送电脑下载的文件。',
                'This temporary link uses HTTP. Verify the full certificate fingerprint before installation. If it differs or you cannot check it, transfer the file from this computer through a trusted channel instead.',
              )}
            </span>
            {subject && <code>{subject}</code>}
            <span>{pick('证书指纹 SHA-256', 'Certificate SHA-256')}</span>
            <code className="lan-ca-qr-fingerprint">{data.fingerprint}</code>
            <span>
              {pick(
                'Android 在系统设置中安装 CA 证书后彻底退出并重开浏览器。iOS 用 Safari 下载并安装描述文件，再到「关于本机 → 证书信任设置」启用完全信任。',
                'On Android, install the CA in Settings and fully restart the browser. On iOS, download in Safari, install the profile, then enable full trust in About → Certificate Trust Settings.',
              )}
            </span>
            <details>
              <summary>{pick('查看临时下载地址', 'Show temporary URL')}</summary>
              <code>{data.url}</code>
            </details>
          </div>
        </div>
      )}
    </>
  );
}

export function Devices({ client, close }: { client: PierClient; close(): void }) {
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
    mutationFn: () => {
      if (!canIssuePairing) {
        return Promise.reject(new Error('请先开启局域网 HTTPS 入口或填写非回环 HTTPS 地址。'));
      }
      return client.createDevicePairCode({ origin: trimmedOrigin });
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
                        {lanExposure.caDownloadAvailable && (
                          <MobileCaDownload
                            key={lanExposure.origin + lanExposure.caFingerprint}
                            client={client}
                            subject={lanExposure.caSubject}
                          />
                        )}
                        {lanExposure.caAvailable && (
                          <LanCaTrustGuide
                            client={client}
                            lanExposure={lanExposure}
                            defaultPlatform={pwa.clientPlatform}
                            defaultExpanded={false}
                            mode="devices"
                          />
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
                      pairCode.mutate();
                    }}
                  >
                    生成命令行一键接入码
                  </button>
                </div>
                {pairCode.data && (
                  <div className="device-invitation" data-testid="devices-pair-command-box">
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
                      <li key={d.id}>
                        {editing?.id === d.id ? (
                          <form
                            className="device-rename"
                            onSubmit={(event) => {
                              event.preventDefault();
                              if (editing.name.trim() && !rename.isPending) rename.mutate(editing);
                            }}
                          >
                            <input
                              aria-label="设备名称"
                              value={editing.name}
                              maxLength={128}
                              onChange={(event) =>
                                setEditing({ id: d.id, name: event.target.value })
                              }
                              disabled={rename.isPending}
                            />
                            <button
                              type="submit"
                              disabled={rename.isPending || !editing.name.trim()}
                            >
                              保存
                            </button>
                            <button
                              type="button"
                              disabled={rename.isPending}
                              onClick={() => {
                                rename.reset();
                                setEditing(undefined);
                              }}
                            >
                              取消
                            </button>
                          </form>
                        ) : (
                          <>
                            <span className="paired-device-name">
                              {d.name} ·{' '}
                              {maintenanceLabel(d.maintenance) || (d.online ? '在线' : '离线')}
                            </span>
                            <button
                              type="button"
                              disabled={!!editing}
                              onClick={() => setEditing({ id: d.id, name: d.name })}
                            >
                              重命名
                            </button>
                            <button
                              type="button"
                              disabled={revoke.isPending}
                              onClick={async () => {
                                const accepted = await confirm({
                                  title: `移除设备「${d.name}」？`,
                                  description:
                                    '移除后该设备将断开与当前工作区的配对连接，需要重新配对才能恢复同步。',
                                  confirmLabel: '确认移除',
                                  cancelLabel: '取消',
                                  tone: 'danger',
                                  testId: 'device-revoke-confirm-dialog',
                                });
                                if (accepted) revoke.mutate(d.id);
                              }}
                            >
                              移除
                            </button>
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>还没有其他设备。</p>
                )}
              </>
            ) : (
              <div>
                <p>
                  已加入工作区：{devices.data.hub?.origin} ·{' '}
                  {devices.data.hub?.connection === 'connected'
                    ? '已连接'
                    : devices.data.hub?.connection === 'revoked'
                      ? '配对已被中心移除'
                      : '连接中'}
                </p>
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
