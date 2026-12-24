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

export interface ComposerStatusTextInput {
  busy: boolean;
  connectionDisconnected: boolean;
  offline: boolean;
  awaitingReceipt: boolean;
  receiptStatus: string;
  stale: boolean;
  livePermissionPending: boolean;
  occupied: boolean;
  forkContinueOnError?: boolean;
  settingsPending: boolean;
  conflictBlocked: boolean;
  conflictHoldsSettings: boolean;
  isEn: boolean;
}

export function deriveComposerStatusText(input: ComposerStatusTextInput): string {
  if (input.busy) return '';
  if (input.connectionDisconnected) {
    return input.isEn ? 'Disconnected · Drafts saved locally' : '连接已断开，可先写草稿';
  }
  if (input.offline) return '原设备离线，可先写草稿';
  if (input.awaitingReceipt) return input.receiptStatus;
  if (input.stale) return '暂时无法确认会话状态';
  if (input.livePermissionPending) {
    return input.isEn ? 'Switching permission…' : '正在切换权限…';
  }
  if (input.occupied && !input.conflictBlocked) {
    return input.isEn
      ? 'Session in use. You can edit your draft and settings, then send manually when available.'
      : '会话正在使用中，可先写草稿和设置下一次续聊；恢复后手动发送';
  }
  if (input.forkContinueOnError) {
    return input.isEn
      ? 'Session errored · Sending forks a new session with context'
      : '原会话报错，发送将自动 Fork 新会话继续（保留上下文）';
  }
  if (input.settingsPending && !input.conflictHoldsSettings && !input.conflictBlocked) {
    return input.isEn ? 'Settings apply next turn' : '设置将在下一轮生效';
  }
  return '';
}

export interface ComposerPlaceholderInput {
  voiceActive: boolean;
  awaitingDelivery: boolean;
  busy: boolean;
  occupied: boolean;
  forkContinueOnError?: boolean;
  queue: boolean;
  canSteer: boolean;
  running: boolean;
  mentionSupported: boolean;
  isEn: boolean;
}

export function deriveComposerPlaceholder(input: ComposerPlaceholderInput): string {
  if (input.voiceActive || input.awaitingDelivery) return '';
  if (input.busy) return input.isEn ? 'Draft your next message…' : '可以先写下一条消息…';
  if (input.occupied) {
    return input.isEn
      ? 'Session is active elsewhere; you can still draft a message…'
      : '会话正在使用中，可以先输入草稿…';
  }
  if (input.forkContinueOnError) {
    return input.isEn
      ? 'Type to retry in a forked session, or switch model/channel first…'
      : '输入消息以 Fork 新会话重试或继续，也可先切换模型/通道…';
  }
  if (input.queue) return input.isEn ? 'Queue a message for the next turn…' : '给下一轮发送消息…';
  if (input.canSteer || input.running) {
    return input.isEn ? 'Add steering instructions to the active turn…' : '给当前轮补充说明…';
  }
  if (input.mentionSupported) {
    return input.isEn
      ? 'What shall we work on? Type @ to mention any peer session across devices'
      : '今天我们来做些什么？输入 @ 可提及关联会话';
  }
  return input.isEn ? 'What shall we work on?' : '今天我们来做些什么？';
}
