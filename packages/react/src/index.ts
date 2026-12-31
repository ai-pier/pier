export { maintenanceLabel, type DeviceMaintenance } from '@ai-pier/core';
export { MessageFlow } from './MessageFlow.tsx';
export { setHighlightWorkerUrl } from './flow/highlight-worker.ts';
export {
  buildAssistantMessageExcerpt,
  buildUserMessageExcerpt,
  copyExcerptText,
  DEFAULT_MAX_EXCERPT_CHARS,
  extractAssistantExcerptText,
  extractUserExcerptText,
  formatForwardedExcerpt,
  formatQuotedExcerpt,
  type CopyExcerptResult,
  type FormatForwardOptions,
  type FormatQuoteOptions,
  type MessageExcerpt,
} from './flow/message-excerpt.ts';
export {
  formatMergedCopyText,
  formatMergedForwardedExcerpts,
  formatMergedQuotedExcerpts,
} from './flow/message-excerpt-batch.ts';
export { messageExcerptKey, sortExcerptsByTimeline } from './flow/message-multiselect.ts';
export {
  computeSelectionPopoverPosition,
  extractSelectionExcerptFromDom,
  type ExtractedSelectionState,
  type SelectionPopoverPosition,
  type SelectionRectLike,
} from './flow/selection-excerpt.ts';
export type { MessageActionsResolver } from './flow/TextSelectionActionPopover.tsx';
export { acquireBodyScrollLock } from './flow/scroll-lock.ts';
export {
  PierSessionPicker,
  type PierSessionPickerClient,
  type PierSessionPickerProps,
} from './SessionPicker.tsx';
export {
  ReadOnlyRecoveryActions,
  ReadOnlyLastModelChip,
  type ReadOnlyRecoveryActionsProps,
  type ReadOnlyRecoveryRuntimeOption,
  type ReadOnlyRecoveryRuntimeRequest,
} from './ReadOnlyRecoveryActions.tsx';
export {
  PierSessionEmbed,
  type PierSessionEmbedClient,
  type PierSessionEmbedProps,
} from './SessionEmbed.tsx';
export { SubmissionPreview, type SubmissionPreviewProps } from './SubmissionPreview.tsx';
export { SyncDisclosure } from './flow/SyncDisclosure.tsx';
export type { FlowContext, MessageFlowProps, MessageRenderers, Renderer } from './MessageFlow.tsx';
export type { ParsedSessionMention } from '@ai-pier/core';
export type { PierHtmlLoader } from './flow/Visualization.tsx';
export { TurnImages } from './TurnImages.tsx';
export type { PierImageLoader, LocalImagePreview, TurnImage } from './image-loader.ts';
export type { TurnImagesProps } from './TurnImages.tsx';
export {
  ImageLightbox,
  type ImageLightboxItem,
  type ImageLightboxProps,
} from './ImageLightbox.tsx';

export { elapsed as formatWorkDuration } from './flow/duration.ts';
export {
  CardHost,
  composeCardReply,
  type CardHostProps,
  type OpenTarget,
  type CardReply,
} from './flow/CardHost.tsx';
export { HtmlPreview, HtmlRuntimeAssets } from './flow/HtmlPreview.tsx';

export { WorkSteps } from './WorkSteps.tsx';
export type { PierToolBodyLoader } from './tool-body-loader.ts';
export { WorkDisclosure, type WorkDisclosureProps } from './WorkDisclosure.tsx';
export { RunningBar, type RunningBarProps } from './RunningBar.tsx';
export { TransientNoticeLine, type TransientNoticeLineProps } from './TransientNoticeLine.tsx';
export { WaitingLine, type WaitingLineProps } from './WaitingLine.tsx';
export { PlanDock, type PlanDockProps } from './PlanDock.tsx';

export { RichText } from './flow/RichText.tsx';
export {
  parseFileLink,
  formatFileLinkLabel,
  classifyFileLinkIcon,
  type FileLinkIconKind,
  type FileLinkRef,
} from './flow/file-link.ts';
export {
  type PierSidePaneAction,
  type PierSidePaneTabIcon,
  type PierSidePaneTabItem,
} from './PierSidePane.tsx';
export {
  PierArtifactPreview,
  type ArtifactViewMode,
  type PierArtifactLoader,
  type PierArtifactPreviewProps,
} from './PierArtifactPreview.tsx';
export { PlanStep, Reasoning, ToolStep, type PlanStepProps } from './flow/Steps.tsx';
export {
  FailureActionLinks,
  Notice,
  type FailureActionLinksProps,
  type NoticeProps,
} from './flow/NoticeCard.tsx';
export { QuestionAnswerCard, type QuestionAnswerCardProps } from './flow/QuestionAnswerCard.tsx';
export {
  runningBarPresentation,
  runningSparklePaths,
  workDisclosureLabel,
} from './flow/run-presentation.ts';
export {
  transientNoticePresentation,
  type TransientNoticePresentation,
  type TransientNoticeTone,
} from './flow/transient-notice-presentation.ts';
export {
  waitingPresentation,
  waitKindLabel,
  resolveWaitLocale,
  type WaitingPresentation,
  type WaitGroupView,
  type WaitLocale,
} from './flow/waiting-presentation.ts';

export { BubbleTransformer, UserBubbleMarkdown } from './flow/bubble-context.ts';

