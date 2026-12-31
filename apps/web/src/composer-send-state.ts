import {
  isBlockingSessionActivity,
  isLiveRunningActivity,
  projectSessionActivity,
  type Detail,
  type TurnDelivery,
} from '@ai-pier/core';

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
  attachmentsPending?: boolean;
}

export function hasComposerDraftPayload(
  draft: { text: string; images?: readonly unknown[]; mentions?: readonly unknown[] },
  readyAttachmentCount: number,
): boolean {
  return Boolean(
    draft.text.trim() || draft.images?.length || draft.mentions?.length || readyAttachmentCount,
  );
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
    input.imagesNotAccepted ||
    Boolean(input.attachmentsPending)
  );
}

export type ComposerDirectInsertKind = 'steer' | 'interrupt';
export type ComposerEffectiveDeliveryMode = 'steer' | 'interrupt' | 'queue';

export function deriveComposerQueueState(input: {
  detail: Detail;
  pendingFork: boolean;
  preferredMode: TurnDelivery['mode'];
  preferInterruptSend?: boolean;
}) {
  const { detail, pendingFork, preferredMode, preferInterruptSend = false } = input;
  const { access, steerableTurnId, queueableTurnId, interruptibleTurnId } = detail;
  const projectedActivity = projectSessionActivity({
    activity: detail.session.activity,
    approvals: detail.approvals,
    pendingQuestionsCount: detail.pendingQuestions?.length,
  });
  const occupied = access.mode === 'read-only' && access.reasonCode === 'session_in_use';
  const hasPendingInteraction = isBlockingSessionActivity(projectedActivity);
  const busyActivity = hasPendingInteraction || isLiveRunningActivity(projectedActivity);
  const canSteer = Boolean(steerableTurnId) && !pendingFork;
  /**
   * True when the session supports durable daemon-side queuing (`delivery: { mode: 'queue' }`
   * without `turnId`), independent of native `queueableTurnId`. Used by the 409 lock-escape
   * button to bypass `journal.dispatch()` reliably even when both queue types exist.
   */
  const canDaemonQueueEscape = Boolean(detail.queueable && !pendingFork);
  const canDaemonQueue = Boolean(
    detail.queueable && !queueableTurnId && (busyActivity || occupied) && !pendingFork,
  );
  const canQueue = (Boolean(queueableTurnId) || canDaemonQueue) && !pendingFork;
  const canInterruptSend = Boolean(
    !canSteer &&
    interruptibleTurnId &&
    !pendingFork &&
    !hasPendingInteraction &&
    !(detail.session.device && detail.session.device.online === false) &&
    !(
      access.mode === 'read-only' &&
      (access.reasonCode === 'session_in_use' || access.reasonCode === 'share_read_only')
    ),
  );
  const canDirectInsert = canSteer || canInterruptSend;
  const directInsertKind: ComposerDirectInsertKind | undefined = canSteer
    ? 'steer'
    : canInterruptSend
      ? 'interrupt'
      : undefined;
  const canSwitchDelivery = canDirectInsert && canQueue;
  const effectiveDeliveryMode: ComposerEffectiveDeliveryMode | undefined = canSteer
    ? preferredMode === 'queue' && canQueue
      ? 'queue'
      : 'steer'
    : canInterruptSend
      ? preferInterruptSend
        ? 'interrupt'
        : canQueue
          ? 'queue'
          : undefined
      : canQueue
        ? 'queue'
        : undefined;
  const queue = effectiveDeliveryMode === 'queue';
  const interruptSend = effectiveDeliveryMode === 'interrupt';
  const occupiedBlocked = occupied && !canQueue && !canSteer;
  const readOnly =
    access.mode === 'read-only' && !occupied && !canSteer && !canQueue && !canInterruptSend;
  return {
    occupied,
    occupiedBlocked,
    hasPendingInteraction,
    canSteer,
    canDaemonQueue,
    canDaemonQueueEscape,
    canQueue,
    canInterruptSend,
    canDirectInsert,
    directInsertKind,
    canSwitchDelivery,
    effectiveDeliveryMode,
    queue,
    interruptSend,
    readOnly,
  };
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
  canConfigureReply?: boolean;
  isRunning?: boolean;
  hasStagedSettings?: boolean;
  canQueue?: boolean;
  canInterruptSend?: boolean;
  effectiveDeliveryMode?: ComposerEffectiveDeliveryMode;
  conflictBlocked: boolean;
  conflictHoldsSettings: boolean;
  isEn: boolean;
}

