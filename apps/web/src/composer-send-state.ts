/**
 * Pure predicate for when the composer send action is disabled.
 *
 * `connectionDisconnected` gates sending up front: a send attempted while the
 * Hub/SSE link is down would only fail with `delivery_unknown` and enter the
 * recovery flow. Draft editing stays enabled (the editor `disabled` flag is
 * driven by `locked`, not by this predicate).
 */
export interface ComposerSendStateInput {
  voiceActive: boolean;
  hasPayload: boolean;
  stale: boolean;
  busy: boolean;
  locked: boolean;
  occupied: boolean;
  choosing: boolean;
  connectionDisconnected: boolean;
  imagesNotAccepted: boolean;
}

export function deriveComposerSendDisabled(input: ComposerSendStateInput): boolean {
  return (
    input.voiceActive ||
    !input.hasPayload ||
    input.stale ||
    input.busy ||
    input.locked ||
    input.occupied ||
    input.choosing ||
    input.connectionDisconnected ||
    input.imagesNotAccepted
  );
}