export type { PierLocale, PierTheme, PierConnectionProps } from './primitives/shared.ts';
export {
  ACCEPT_COMPOSER_IMAGES,
  SUPPORTED_COMPOSER_IMAGE_TYPES,
  addMentionItem,
  buildQuestionAnswers,
  cleanMentionTitle,
  compactReplySettings,
  findActiveMentionQuery,
  formatEffortLabel,
  formatPermissionLabel,
  insertMentionIntoText,
  isElevatedPermissionMode,
  isQuestionStepReady,
  rankMentionCandidates,
  readComposerImages,
  requiresPermissionConfirmation,
  resolveTurnDelivery,
  sessionToMention,
  toReplyImages,
  validateComposerImages,
  type ActiveMentionRange,
  type ComposerImageItem,
  type MentionRankContext,
  type QuestionDraft,
} from './composer/headless.ts';
export {
  groupMentionCandidates,
  visibleMentionGroups,
  type MentionCandidateGroup,
  type VisibleMentionGroup,
} from './composer/mention-groups.ts';
export { PermissionGuardBanner } from './composer/ComposerControls.tsx';
export {
  PierAttentionList,
  type PierAttentionListClient,
  type PierAttentionListProps,
} from './primitives/AttentionList.tsx';
export {
  PierDevicesPanel,
  type PierDevicesPanelClient,
  type PierDevicesPanelProps,
} from './primitives/DevicesPanel.tsx';
export {
  PierDirectoryPicker,
  type PierDirectoryPickerProps,
  type PierRecentDirectory,
} from './primitives/DirectoryPicker.tsx';
export {
  PierNewSessionDialog,
  type PierNewSessionDialogClient,
  type PierNewSessionDialogProps,
} from './primitives/NewSessionDialog.tsx';
export {
  PierShareDialog,
  type PierShareDialogClient,
  type PierShareDialogProps,
  type PierShareTab,
} from './primitives/ShareDialog.tsx';
export {
  PierForkDialog,
  type PierForkDialogClient,
  type PierForkDialogProps,
  type PierForkMode,
} from './primitives/ForkDialog.tsx';
export {
  resolveForkState,
  buildForkRequestOptions,
  type ResolvedForkState,
} from './primitives/fork-logic.ts';
export {
  PierQuestionCard,
  type PierQuestionCardClient,
  type PierQuestionCardProps,
} from './primitives/QuestionCard.tsx';

export {
  PierPluginHost,
  PierPluginSlot,
  usePierPluginHost,
  PierPluginWorkspaceView,
  type PierPluginHostProps,
  type PierPluginSlotProps,
} from './PierPluginHost.tsx';
export {
  PierToolsMenu,
  PierToolsMenuGrid,
  type PierToolsMenuProps,
  type PierToolsMenuGridProps,
  type PierToolsPresentation,
} from './PierToolsMenu.tsx';
export { PierSheet, type PierSheetProps, type PierSheetSnap } from './PierSheet.tsx';
export {
  PierSelect,
  type PierSelectOption,
  type PierSelectProps,
} from './primitives/PierSelect.tsx';
export {
  shouldAutoFocusInput,
  focusInputIfDesktop,
  type DesktopFocusOptions,
  type FocusableInputLike,
} from './primitives/focus-guard.ts';
export { PierConfirmDialog, type PierConfirmDialogProps } from './primitives/PierConfirmDialog.tsx';
export {
  PierAssistBar,
  type PierAssistBarProps,
  type PierAssistPreset,
  type PierAssistPresetIcon,
} from './primitives/PierAssistBar.tsx';
export { useWorkspaceAccess } from './primitives/useWorkspaceAccess.ts';
export {
  resolveWorkspaceAccess,
  seedWorkspaceAccess,
  type WorkspaceAccessGate,
} from './primitives/access-gate-cache.ts';
export { PierSidePane, PierPluginSidePaneTab, type PierSidePaneProps } from './PluginSidePane.tsx';
export { PierSessionSidebar } from './sidebar/PierSessionSidebar.tsx';
export type {
  PierSessionSidebarClient,
  PierSessionSidebarProps,
  SidebarSearchCommand,
} from './sidebar/types.ts';
export { SessionRenameDialog } from './sidebar/SessionRenameDialog.tsx';
export type { SessionRenameDialogProps } from './sidebar/SessionRenameDialog.tsx';
export {
  usePierLeadRoster,
  usePierQuotaOverview,
  usePierSessionHudState,
  type UsePierLeadRosterOptions,
  type UsePierLeadRosterResult,
  type UsePierQuotaOverviewOptions,
  type UsePierQuotaOverviewResult,
  type UsePierSessionHudStateOptions,
  type UsePierSessionHudStateResult,
} from './primitives/usePierHud.ts';
export {
  PierSessionOverlay,
  type PierSessionOverlayHeaderContext,
  type PierSessionOverlayProps,
} from './primitives/PierSessionOverlay.tsx';
export {
  PierLeadQuickDock,
  type PierLeadQuickDockItemContext,
  type PierLeadQuickDockProps,
} from './primitives/PierLeadQuickDock.tsx';
export {
  PierQuotaPanel,
  type PierQuotaPanelAccountContext,
  type PierQuotaPanelProps,
} from './primitives/PierQuotaPanel.tsx';
export {
  PierHudStrip,
  type PierHudStripProps,
  type PierHudStripStatusContext,
} from './primitives/PierHudStrip.tsx';
