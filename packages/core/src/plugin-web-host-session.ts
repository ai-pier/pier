// Resolve the DOM constructor even when a bundled adapter inlines React's empty HTMLElement interface.
type PierWebContainer = InstanceType<typeof globalThis.HTMLElement>;

export interface HostSessionBeforeSendImage {
  id?: string;
  name?: string;
  mimeType: string;
  dataUrl?: string;
  assetId?: string;
}

export interface HostSessionBeforeSendPayload {
  text: string;
  images?: ReadonlyArray<HostSessionBeforeSendImage>;
}

export type HostSessionBeforeSendHandler = (
  payload: HostSessionBeforeSendPayload,
) => Promise<{ handled: boolean }> | { handled: boolean };

export interface HostSessionTranscriptScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  distanceFromBottom: number;
}

export interface HostSessionMountOptions {
  sessionId: string;
  container: PierWebContainer;
  aboveComposerContainer?: PierWebContainer | null;
  headerExtraContainer?: PierWebContainer | null;
  composerPlaceholder?: string;
  /** Optional display title override for the hosted session header (falls back to session title). */
  titleOverride?: string;
  /** Optional flag to hide the composer working-directory footer bar when a host-mounted view uses an internal workspace directory. */
  hideComposerCwd?: boolean;
  /** Optional intercept hook for hosted session replies. Return `{ handled: true }` to intercept normal session send. */
  onBeforeSend?: HostSessionBeforeSendHandler;
}

export interface HostSessionScrollToMessageOptions {
  turnId?: string;
  highlight?: boolean;
  align?: 'start' | 'center';
}

export interface HostSessionMountHandle {
  update(next: Partial<Omit<HostSessionMountOptions, 'container'>>): void;
  scrollToBottom(behavior?: 'auto' | 'smooth'): void;
  scrollToMessage?(
    messageId: string,
    options?: HostSessionScrollToMessageOptions,
  ): boolean | Promise<boolean>;
  onTranscriptScroll(listener: (metrics: HostSessionTranscriptScrollMetrics) => void): () => void;
  focusComposer(): void;
  dispose(): void;
}
