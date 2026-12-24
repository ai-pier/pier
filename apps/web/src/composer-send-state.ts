/**
 * Pure predicate for when the composer send action is disabled.
 *
 * `connectionDisconnected` gates sending up front: a send attempted while the
 * Hub/SSE link is down would only fail with `delivery_unknown` and enter the
 * recovery flow. Projection hints such as `occupied` or read-only notices never
 * block the user from editing or attempting to send; the runtime decides the
 * real outcome instead of fragile frontend pre-blocking.
 */
export interface ComposerSendStateInput {
  voiceActive: boolean;
  hasPayload: boolean;
  stale: boolean;
  busy: boolean;
  locked: boolean;
  occupied?: boolean;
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
  readOnlyHint?: string;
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
  if (input.forkContinueOnError) {
    return input.isEn
      ? 'Session errored · Sending forks a new session with context'
      : '原会话报错，发送将自动 Fork 新会话继续（保留上下文）';
  }
  if (input.occupied && !input.conflictBlocked) {
    return input.isEn
      ? 'Session in use · You can still draft or send'
      : '会话正在使用中，仍可继续输入或尝试发送';
  }
  if (input.readOnlyHint && !input.conflictBlocked) {
    return input.readOnlyHint;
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
  if (input.forkContinueOnError) {
    return input.isEn
      ? 'Type to retry in a forked session, or switch model/channel first…'
      : '输入消息以 Fork 新会话重试或继续，也可先切换模型/通道…';
  }
  if (input.occupied) {
    return input.isEn
      ? 'Session is active; you can still type or send…'
      : '会话运行中，仍可直接输入或发送…';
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