export function deriveRunningTurnStagedNotice(input: {
  canConfigureReply?: boolean;
  isRunning: boolean;
  hasStagedSettings: boolean;
  settingsHeldForNextTurn: boolean;
  canQueue: boolean;
  canInterruptSend: boolean;
  effectiveDeliveryMode?: ComposerEffectiveDeliveryMode;
  isEn: boolean;
}): string | undefined {
  if (!input.canConfigureReply || !input.isRunning) return undefined;
  if (!input.hasStagedSettings) {
    return input.isEn
      ? 'Turn running — you can pre-select model, effort, or speed tier for the next turn.'
      : '当前轮次运行中，可提前选择模型、思考深度或速度档位，将暂存并于下一轮生效。';
  }
  if (!input.settingsHeldForNextTurn) {
    if (input.effectiveDeliveryMode === 'interrupt') {
      return input.isEn
        ? 'New settings staged — will apply immediately when you interrupt and send.'
        : '新设置已暂存，中断并立即发送时将随新轮次生效。';
    }
    if (input.effectiveDeliveryMode === 'queue') {
      return input.isEn
        ? 'New settings staged — will apply automatically when this queued turn starts.'
        : '新设置已暂存，排队发送启动新轮次时将自动生效。';
    }
  }
  if (input.canQueue && input.canInterruptSend) {
    return input.isEn
      ? 'Turn running — new settings staged for next turn (switch to Queue or Interrupt & Send to apply).'
      : '当前轮次运行中，新设置已暂存，将于下一轮生效（或切为排队 / 中断并立即发送）。';
  }
  if (input.canQueue) {
    return input.isEn
      ? 'Turn running — new settings staged for next turn (or switch to Queue to apply on next turn).'
      : '当前轮次运行中，新设置已暂存，将于下一轮生效（或切为排队发送）。';
  }
  if (input.canInterruptSend) {
    return input.isEn
      ? 'Turn running — new settings staged for next turn (or Interrupt & Send to apply now).'
      : '当前轮次运行中，新设置已暂存，将于下一轮生效（或中断并立即发送）。';
  }
  return input.isEn
    ? 'Turn running — new settings staged and will apply on the next turn.'
    : '当前轮次运行中，新设置已暂存，将于下一轮生效。';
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
  if (
    input.settingsPending &&
    input.canConfigureReply !== false &&
    !input.conflictHoldsSettings &&
    !input.conflictBlocked
  ) {
    if (input.canConfigureReply && input.isRunning) {
      if (input.canQueue || input.canInterruptSend) {
        return input.isEn
          ? 'Settings staged for next turn (or Queue / Interrupt)'
          : '新设置已暂存，将于下一轮生效（或切排队/中断发送）';
      }
      return input.isEn ? 'Settings staged for next turn' : '新设置已暂存，将于下一轮生效';
    }
    return input.isEn ? 'Settings apply next turn' : '设置将在下一轮生效';
  }
  if (
    input.hasStagedSettings &&
    input.canConfigureReply &&
    input.isRunning &&
    !input.settingsPending &&
    !input.conflictHoldsSettings &&
    !input.conflictBlocked
  ) {
    if (input.effectiveDeliveryMode === 'interrupt') {
      return input.isEn
        ? 'Staged settings will apply on Interrupt & Send'
        : '新设置将随中断后的新轮次生效';
    }
    if (input.effectiveDeliveryMode === 'queue') {
      return input.isEn ? 'Staged settings will apply on queued turn' : '新设置将随排队轮次生效';
    }
  }
  return '';
}

export interface ComposerPlaceholderInput {
  voiceActive: boolean;
  awaitingDelivery: boolean;
  busy: boolean;
  occupied: boolean;
  forkContinueOnError?: boolean;
  effectiveDeliveryMode?: ComposerEffectiveDeliveryMode;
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
  const mode =
    input.effectiveDeliveryMode ?? (input.queue ? 'queue' : input.canSteer ? 'steer' : undefined);
  if (mode === 'interrupt') {
    return input.isEn
      ? 'Interrupt current turn and send immediately…'
      : '输入消息，将打断当前轮次并立即发送…';
  }
  if (mode === 'queue') {
    return input.isEn
      ? 'Queue a message to send automatically once idle…'
      : '输入下一条消息，空闲时将按顺序自动发送…';
  }
  if (input.occupied) {
    return input.isEn
      ? 'Session is active; you can still type or send…'
      : '会话运行中，仍可直接输入或发送…';
  }
  if (mode === 'steer' || input.running) {
    return input.isEn
      ? 'Insert guidance directly into the active turn…'
      : '直接插入当前轮次补充引导…';
  }
  if (input.mentionSupported) {
    return input.isEn
      ? 'What shall we work on? Type @ to mention any peer session across devices'
      : '今天我们来做些什么？输入 @ 可提及关联会话';
  }
  return input.isEn ? 'What shall we work on?' : '今天我们来做些什么？';
}

export function deriveComposerSendButtonMeta(input: {
  pendingFork: boolean;
  effectiveDeliveryMode?: ComposerEffectiveDeliveryMode;
  queue?: boolean;
  isEn: boolean;
}): { label: string; title: string } {
  if (input.pendingFork) {
    return input.isEn
      ? { label: 'Fork & Send', title: 'Confirm fork into new session and send' }
      : { label: 'Fork 并发送', title: '确认 Fork 新会话并发送' };
  }
  const mode = input.effectiveDeliveryMode ?? (input.queue ? 'queue' : undefined);
  if (mode === 'steer') {
    return input.isEn
      ? { label: 'Insert', title: 'Insert into active turn immediately' }
      : { label: '直接插入', title: '直接插入当前轮次引导，不等待排队' };
  }
  if (mode === 'interrupt') {
    return input.isEn
      ? { label: 'Interrupt & Send', title: 'Interrupt current turn and send immediately' }
      : { label: '打断并发送', title: '打断当前轮次并立即发送本条消息' };
  }
  if (mode === 'queue') {
    return input.isEn
      ? { label: 'Add to queue', title: 'Queue message to send once idle' }
      : { label: '加入排队', title: '加入排队，空闲后自动按序发送' };
  }
  return input.isEn ? { label: 'Send', title: 'Send' } : { label: '发送', title: '发送' };
}
