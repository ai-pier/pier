import type { ReactNode } from 'react';
import type { PierClient } from '@ai-pier/sdk';
import type { createPierLifecycle } from '@ai-pier/sdk/lifecycle';
import type { FileLinkRef, PierToolBodyLoader } from '@ai-pier/react';
import type {
  Agent,
  Detail,
  Session,
  SessionGroup,
  SessionList,
  TurnDelivery,
} from '@ai-pier/core';
import type {
  HostSessionBeforeSendHandler,
  HostSessionScrollToMessageOptions,
  HostSessionTranscriptScrollMetrics,
} from '@ai-pier/core/plugin';
import type { CreatedSessionHandoff } from './NewSession.tsx';
import type { SidePanePluginMenuProps } from './PluginSidePaneTriggers.tsx';
import type { ThemeMode } from './orchestration.ts';

export type DemoSource = ReturnType<typeof import('./examples-source.ts').createExampleSource>;
export type WorkspaceLifecycle = ReturnType<typeof createPierLifecycle<Detail, SessionList>>;

export interface HostSessionThreadBridge {
  aboveComposerContainer?: HTMLElement | null;
  headerExtraContainer?: HTMLElement | null;
  composerPlaceholder?: string;
  titleOverride?: string;
  hideComposerCwd?: boolean;
  onBeforeSend?: HostSessionBeforeSendHandler;
  onTranscriptScroll?(metrics: HostSessionTranscriptScrollMetrics): void;
  registerScrollToBottom?(fn: ((behavior?: 'auto' | 'smooth') => void) | null): void;
  registerScrollToMessage?(
    fn:
      | ((
          messageId: string,
          options?: HostSessionScrollToMessageOptions,
        ) => boolean | Promise<boolean>)
      | null,
  ): void;
  registerFocusComposer?(fn: (() => void) | null): void;
}

export interface SessionThreadPaneProps {
  api: PierClient;
  sendMode: TurnDelivery['mode'];
  onChangeSendMode?(mode: TurnDelivery['mode']): void;
  editorMarkdown: boolean;
  deferRichEditor?: boolean;
  theme: ThemeMode;
  lifecycle: WorkspaceLifecycle;
  toolBodyLoader: PierToolBodyLoader;
  selected: string;
  catalogSessions: readonly Session[];
  sessionGroupsBySession?: ReadonlyMap<string, SessionGroup>;
  catalogData?: SessionList;
  providerLabels?: ReadonlyMap<string, string>;
  dismissals?: Readonly<Record<string, string>>;
  onDismissAttention?(sessions: readonly Session[]): void;
  disconnected: boolean;
  onRefresh(): void;
  demo?: DemoSource;
  onShare?(session: Session): void;
  onCommands?(): void;
  onNewChat?(): void;
  onManageProviders?(): void;
  onSwitchRuntime?(seed: {
    sourceSessionId?: string;
    deviceId?: string;
    agent: Agent;
    cwd?: string;
    text?: string;
    permissionMode?: string;
  }): void;
  onPreviewSession?(sessionId: string): void;
  onSelectSession?(sessionId: string): void;
  onOpenFile?(sessionId: string, ref: FileLinkRef): void;
  sidePaneTriggers?: ReactNode;
  sidePanePluginMenu?: SidePanePluginMenuProps;
  paneActive?: boolean;
  visible?: boolean;
  shortcutsActive?: boolean;
  onActivatePane?(): void;
  readPaneId?: string;
  readPriority?: number;
  ariaLabel?: string;
  initialHandoff?: CreatedSessionHandoff;
  onClearHandoff?(): void;
  onOpenSidebar?(): void;
  hostBridge?: HostSessionThreadBridge;
}
