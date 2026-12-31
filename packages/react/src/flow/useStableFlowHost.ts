import { useMemo, useRef } from 'react';
import type { Agent, ParsedSessionMention } from '@ai-pier/core';
import type { PierImageLoader, LocalImagePreview } from '../image-loader.ts';
import type { PierToolBodyLoader } from '../tool-body-loader.ts';
import type { PierHtmlLoader } from './Visualization.tsx';
import type { PierArtifactImageLoader } from './InlineArtifactImage.tsx';
import type { FileLinkRef } from './file-link.ts';
import type { MessageExcerpt } from './message-excerpt.ts';
import type { MessageActionsResolver } from './TextSelectionActionPopover.tsx';
import type { MessageRenderers } from '../MessageFlow.tsx';

export interface FlowHostScope {
  sessionId: string;
  agent?: Agent;
  hideClock?: boolean;
  isEn: boolean;
  client?: PierImageLoader & Partial<PierHtmlLoader> & Partial<PierArtifactImageLoader>;
  toolBodyLoader?: PierToolBodyLoader;
  renderers?: MessageRenderers;
  imagePreviews?: ReadonlyMap<string, LocalImagePreview>;
  onPreviewSession?: (sessionId: string) => void;
  onOpenMention?: (mention: ParsedSessionMention) => void;
  onOpenFile?: (ref: FileLinkRef) => void;
  onQuoteMessage?: (excerpt: MessageExcerpt) => void;
  onForwardMessage?: (excerpt: MessageExcerpt) => void;
  multiSelectActive?: boolean;
  selectedMessageKeys?: ReadonlySet<string>;
  onEnterMultiSelect?: (excerpt: MessageExcerpt) => void;
  onToggleMultiSelect?: (excerpt: MessageExcerpt) => void;
  resolveMessageActions?: MessageActionsResolver;
  onOpenSheet: (excerpt: MessageExcerpt) => void;
}

export interface StableFlowHostInput {
  sessionId: string;
  agent?: Agent;
  client?: PierImageLoader & Partial<PierHtmlLoader> & Partial<PierArtifactImageLoader>;
  toolBodyLoader?: PierToolBodyLoader;
  renderers?: MessageRenderers;
  hideClock: boolean;
  isEn: boolean;
  imagePreviews?: ReadonlyMap<string, LocalImagePreview>;
  onPreviewSession?: (sessionId: string) => void;
  onOpenMention?: (mention: ParsedSessionMention) => void;
  onOpenFile?: (ref: FileLinkRef) => void;
  onQuoteMessage?: (excerpt: MessageExcerpt) => void;
  onForwardMessage?: (excerpt: MessageExcerpt) => void;
  multiSelectActive: boolean;
  selectedMessageKeys?: ReadonlySet<string>;
  onEnterMultiSelect?: (excerpt: MessageExcerpt) => void;
  onToggleMultiSelect?: (excerpt: MessageExcerpt) => void;
  resolveMessageActions?: MessageActionsResolver;
  onOpenSheet: (excerpt: MessageExcerpt) => void;
}

/**
 * Wrap host callbacks behind ref-backed adapters so inline arrow functions
 * passed by parent shells do not invalidate memoized historical exchanges on
 * unrelated catalog or live updates.
 */
