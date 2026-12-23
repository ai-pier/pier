import type { ReactNode, Ref } from 'react';
import type { Session, SessionList } from '@ai-pier/core';
import type { PierWebPluginHost, PierWebState, SidebarSessionMenuItem } from '@ai-pier/core/plugin';
import type { PierClient, PierWebPluginRuntime, SharedEventStream } from '@ai-pier/sdk';
import type { PierLocale, PierTheme } from '../primitives/shared.ts';

export type PierSessionSidebarClient = Pick<PierClient, 'list' | 'renameSession'> &
  Partial<
    Pick<
      PierClient,
      | 'subscribe'
      | 'devices'
      | 'runtimes'
      | 'refreshCatalog'
      | 'attentionDismissals'
      | 'dismissAttention'
      | 'restoreAttention'
      | 'setSessionArchived'
    >
  >;

export type TriageFilter = 'all' | 'attention' | 'running';
export type GroupMode = 'none' | 'space' | 'device';

export interface PierSessionSidebarProps {
  client: PierSessionSidebarClient;
  host?: PierWebPluginRuntime;
  eventStream?: Pick<SharedEventStream, 'subscribe'>;
  /** Supplying even an empty array transfers catalog ownership to the caller. */
  sessions?: readonly Session[];
  devices?: PierWebState['devices'];
  selectedSessionId?: string;
  theme?: PierTheme;
  locale?: PierLocale;
  onSelectSession(sessionId: string): void;
  /** Optional pointer/touch hint to prewarm lazy thread bundles before click completes. */
  onPrewarmSession?(sessionId: string): void;
  onNewSession?: PierWebPluginHost['openNewSession'];
  /** Replaces the default PATCH. A null title restores the runtime title. */
  onRenameSession?(sessionId: string, title: string | null): void | Promise<void>;
  /** Replaces the default PATCH for archiving or restoring a stopped session. */
  onArchiveSession?(sessionId: string, archived: boolean): void | Promise<void>;
  sessionMenuItems?(session: Session): readonly SidebarSessionMenuItem[];
  renderSessionExtra?(session: Session): ReactNode;
  headerExtra?: ReactNode;
  /** Optional element rendered directly above the scrollable session list. */
  beforeScroll?: ReactNode;
  footerExtra?: ReactNode;
  /** Optional ref attached to the internal `.side-scroll` scroll container. */
  scrollContainerRef?: Ref<HTMLDivElement>;
  onOpenCommandBar?(): void;
  showShortcut?: boolean;
  /** Disable if the application already provides an overlay slot. */
  showPluginOverlays?: boolean;
  /** Enable desktop right-edge drag resizing with safe min/max bounds. */
  resizable?: boolean;
  /** localStorage key for persisted desktop sidebar width (`false` disables persistence). */
  widthStorageKey?: string | false;
  defaultWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  minSiblingWidth?: number;
  allowRename?: boolean;
  allowArchive?: boolean;
  className?: string;
  heading?: string;
  providerLabels?: ReadonlyMap<string, string>;
  forcedTriage?: TriageFilter;
  onClearForcedTriage?(): void;
  onCloseMobile?(): void;
  issues?: readonly SessionList['issues'][number][];
  /** Deep-link target for the P1 source-degradation capsule guidance. */
  onOpenSourceGuidance?(): void;
  loading?: boolean;
  failure?: string;
  /** Non-blocking degradation note (e.g. background refresh failed while cached sessions remain). */
  notice?: string;
  onRefresh?(): void;
  refreshing?: boolean;
  dismissals?: PierWebState['dismissals'];
  attentionError?: string;
  onDismissAttention?(sessions: readonly Session[]): void;
  onRestoreAttention?(sessionIds?: readonly string[]): void;
}
