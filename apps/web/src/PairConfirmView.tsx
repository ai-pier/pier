import type { UplinkAccessLevel } from '@ai-pier/core';
import { PierSelect } from '@ai-pier/react';
import type { PierClient } from '@ai-pier/sdk';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { BrandMark } from './AgentLogo.tsx';
import { Icon } from './Icon.tsx';
import { problem } from './environment.ts';
import type { ThemeMode } from './orchestration.ts';
import type { ParsedPairConfirmRequest } from './pair-url.ts';
import { UPLINK_ACCESS_OPTIONS } from './UplinkAddForm.tsx';

export interface PairConfirmViewProps {
  api: PierClient;
  request: ParsedPairConfirmRequest;
  theme: ThemeMode;
  onToggleTheme(): void;
  onDone(): void;
}

function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function PairConfirmView({
  api,
  request,
  theme,
  onToggleTheme,
  onDone,
}: PairConfirmViewProps) {
  const [keepLocalHub, setKeepLocalHub] = useState(request.keepLocalHub);
  const [access, setAccess] = useState<UplinkAccessLevel>(request.access);
  const [allowedText, setAllowedText] = useState(request.allowedWorkspaces.join('\n'));
  const [excludedText, setExcludedText] = useState(request.excludedWorkspaces.join('\n'));
  const [allowAutoUpdate, setAllowAutoUpdate] = useState(request.allowAutoUpdate);
  const [allowPlugins, setAllowPlugins] = useState(request.allowPlugins);
  const [showWorkspaceFilters, setShowWorkspaceFilters] = useState(
    request.allowedWorkspaces.length > 0 || request.excludedWorkspaces.length > 0,
  );

  const hasCredential = Boolean(request.invitation || request.code || request.token);
  const canSubmit =
    !request.originError &&
    hasCredential &&
    (Boolean(request.invitation) || Boolean(request.origin));

  const submitMutation = useMutation({
    mutationFn: async () => {
      if (keepLocalHub) {
        const allowedWorkspaces = splitLines(allowedText);
        const excludedWorkspaces = splitLines(excludedText);
        return api.pairUplink({
          ...(request.origin && { origin: request.origin }),
          ...(request.code && { code: request.code }),
          ...(request.token && { token: request.token }),
          ...(request.invitation && { invitation: request.invitation }),
          ...(request.pin && { pin: request.pin }),
          ...(request.name && { name: request.name }),
          ...(request.consoleUrl && { consoleUrl: request.consoleUrl }),
          policy: {
            access,
            ...(allowedWorkspaces.length > 0 && { allowedWorkspaces }),
            ...(excludedWorkspaces.length > 0 && { excludedWorkspaces }),
            ...(request.allowedSessionIds.length > 0 && {
              allowedSessionIds: request.allowedSessionIds,
            }),
            ...(request.disallowedTools.length > 0 && {
              disallowedTools: request.disallowedTools,
            }),
            allowAutoUpdate: access === 'coordinator_inbox' ? false : allowAutoUpdate,
            allowPlugins: access === 'coordinator_inbox' ? false : allowPlugins,
          },
        });
      }
      if (request.invitation) {
        return api.registerDevice(request.invitation);
      }
      if (request.code && request.origin) {
        return api.pairDeviceWithCode({
          origin: request.origin,
          code: request.code,
          ...(request.pin && { pin: request.pin }),
          ...(request.name && { name: request.name }),
          ...(request.consoleUrl && { consoleUrl: request.consoleUrl }),
        });
      }
      if (request.token && request.origin) {
        return api.enrollDevice({
          origin: request.origin,
          authToken: request.token,
          ...(request.pin && { pin: request.pin }),
          ...(request.name && { name: request.name }),
          ...(request.consoleUrl && { consoleUrl: request.consoleUrl }),
        });
      }
      throw new Error('缺少有效的配对凭证或目标地址。');
    },
  });

  const handleReturn = () => {
    if (!request.returnUrl) return;
    window.location.assign(request.returnUrl);
  };

  return (
    <div className="pair-confirm-shell" data-testid="pair-confirm-view">
      <main className="pair-confirm-card" aria-labelledby="pair-confirm-heading">
        <header className="node-card-header">
          <div className="node-brand">
            <BrandMark size={30} />
            <div className="node-brand-meta">
              <div className="node-brand-row">
                <strong lang="en">AI Pier</strong>
                <span className="node-role-pill">安全配对确认</span>
              </div>
              <small>需由本人显式确认后才会建立连接</small>
            </div>
          </div>
          <button
            type="button"
            className="icon-button pair-theme-btn"
            data-testid="pair-theme-toggle"
            aria-label={theme === 'dark' ? '切换为浅色外观' : '切换为深色外观'}
            onClick={onToggleTheme}
          >
            <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
          </button>
        </header>

        <h1 id="pair-confirm-heading" className="node-title">
          {submitMutation.isSuccess ? '连接配置已完成' : '确认向目标中心添加上报'}
        </h1>

        {request.originError && (
          <p role="alert" className="problem" data-testid="pair-origin-error">
            {request.originError}
          </p>
        )}

        {request.rejectedReturnUrl && (
          <p role="alert" className="problem" data-testid="pair-unsafe-return-warning">
            来源页回跳地址协议不安全，已被自动拦截，不会执行跳转。
          </p>
        )}

        {!hasCredential && !request.originError && (
          <p role="alert" className="problem" data-testid="pair-missing-credential">
            未在链接片段中检测到有效配对凭证，请从目标中心重新发起配对。
          </p>
        )}

        <dl className="node-meta-list">
          <div className="node-meta-row">
            <dt>目标中心</dt>
            <dd>
              <code className="node-origin-code" data-testid="pair-target-origin">
                {request.origin || (request.invitation ? 'pier://pair 链接' : '—')}
              </code>
            </dd>
          </div>
          {request.name && (
            <div className="node-meta-row">
              <dt>通道名称</dt>
              <dd>{request.name}</dd>
            </div>
          )}
          {request.consoleUrl && (
            <div className="node-meta-row">
              <dt>控制台地址</dt>
              <dd>
                <code className="node-origin-code">{request.consoleUrl}</code>
              </dd>
            </div>
          )}
          <div className="node-meta-row">
            <dt>认证方式</dt>
            <dd>
              {request.invitation
                ? '一次性配对链接'
                : request.code
                  ? '一次性配对码'
                  : request.token
                    ? '入网授权令牌'
                    : '未提供'}
            </dd>
          </div>
        </dl>

        {submitMutation.isSuccess ? (
          <div className="pair-success-box" data-testid="pair-confirm-success" role="status">
            <p>
              {keepLocalHub
                ? '已保留本地个人 Hub，并成功添加上行上报通道，守护进程正在自动建立连接。'
                : '本机已作为采集节点加入目标工作区。'}
            </p>
            <div className="pair-actions">
              {request.returnUrl && (
                <button
                  type="button"
                  className="btn btn-primary pair-action-btn"
                  data-testid="pair-return-btn"
                  onClick={handleReturn}
                >
                  返回来源页 ↗
                </button>
              )}
              <button
                type="button"
                className="btn pair-action-btn"
                data-testid="pair-go-workspace-btn"
                onClick={onDone}
              >
                进入本机工作台
              </button>
            </div>
          </div>
        ) : (
          <form
            className="pair-confirm-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (canSubmit && !submitMutation.isPending) submitMutation.mutate();
            }}
          >
            <label className="pair-mode-check">
              <input
                type="checkbox"
                data-testid="pair-keep-local-hub-checkbox"
                checked={keepLocalHub}
                onChange={(e) => setKeepLocalHub(e.target.checked)}
              />
              <span>
                <strong>保留本地个人 Hub · 添加为上行上报</strong>
                <small>不降级本机角色，继续保留本地 Web 工作台、插件与个人已配对设备。</small>
              </span>
            </label>

            {keepLocalHub && (
              <>
                <label className="uplink-field">
                  <span>通道权限限制</span>
                  <PierSelect
                    ariaLabel="通道权限限制"
                    title="选择通道权限限制"
                    testId="pair-access-select"
                    locale="zh"
                    theme={theme}
                    value={access}
                    disabled={submitMutation.isPending}
                    options={UPLINK_ACCESS_OPTIONS}
                    onChange={(next) => setAccess(next as UplinkAccessLevel)}
                  />
                </label>

                <button
                  type="button"
                  className="uplink-toggle-advanced"
                  onClick={() => setShowWorkspaceFilters((prev) => !prev)}
                >
                  {showWorkspaceFilters ? '收起目录与能力开关 ▲' : '配置工作区过滤与能力开关 ▼'}
                </button>

                {showWorkspaceFilters && (
                  <div className="uplink-advanced-grid">
                    <label className="uplink-field">
                      <span>仅允许上报的目录白名单（每行一个绝对路径）</span>
                      <textarea
                        rows={2}
                        value={allowedText}
                        onChange={(e) => setAllowedText(e.target.value)}
                      />
                    </label>
                    <label className="uplink-field">
                      <span>禁止上报的排除目录（每行一个绝对路径）</span>
                      <textarea
                        rows={2}
                        value={excludedText}
                        onChange={(e) => setExcludedText(e.target.value)}
                      />
                    </label>
                    <label className="uplink-checkbox">
                      <input
                        type="checkbox"
                        checked={allowAutoUpdate}
                        onChange={(e) => setAllowAutoUpdate(e.target.checked)}
                      />
                      <span>允许该中心远程触发自动更新</span>
                    </label>
                    <label className="uplink-checkbox">
                      <input
                        type="checkbox"
                        checked={allowPlugins}
                        onChange={(e) => setAllowPlugins(e.target.checked)}
                      />
                      <span>允许该中心远程调用本机插件</span>
                    </label>
                  </div>
                )}
              </>
            )}

            {submitMutation.error && (
              <p role="alert" className="problem" data-testid="pair-submit-error">
                {problem(submitMutation.error)}
              </p>
            )}

            <div className="pair-actions">
              <button
                type="submit"
                className="btn btn-primary pair-action-btn"
                data-testid="pair-confirm-submit-btn"
                disabled={!canSubmit || submitMutation.isPending}
              >
                {submitMutation.isPending
                  ? '正在建立连接…'
                  : keepLocalHub
                    ? '确认添加上报'
                    : '确认加入为采集节点'}
              </button>
              <button
                type="button"
                className="btn pair-action-btn"
                data-testid="pair-cancel-btn"
                disabled={submitMutation.isPending}
                onClick={onDone}
              >
                取消
              </button>
            </div>
          </form>
        )}
      </main>
    </div>
  );
}
