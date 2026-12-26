/**
 * Lightweight workbench shell & sidebar subpath export.
 * Contains only the primitives required to render the initial navigation frame,
 * session sidebar, plugin host, access gate, and command palette — strictly
 * free of conversation/markdown/artifact/side-pane renderers so initial mobile
 * bundles stay lean even under multi-entry esbuild code-splitting.
 */
export { PierSessionSidebar } from './sidebar/PierSessionSidebar.tsx';
export { HighlightedSnippet } from './sidebar/SidebarContentMatches.tsx';
export {
  CONTENT_SEARCH_CACHE_MAX_ENTRIES,
  CONTENT_SEARCH_CACHE_TTL_MS,
  CONTENT_SEARCH_DEBOUNCE_MS,
  createContentSearchLruCache,
  meetsContentSearchThreshold,
  type ContentSearchLruCache,
} from './sidebar/content-search-cache.ts';
export type {
  PierSessionSidebarClient,
  PierSessionSidebarProps,
  SidebarSearchCommand,
} from './sidebar/types.ts';
export { SessionRenameDialog } from './sidebar/SessionRenameDialog.tsx';
export type { SessionRenameDialogProps } from './sidebar/SessionRenameDialog.tsx';
export {
  PierPluginHost,
  PierPluginSlot,
  usePierPluginHost,
  PierPluginWorkspaceView,
  type PierPluginHostProps,
  type PierPluginSlotProps,
} from './PierPluginHost.tsx';
export { BubbleTransformer, UserBubbleMarkdown } from './flow/bubble-context.ts';
export { useWorkspaceAccess } from './primitives/useWorkspaceAccess.ts';
export {
  resolveWorkspaceAccess,
  seedWorkspaceAccess,
  type WorkspaceAccessGate,
} from './primitives/access-gate-cache.ts';
export {
  shouldAutoFocusInput,
  focusInputIfDesktop,
  type DesktopFocusOptions,
  type FocusableInputLike,
} from './primitives/focus-guard.ts';
