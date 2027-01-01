import type {
  Agent,
  Detail,
  Session,
  SessionGroup,
  SessionMention,
  TurnDelivery,
} from '@ai-pier/core';
import type { HostSessionBeforeSendHandler } from '@ai-pier/core/plugin';
import type { FileLinkRef } from '@ai-pier/react';
import type { PierClient } from '@ai-pier/sdk';
import type { createPierLifecycle } from '@ai-pier/sdk/lifecycle';

export interface ComposerProps {
  id: string;
  sendMode?: TurnDelivery['mode'];
  onChangeSendMode?(mode: TurnDelivery['mode']): void;
  editorMarkdown?: boolean;
  deferRichEditor?: boolean;
  detail: Detail;
  sessions?: readonly Session[];
  sessionGroup?: SessionGroup;
  onSelectSession?(sessionId: string): void;
  client: PierClient;
  stale: boolean;
  offline: boolean;
  /** Global Hub/browser connectivity is down; drafts remain local. */
  connectionDisconnected?: boolean;
  operationOptions: ReturnType<typeof createPierLifecycle>['operationOptions'];
  canReview?: boolean;
  photosInThread: ReadonlySet<string>;
  example?: { text: string; label: string };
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
  onOpenFile?(ref: FileLinkRef): void;
  onMentionSent?(fromSessionId: string, mentions: readonly SessionMention[]): void;
  shortcutsActive?: boolean;
  /** Incrementing trigger from sibling thread controls (e.g. Approvals bar) to open the Fork escape dialog. */
  externalForkRequestSeq?: number;
  /** Optional plugin-owned DOM element mounted directly above the composer input card. */
  aboveComposerContainer?: HTMLElement | null;
  /** Optional placeholder override for hosted session portals (e.g., plugin-intercepted reply mode). */
  composerPlaceholder?: string;
  /** Optional flag to hide the composer working-directory footer bar in hosted session portals. */
  hideComposerCwd?: boolean;
  /** Optional send intercept hook for hosted session portals. */
  onBeforeSend?: HostSessionBeforeSendHandler;
  /** Registers an imperative focus callback for hosted session portal handles. */
  registerFocusComposer?(fn: (() => void) | null): void;
}
