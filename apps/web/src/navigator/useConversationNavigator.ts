import { useCallback, useEffect, useState } from 'react';
import type { Detail } from '@ai-pier/core';
import type { BubblePresentation } from '@ai-pier/core/plugin';
import type { WorkspaceLifecycle } from '../session-thread-pane-types.ts';
import type { PromptJumpTarget } from './PromptNavigatorList.tsx';
import { useSessionPrompts } from './useSessionPrompts.ts';

export function useConversationNavigator(options: {
  sessionId: string;
  lifecycle: Pick<WorkspaceLifecycle, 'keys' | 'promptsOptions'>;
  messages: Detail['messages'] | undefined;
  hasEarlierHistory: boolean;
  secondaryReady: boolean;
  paneVisible: boolean;
  paneActive: boolean;
  shortcutsActive: boolean;
  mobile: boolean;
  offline: boolean;
  demo?: boolean;
  transform?: (text: string) => BubblePresentation;
  jumpTo(messageId: string, opts?: { turnId?: string; align?: 'start' | 'center' }): void;
}) {
  const {
    sessionId,
    lifecycle,
    messages,
    hasEarlierHistory,
    secondaryReady,
    paneVisible,
    paneActive,
    shortcutsActive,
    mobile,
    offline,
    demo,
    transform,
    jumpTo,
  } = options;

  const [open, setOpen] = useState(false);
  const [activePromptId, setActivePromptId] = useState<string | undefined>(undefined);

  // Close mobile sheet and clear active prompt marker on session switch.
  useEffect(() => {
    setActivePromptId(undefined);
    if (mobile) setOpen(false);
  }, [sessionId, mobile]);

  // Desktop Cmd/Ctrl+J shortcut toggles the right-side prompt navigator drawer.
  useEffect(() => {
    if (mobile || !paneVisible || !paneActive || !shortcutsActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.shiftKey) return;
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key.toLowerCase() !== 'j') return;
      event.preventDefault();
      setOpen((prev) => !prev);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobile, paneVisible, paneActive, shortcutsActive]);

  const promptState = useSessionPrompts({
    sessionId,
    lifecycle,
    messages,
    hasEarlierHistory,
    readyForRemote: secondaryReady || open,
    paneVisible,
    offline,
    demo,
    transform,
  });

  const handleJump = useCallback(
    (target: PromptJumpTarget) => {
      setActivePromptId(target.id);
      jumpTo(target.id, { turnId: target.turnId, align: 'start' });
    },
    [jumpTo],
  );

  const toggle = useCallback(() => setOpen((prev) => !prev), []);
  const close = useCallback(() => setOpen(false), []);
  const openDrawer = useCallback(() => setOpen(true), []);

  const badgeCount = promptState.humanCount > 0 ? promptState.humanCount : promptState.total;

  return {
    headerProps: {
      promptCount: badgeCount,
      navigatorOpen: open,
      onToggleNavigator: toggle,
      onOpenNavigator: openDrawer,
    },
    railProps: {
      timelinePrompts: promptState.prompts,
      loadedPromptIds: promptState.loadedMessageIds,
      activePromptId,
      onActivePromptChange: setActivePromptId,
      onJumpPrompt: handleJump,
    },
    drawerProps: {
      open,
      mobile,
      sessionId,
      prompts: promptState.prompts,
      humanCount: promptState.humanCount,
      syntheticCount: promptState.syntheticCount,
      loading: promptState.loading,
      loadedMessageIds: promptState.loadedMessageIds,
      activePromptId,
      onJump: handleJump,
      onClose: close,
    },
  };
}
