import { maintenanceLabel } from '@ai-pier/core';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PierClient } from '@ai-pier/sdk';
import { problem } from './environment.ts';
import { useConfirm } from './ConfirmDialog.tsx';

function isLoopbackOrigin(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

export function Devices({ client, close }: { client: PierClient; close(): void }) {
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
  const generatedPassword = useMutation({ mutationFn: () => client.generatedAccessPassword() });
  const invite = useMutation({ mutationFn: () => client.deviceInvitation(origin) });
  const pairCode = useMutation({
    mutationFn: () => client.createDevicePairCode({ origin: origin.trim() || undefined }),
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
    invite.error ||
    pairCode.error ||
    join.error ||
    rename.error ||
    revoke.error ||
    leave.error;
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
                    value={origin}
                    onChange={(e) => {
                      setOriginTouched(true);
                      setOrigin(e.target.value);
                    }}
                  />
                </label>
                {devices.data.suggestedOrigin && (
                  <p className="muted">
                    已探测到本机 Tailscale 私有 HTTPS 入口：
                    <code>{devices.data.suggestedOrigin}</code>
                  </p>
                )}
                <div className="device-invite-actions">
                  <button
                    type="button"
                    disabled={invite.isPending}
                    onClick={() => {
                      setCopied(false);
                      invite.mutate();
                    }}
                  >
                    生成设备配对链接
                  </button>
                  <button
                    type="button"
                    disabled={pairCode.isPending}
                    onClick={() => {
                      setCopiedPairCmd(false);
                      pairCode.mutate();
                    }}
                  >
                    生成命令行一键接入码
                  </button>
                </div>
                {pairCode.data && (
                  <div className="device-invitation">
                    <label>
                      命令行一键接入（10 分钟内有效，适合无浏览器开发机）
                      <textarea
                        aria-label="命令行一键接入命令"
                        value={pairCode.data.command ?? pairCode.data.code}
                        readOnly
                        rows={2}
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() =>
                        void navigator.clipboard
                          .writeText(pairCode.data!.command ?? pairCode.data!.code)
                          .then(() => setCopiedPairCmd(true))
                      }
                    >
                      {copiedPairCmd ? '已复制' : '复制命令'}
                    </button>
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
                        void navigator.clipboard
                          .writeText(invite.data!.link)
                          .then(() => setCopied(true))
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
            {join.isSuccess && <p role="status">已加入工作区，正在连接。</p>}
          </>
        )}
      </section>
    </div>
  );
}
