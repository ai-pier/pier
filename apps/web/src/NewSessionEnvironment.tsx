import { useId } from 'react';
import type { Agent } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { DirectoryPicker, type RecentDirectory } from './DirectoryPicker.tsx';
import { formatCompactCwd } from './home-env-format.ts';
import type { UiLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import { PluginSlot } from './plugin-host.ts';
import { SelectMenu, type SelectMenuOption } from './SelectMenu.tsx';
import { useNewSessionEnvironment } from './useNewSessionEnvironment.ts';

export interface NewSessionEnvironmentProps {
  client: PierClient;
  isEn: boolean;
  locale: UiLocale;
  busy: boolean;
  seedNonce?: number;
  deviceId: string;
  remote?: { id: string; name: string };
  remoteDevices: ReadonlyArray<{ id: string; name: string }>;
  remoteAgents?: readonly string[];
  cwd: string;
  boundCwd?: string;
  recentDirs: readonly RecentDirectory[];
  agent: Agent;
  supportsPierMcp?: boolean;
  pierMcp: boolean;
  text: string;
  photosCount: number;
  pluginData: Record<string, unknown>;
  standalone?: boolean;
  onClearStandalone?(): void;
  onChangeCwd(nextCwd: string): void;
  onChangeDevice(nextId: string): void;
  onToggleMcp(): void;
  enableMcp(): void;
  disableMcp(): void;
  setPluginData(id: string, value: unknown): void;
}

export function NewSessionEnvironment({
  client,
  isEn,
  locale,
  busy,
  seedNonce,
  deviceId,
  remote,
  remoteDevices,
  remoteAgents,
  cwd,
  boundCwd,
  recentDirs,
  agent,
  supportsPierMcp,
  pierMcp,
  text,
  photosCount,
  pluginData,
  standalone,
  onClearStandalone,
  onChangeCwd,
  onChangeDevice,
  onToggleMcp,
  enableMcp,
  disableMcp,
  setPluginData,
}: NewSessionEnvironmentProps) {
  const panelId = useId();
  const {
    open,
    mobile,
    close,
    toggle,
    contextSummary,
    contextSlotRef,
    setSummaryRef,
    setFloatingRef,
    floatingStyles,
    getFloatingProps,
  } = useNewSessionEnvironment({ pluginData, isEn, seedNonce });

  const hasDeviceSelector = remoteDevices.length > 0 || Boolean(deviceId);
  const showMcpRow = !deviceId && Boolean(supportsPierMcp);
  const compactCwd = formatCompactCwd(cwd);
  const compactBoundCwd = boundCwd ? formatCompactCwd(boundCwd) : '';
  const deviceLabel = !deviceId
    ? isEn
      ? 'Local'
      : '本机'
    : (remote?.name ?? (isEn ? 'Device unavailable' : '原设备不可用'));
  const panelTitle = isEn ? 'Environment & Scope' : '运行环境与归属';

  const deviceOptions: SelectMenuOption[] = [
    { value: '', label: isEn ? 'Local' : '本机', dot: 'online' },
    ...remoteDevices.map(
      ({ id, name }) => ({ value: id, label: name, dot: 'online' }) satisfies SelectMenuOption,
    ),
    ...(deviceId && !remoteAgents
      ? [
          {
            value: deviceId,
            label: isEn ? 'Device unavailable' : '原设备不可用',
            dot: 'offline' as const,
          },
        ]
      : []),
  ];

  return (
    <div className="home-env">
      <button
        ref={setSummaryRef}
        type="button"
        className={
          'home-env-summary' +
          (open ? ' is-open' : '') +
          (contextSummary.tone === 'bound' ? ' has-bound-context' : '') +
          (showMcpRow && pierMcp ? ' has-mcp' : '')
        }
        data-testid="home-env-summary"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={panelId}
        disabled={busy}
        onClick={toggle}
      >
        <span className="home-env-summary-items">
          <span
            className={'home-env-cwd' + (compactCwd ? '' : ' is-empty')}
            title={cwd.trim() || undefined}
          >
            <Icon name="folder" size={13} />
            <span className="home-env-cwd-text">
              {compactCwd || (isEn ? 'Select directory' : '选择项目目录')}
            </span>
          </span>

          {hasDeviceSelector && (
            <>
              <span className="home-env-dot" aria-hidden="true">
                ·
              </span>
              <span className="home-env-device" title={deviceLabel}>
                <Icon name="device" size={12} />
                <span>{deviceLabel}</span>
              </span>
            </>
          )}

          {contextSummary.hasPlugin && contextSummary.label && (
            <>
              <span className="home-env-dot home-env-context-dot" aria-hidden="true">
                ·
              </span>
              <span
                className={`home-env-context is-${contextSummary.tone}`}
                title={contextSummary.label}
              >
                {contextSummary.tone === 'bound' && <Icon name="layers" size={12} />}
                <span>{contextSummary.label}</span>
              </span>
            </>
          )}
        </span>

        <span className="home-env-summary-tail">
          {showMcpRow && pierMcp && (
            <span className="home-env-mcp-badge" data-testid="home-env-mcp-badge">
              <span className="home-env-mcp-dot" aria-hidden="true" />
              <span>MCP</span>
            </span>
          )}
          <span className="home-env-action" aria-hidden="true">
            <span className="home-env-action-label">{isEn ? 'Configure' : '调整'}</span>
            <Icon name="chevronDown" size={13} />
          </span>
        </span>
      </button>

      {boundCwd && (
        <p className="home-env-bound-hint" data-testid="home-env-bound-cwd-hint" title={boundCwd}>
          {isEn
            ? `Bound to IDE workspace (${compactBoundCwd || boundCwd}); switch runtime to create in another directory.`
            : `当前运行时绑定 IDE 工作区（${compactBoundCwd || boundCwd}）；想在其他目录新建请切换其他运行时`}
        </p>
      )}

      {mobile && open && (
        <div
          className="home-env-backdrop"
          data-testid="home-env-backdrop"
          aria-hidden="true"
          onClick={close}
        />
      )}

      <div
        ref={setFloatingRef}
        id={panelId}
        className={
          'home-env-panel' +
          (mobile ? ' is-mobile' : ' is-desktop') +
          (open ? ' is-open' : ' is-closed')
        }
        style={!mobile && open ? floatingStyles : undefined}
        role={open ? 'dialog' : undefined}
        aria-modal={open && mobile ? true : undefined}
        aria-label={panelTitle}
        aria-hidden={!open || undefined}
        hidden={!open}
        data-testid="home-env-panel"
        {...(!mobile && open ? getFloatingProps() : {})}
      >
        {mobile && <div className="home-env-handle" aria-hidden="true" />}

        <div className="home-env-panel-head">
          <strong className="home-env-panel-title">{panelTitle}</strong>
          <button
            type="button"
            className="home-env-close"
            aria-label={isEn ? 'Close' : '关闭'}
            onClick={close}
          >
            <Icon name="close" size={15} />
          </button>
        </div>

        <div className="home-env-panel-body">
          <section className="home-env-section" aria-label={isEn ? 'Location' : '运行位置'}>
            <div className="home-env-section-label">{isEn ? 'Location' : '运行位置'}</div>
            <div className="home-env-location-fields">
              {hasDeviceSelector && (
                <SelectMenu
                  variant="field"
                  leadingIcon="device"
                  ariaLabel={isEn ? 'Device' : '设备'}
                  testId="new-session-device-select"
                  value={deviceId}
                  disabled={busy || photosCount > 0}
                  minMenuWidth={180}
                  options={deviceOptions}
                  onChange={onChangeDevice}
                />
              )}
              <DirectoryPicker
                client={client}
                value={cwd}
                onChange={onChangeCwd}
                recent={recentDirs}
                isRemote={Boolean(deviceId)}
                ariaLabel={deviceId ? '所选设备的工作目录' : '本机工作目录'}
                placeholder={deviceId ? '选择或输入该设备工作目录…' : '选择或探测本机项目目录…'}
                disabled={busy}
                compactDisplay
              />
            </div>
          </section>

          <section
            className={
              'home-env-section home-env-context-section' +
              (contextSummary.hasPlugin ? '' : ' is-empty')
            }
            aria-label={isEn ? 'Scope' : '归属范围'}
          >
            <div className="home-env-section-label">{isEn ? 'Scope' : '归属范围'}</div>
            <div className="home-env-context-slots" ref={contextSlotRef}>
              <PluginSlot
                name="home.context-pills"
                context={{
                  pluginData,
                  busy,
                  isEn,
                  locale,
                  cwd: cwd.trim() || undefined,
                  agent: agent || undefined,
                  supportsPierMcp,
                  deviceId: deviceId || undefined,
                  text,
                  standalone,
                  onClearStandalone,
                  enableMcp,
                  disableMcp,
                  setPluginData,
                }}
              />
              <PluginSlot
                name="new-session.fields"
                context={{
                  pluginData,
                  busy,
                  standalone,
                  onClearStandalone,
                  enableMcp,
                  setPluginData,
                }}
              />
            </div>
          </section>

          {showMcpRow && (
            <section
              className="home-env-section"
              aria-label={isEn ? 'Cross-device collaboration' : '跨设备协作'}
            >
              <div className="home-env-switch-row">
                <div className="home-env-switch-copy">
                  <span className="home-env-switch-title">
                    {isEn ? 'Cross-device MCP' : '跨设备 MCP'}
                  </span>
                  <small className="home-env-switch-desc">
                    {isEn
                      ? 'Allow this session to read and collaborate across devices via Pier MCP'
                      : '允许此会话通过 Pier MCP 读写其他设备上的会话'}
                  </small>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={pierMcp}
                  aria-label={isEn ? 'Cross-device Pier MCP' : '接入跨设备会话（Pier MCP）'}
                  className={'home-mcp-switch' + (pierMcp ? ' is-checked' : '')}
                  data-testid="home-mcp-toggle"
                  disabled={busy}
                  onClick={onToggleMcp}
                >
                  <span className="home-mcp-switch-thumb" aria-hidden="true" />
                </button>
              </div>
            </section>
          )}
        </div>

        {mobile && (
          <div className="home-env-panel-foot">
            <button type="button" className="home-env-done" onClick={close}>
              {isEn ? 'Done' : '完成'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