export function useStableFlowHost(input: StableFlowHostInput) {
  const callbacksRef = useRef({
    onPreviewSession: input.onPreviewSession,
    onOpenMention: input.onOpenMention,
    onOpenFile: input.onOpenFile,
    onQuoteMessage: input.onQuoteMessage,
    onForwardMessage: input.onForwardMessage,
    onEnterMultiSelect: input.onEnterMultiSelect,
    onToggleMultiSelect: input.onToggleMultiSelect,
    resolveMessageActions: input.resolveMessageActions,
  });
  callbacksRef.current = {
    onPreviewSession: input.onPreviewSession,
    onOpenMention: input.onOpenMention,
    onOpenFile: input.onOpenFile,
    onQuoteMessage: input.onQuoteMessage,
    onForwardMessage: input.onForwardMessage,
    onEnterMultiSelect: input.onEnterMultiSelect,
    onToggleMultiSelect: input.onToggleMultiSelect,
    resolveMessageActions: input.resolveMessageActions,
  };

  const hasPreviewSession = Boolean(input.onPreviewSession);
  const hasOpenMention = Boolean(input.onOpenMention);
  const hasOpenFile = Boolean(input.onOpenFile);
  const hasQuote = Boolean(input.onQuoteMessage);
  const hasForward = Boolean(input.onForwardMessage);
  const hasEnterMulti = Boolean(input.onEnterMultiSelect);
  const hasToggleMulti = Boolean(input.onToggleMultiSelect);
  const hasResolveActions = Boolean(input.resolveMessageActions);

  const stableOnPreviewSession = useMemo(
    () =>
      hasPreviewSession
        ? (targetId: string) => callbacksRef.current.onPreviewSession?.(targetId)
        : undefined,
    [hasPreviewSession],
  );
  const stableOnOpenMention = useMemo(
    () =>
      hasOpenMention
        ? (mention: ParsedSessionMention) => callbacksRef.current.onOpenMention?.(mention)
        : undefined,
    [hasOpenMention],
  );
  const stableOnOpenFile = useMemo(
    () => (hasOpenFile ? (ref: FileLinkRef) => callbacksRef.current.onOpenFile?.(ref) : undefined),
    [hasOpenFile],
  );
  const stableOnQuote = useMemo(
    () =>
      hasQuote
        ? (excerpt: MessageExcerpt) => callbacksRef.current.onQuoteMessage?.(excerpt)
        : undefined,
    [hasQuote],
  );
  const stableOnForward = useMemo(
    () =>
      hasForward
        ? (excerpt: MessageExcerpt) => callbacksRef.current.onForwardMessage?.(excerpt)
        : undefined,
    [hasForward],
  );
  const stableOnEnterMulti = useMemo(
    () =>
      hasEnterMulti
        ? (excerpt: MessageExcerpt) => callbacksRef.current.onEnterMultiSelect?.(excerpt)
        : undefined,
    [hasEnterMulti],
  );
  const stableOnToggleMulti = useMemo(
    () =>
      hasToggleMulti
        ? (excerpt: MessageExcerpt) => callbacksRef.current.onToggleMultiSelect?.(excerpt)
        : undefined,
    [hasToggleMulti],
  );
  const stableResolveActions = useMemo<MessageActionsResolver | undefined>(
    () =>
      hasResolveActions
        ? (excerpts, kind, close) =>
            callbacksRef.current.resolveMessageActions?.(excerpts, kind, close) ?? []
        : undefined,
    [hasResolveActions],
  );
  const effectivePreviewSession = useMemo(
    () =>
      stableOnPreviewSession ??
      (stableOnOpenMention
        ? (targetSessionId: string) =>
            stableOnOpenMention({ sessionId: targetSessionId, title: targetSessionId })
        : undefined),
    [stableOnPreviewSession, stableOnOpenMention],
  );
  const activeSelectedKeys = input.multiSelectActive ? input.selectedMessageKeys : undefined;
  const hostScope = useMemo<FlowHostScope>(
    () => ({
      sessionId: input.sessionId,
      agent: input.agent,
      client: input.client,
      toolBodyLoader: input.toolBodyLoader,
      renderers: input.renderers,
      hideClock: input.hideClock,
      isEn: input.isEn,
      imagePreviews: input.imagePreviews,
      onPreviewSession: stableOnPreviewSession,
      onOpenMention: stableOnOpenMention,
      onOpenFile: stableOnOpenFile,
      onQuoteMessage: stableOnQuote,
      onForwardMessage: stableOnForward,
      multiSelectActive: input.multiSelectActive,
      selectedMessageKeys: activeSelectedKeys,
      onEnterMultiSelect: stableOnEnterMulti,
      onToggleMultiSelect: stableOnToggleMulti,
      resolveMessageActions: stableResolveActions,
      onOpenSheet: input.onOpenSheet,
    }),
    [
      input.sessionId,
      input.agent,
      input.client,
      input.toolBodyLoader,
      input.renderers,
      input.hideClock,
      input.isEn,
      input.imagePreviews,
      stableOnPreviewSession,
      stableOnOpenMention,
      stableOnOpenFile,
      stableOnQuote,
      stableOnForward,
      input.multiSelectActive,
      activeSelectedKeys,
      stableOnEnterMulti,
      stableOnToggleMulti,
      stableResolveActions,
      input.onOpenSheet,
    ],
  );

  return {
    hostScope,
    effectivePreviewSession,
    stableOnOpenFile,
    stableOnQuote,
    stableOnForward,
    stableOnEnterMulti,
    stableResolveActions,
  };
}
