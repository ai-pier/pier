import { randomUUID } from 'node:crypto';
import {
  PierError,
  type Decision,
  type PendingQuestion,
  type QuestionResponse,
  type Receipt,
} from '@ai-pier/core';
import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import {
  normalizeBackgroundSubject,
  type NotifyApprovalDetail,
  type NotifyEscalationDetail,
} from '../model.ts';
import type {
  NotifyStore,
  StoredFeishuAction,
  StoredFeishuBinding,
  StoredFeishuSessionSnapshotItem,
} from '../store.ts';
import {
  buildActionStatusCard,
  buildSessionDisambiguateCard,
  buildSessionPickerCard,
  cleanSessionTitle,
  evaluateApprovalCardSafety,
  scrubSensitiveTokens,
} from './feishu-cards.ts';
import {
  extractFeishuErrorCode,
  FEISHU_STALE_ANCHOR_ERROR_CODES,
  type FeishuCredentials,
  type FeishuCardActionEvent,
  type FeishuCardCallbackResponse,
  type FeishuInboundMessageEvent,
  type FeishuReplyOptions,
  type FeishuSentMessage,
  type FeishuTransport,
} from './feishu-transport.ts';
import {
  findFeishuSessionByKeyword,
  isNumericSessionTarget,
  listActiveSessionsForFeishu,
  parseFeishuSlashCommand,
  resolveNumericSessionTarget,
  toSanitizedSnapshotItem,
  type FeishuSlashCommand,
} from './feishu-sessions.ts';
import {
  actionCardTitle,
  parseInboundText,
  buildQuestionResponseFromCallback,
} from './feishu-callback-payload.ts';

const PAIR_CODE_PATTERN = /^(?:\/pair\s+)?(PIER-[A-Z0-9]{4}-[A-Z0-9]{4})$/i;

function isUncertainDeliveryError(err: unknown): boolean {
  return (
    err instanceof PierError &&
    (err.code === 'plugin_delivery_hook_failed' || err.code === 'delivery_unknown')
  );
}

function formatDeliveryErrorText(
  err: unknown,
  context: 'send' | 'action' | 'command' | 'dispatch',
): string {
  const code = err instanceof PierError ? err.code : undefined;
  if (code === 'plugin_binding_failed' && context === 'dispatch') {
    return '对话已创建，但后续状态记录异常，请到 Pier 里核对，不要重复发送。';
  }
  if (code === 'plugin_delivery_hook_failed') {
    if (context === 'action') {
      return '操作已提交，但后续处理异常，请到 Pier 里核对，不要重复操作。';
    }
    if (context === 'dispatch') {
      return '任务可能已发起，但后续处理异常，请到 Pier 里核对，不要重复发送。';
    }
    return '消息已发出，但后续处理异常，请到 Pier 里核对原对话，不要重复发送。';
  }
  if (code === 'delivery_unknown') {
    if (context === 'action') {
      return '暂不确定是否已生效，请先到 Pier 里核对，避免重复操作。';
    }
    if (context === 'dispatch') {
      return '暂不确定任务是否已发起，请先到 Pier 里核对，避免重复发送。';
    }
    return '暂不确定消息是否已送达，请先到 Pier 里核对原对话，避免重复发送。';
  }
  if (context === 'send') return '发送失败，请到 Pier 里查看。';
  if (context === 'action') return '操作没成功，请到 Pier 里查看。';
  if (context === 'dispatch') {
    const msg = err instanceof Error ? err.message : String(err);
    return `发起任务失败：${scrubSensitiveTokens(msg)}`;
  }
  return '操作失败，请稍后重试或到 Pier 里查看。';
}

type PreparedAction =
  | { kind: 'approval'; decision: Decision; key: string; summary: string }
  | { kind: 'question'; response: QuestionResponse; summary: string }
  | {
      kind: 'escalation';
      escalation: NotifyEscalationDetail;
      optionIndex: number;
      optionText: string;
      summary: string;
    }
  | { kind: 'send'; sessionId: string; message: string; optionIndex: number; summary: string };

export abstract class FeishuCallbacks {
  protected abstract readonly host: PierPluginServerHost;
  protected abstract readonly store: NotifyStore;
  protected abstract trackBackground(task: Promise<void>): void;
  protected abstract getActiveTransport(): FeishuTransport | undefined;
  abstract resolveCredentials(): FeishuCredentials | undefined;
  protected transport?: FeishuTransport;
  protected activeCredentials?: FeishuCredentials;
  private readonly sessionThreads = new Map<string, Promise<unknown>>();
  private readonly sessionLists = new Map<string, Promise<unknown>>();

  private async inKeyQueue<T>(
    queues: Map<string, Promise<unknown>>,
    key: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve();
    const current = previous.then(work, work);
    queues.set(key, current);
    try {
      return await current;
    } finally {
      if (queues.get(key) === current) queues.delete(key);
    }
  }

  // Serialize anchor changes across notifications and inbound acknowledgements.
  protected inSessionThread<T>(
    ids: { principalId: string; appId: string; sessionId: string },
    work: () => Promise<T>,
  ): Promise<T> {
    return this.inKeyQueue(
      this.sessionThreads,
      `${ids.principalId}\0${ids.appId}\0${ids.sessionId}`,
      work,
    );
  }

  // Serialize /s card delivery and numbered snapshot reads per principal so an in-flight /s
  // finishes updating (or failing) before /1 resolves a number or another /s overwrites it.
  private inSessionList<T>(principalId: string, work: () => Promise<T>): Promise<T> {
    return this.inKeyQueue(this.sessionLists, principalId, work);
  }

  protected isCurrentBinding(
    binding: Pick<StoredFeishuBinding, 'principalId' | 'appId' | 'tenantKey' | 'openId'>,
    transport?: FeishuTransport,
  ): boolean {
    if (transport !== undefined && this.getActiveTransport() !== transport) return false;
    const creds = this.resolveCredentials();
    if (!creds || creds.appId !== binding.appId) return false;
    const live = this.store.getFeishuBinding(binding.principalId);
    return Boolean(
      live &&
      live.appId === binding.appId &&
      live.tenantKey === binding.tenantKey &&
      live.openId === binding.openId,
    );
  }

  private sendSessionMessage(
    subject: PluginSubject,
    sessionId: string,
    text: string,
    requestId: string = randomUUID(),
  ) {
    return this.host.requestAs<Receipt>(subject, {
      origin: 'human',
      method: 'POST',
      url: '/api/sessions/' + encodeURIComponent(sessionId) + '/messages',
      payload: { text, requestId },
    });
  }

  private async safeReplyText(
    transport: FeishuTransport,
    messageId: string,
    text: string,
    options?: FeishuReplyOptions,
  ): Promise<FeishuSentMessage | undefined> {
    try {
      return await transport.replyText(messageId, text, options);
    } catch (err) {
      this.host.log('warn', 'pier.notify.feishu.reply_failed', {
        messageId,
        code: extractFeishuErrorCode(err),
      });
      return undefined;
    }
  }

  /**
   * Handle `card.action.trigger` within Feishu's strict 3-second response budget:
   * 1) Synchronously verify caller identity, expiry, and option validity;
   * 2) Atomically claim the action in SQLite;
   * 3) Immediately return a processing card update;
   * 4) Dispatch the native Pier action asynchronously via `host.requestAs(subject, { origin: 'human', ... })`
   *    and patch the card with the final outcome.
   */
  async handleCardAction(event: FeishuCardActionEvent): Promise<FeishuCardCallbackResponse> {
    const value = event.action?.value;
    const actionId = typeof value?.actionId === 'string' ? value.actionId.trim() : '';
    const optionIndex =
      typeof value?.optionIndex === 'number' && Number.isInteger(value.optionIndex)
        ? value.optionIndex
        : undefined;
    const openId = event.operator?.open_id?.trim() ?? '';
    const tenantKey =
      event.header?.tenant_key?.trim() ||
      event.tenant_key?.trim() ||
      event.operator?.tenant_key?.trim() ||
      '';
    const appId =
      event.header?.app_id?.trim() ||
      event.app_id?.trim() ||
      this.activeCredentials?.appId ||
      this.resolveCredentials()?.appId ||
      '';
    const messageId = event.context?.open_message_id?.trim() || event.open_message_id?.trim() || '';

    if (!actionId) {
      return { toast: { type: 'error', content: '无效的卡片操作标识。' } };
    }
    const existing = this.store.getFeishuAction(actionId);
    if (!existing) {
      return { toast: { type: 'error', content: '未找到对应的通知卡片操作记录。' } };
    }
    if (
      !openId ||
      openId !== existing.openId ||
      (appId && appId !== existing.appId) ||
      (tenantKey && tenantKey !== existing.tenantKey)
    ) {
      return { toast: { type: 'error', content: '无权操作此通知卡片（非绑定本人）。' } };
    }
    const binding = this.store.getFeishuBindingByIdentity(
      existing.appId,
      existing.tenantKey,
      existing.openId,
    );
    if (!binding || binding.principalId !== existing.principalId) {
      return { toast: { type: 'error', content: '飞书绑定关系已失效，请重新绑定。' } };
    }
    if (existing.status === 'expired' || existing.expiresAt <= this.store.nowMs()) {
      if (existing.status === 'pending') this.store.purgeExpiredDisambiguateMessages();
      return { toast: { type: 'warning', content: '这张卡片已过期，请到 Pier 里处理' } };
    }
    if (existing.status !== 'pending') {
      return { toast: { type: 'info', content: '已经处理过了，不用重复点击' } };
    }

    // Validate option/form input BEFORE claiming so malformed input doesn't consume the action.
    let prepared: PreparedAction;

    try {
      if (existing.kind === 'approval') {
        const approval = existing.payload.approval as NotifyApprovalDetail;
        const safety = evaluateApprovalCardSafety(approval);
        const allowedChoices = (existing.payload.allowedChoices as Decision[] | undefined) ?? [];
        const decision = optionIndex !== undefined ? allowedChoices[optionIndex] : undefined;
        if (decision !== 'accept' && decision !== 'decline') {
          return { toast: { type: 'error', content: '这个选项无效' } };
        }
        if (decision === 'accept' && (!safety.hasDescription || safety.descriptionTruncated)) {
          return {
            toast: {
              type: 'error',
              content: '说明不完整，暂不支持一键批准，请到 Pier 查看后再操作',
            },
          };
        }
        prepared = {
          kind: 'approval',
          decision,
          key: approval.key,
          summary: decision === 'accept' ? '批准' : '拒绝',
        };
      } else if (existing.kind === 'question') {
        const pending = existing.payload.pending as PendingQuestion;
        const built = buildQuestionResponseFromCallback(
          pending,
          optionIndex,
          event.action?.form_value,
        );
        prepared = {
          kind: 'question',
          response: built.response,
          summary: built.summary,
        };
      } else if (existing.kind === 'escalation') {
        const escalation = existing.payload.escalation as NotifyEscalationDetail;
        const optText = optionIndex !== undefined ? escalation.options?.[optionIndex] : undefined;
        if (optionIndex === undefined || typeof optText !== 'string') {
          return { toast: { type: 'error', content: '这个选项无效' } };
        }
        prepared = {
          kind: 'escalation',
          escalation,
          optionIndex,
          optionText: scrubSensitiveTokens(optText),
          summary: scrubSensitiveTokens(optText),
        };
      } else {
        const picker = existing.kind === 'session_picker';
        const form = event.action?.form_value;
        const token =
          typeof form?.session_idx === 'string' && /^s:(0|[1-9]\d*)$/.exec(form.session_idx);
        const index = picker ? (token ? Number(token[1]) : undefined) : optionIndex;
        const items = (
          picker ? existing.payload.sessions : existing.payload.candidates
        ) as StoredFeishuSessionSnapshotItem[];
        if (index === undefined || !items[index]) {
          return { toast: { type: 'error', content: '请先选一个对话' } };
        }
        const message = picker ? form?.message : existing.payload.message;
        if (typeof message !== 'string' || !message.trim()) {
          return { toast: { type: 'error', content: '请输入要发送的内容' } };
        }
        prepared = {
          kind: 'send',
          optionIndex: index,
          sessionId: items[index].sessionId,
          message,
          summary: cleanSessionTitle(items[index].title).slice(0, 40),
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '参数无效';
      return { toast: { type: 'error', content: msg } };
    }

    const requestId = randomUUID();
    const claim = this.store.claimFeishuAction(actionId, {
      requestId,
      ...(prepared.kind === 'send' ? { sessionId: prepared.sessionId } : {}),
      selectedIndex: prepared.kind === 'send' ? prepared.optionIndex : optionIndex,
      selectedValue: prepared.summary,
    });
    if (!claim.claimed) {
      if (claim.reason === 'expired') {
        return { toast: { type: 'warning', content: '这张卡片已过期，请到 Pier 里处理' } };
      }
      return { toast: { type: 'info', content: '已经处理过了，不用重复点击' } };
    }

    const title = actionCardTitle(existing.kind);
    const transport = this.getActiveTransport();
    this.trackBackground(
      this.executeClaimedAction({
        action: claim.action,
        binding,
        transport,
        requestId,
        messageId,
        title,
        prepared,
      }),
    );

    return {
      toast: { type: 'info', content: '已提交，处理中…' },
      card: {
        type: 'raw',
        data: buildActionStatusCard({
          title,
          sessionId: prepared.kind === 'send' ? '' : existing.sessionId,
          status: 'processing',
          detail:
            prepared.kind === 'send'
              ? `正在发给 **${prepared.summary}**…`
              : `已选择：**${prepared.summary}**\n处理中…`,
        }),
      },
    };
  }

  private async executeClaimedAction(input: {
    action: StoredFeishuAction;
    binding: StoredFeishuBinding;
    transport?: FeishuTransport;
    requestId: string;
    messageId: string;
    title: string;
    prepared: PreparedAction;
  }): Promise<void> {
    const { action, binding, transport, requestId, messageId, title, prepared } = input;
    const subject = normalizeBackgroundSubject(
      this.store.getPrincipalSubject(binding.principalId) ?? binding.subject,
    );
    let status: 'succeeded' | 'failed' = 'succeeded';
    let cardStatus: 'succeeded' | 'uncertain' | 'failed' = 'succeeded';
    let detail = '';

    try {
      if (prepared.kind === 'send') {
        await this.sendSessionMessage(subject, prepared.sessionId, prepared.message, requestId);
        detail = `已发给 **${prepared.summary}**`;
      } else if (prepared.kind === 'approval') {
        await this.host.requestAs(subject, {
          origin: 'human',
          method: 'POST',
          url: '/api/sessions/' + encodeURIComponent(action.sessionId) + '/approvals/decision',
          payload: {
            key: prepared.key,
            decision: prepared.decision,
            requestId,
          },
        });
        detail = `已选择：**${prepared.summary}**`;
      } else if (prepared.kind === 'question') {
        await this.host.requestAs(subject, {
          origin: 'human',
          method: 'POST',
          url: '/api/sessions/' + encodeURIComponent(action.sessionId) + '/questions/answer',
          payload: {
            ...prepared.response,
            requestId,
          },
        });
        detail = `已提交回答：**${prepared.summary}**`;
      } else {
        const res = await this.host.requestAs<{
          delegation?: {
            escalation?: {
              resolution?: string;
              resolvedTarget?: 'child' | 'supervisor';
              resolvedOptionIndex?: number;
              resolvedRequestId?: string;
            };
          };
          duplicate?: boolean;
        }>(subject, {
          origin: 'human',
          method: 'POST',
          url:
            '/api/matters/delegations/' +
            encodeURIComponent(prepared.escalation.delegationId) +
            '/resolve',
          payload: {
            requestId,
            escalationRevision: prepared.escalation.escalationRevision,
            optionIndex: prepared.optionIndex,
            target: 'child',
          },
        });
        const settled = res?.delegation?.escalation;
        const settledByOther = Boolean(
          (settled?.resolvedRequestId && settled.resolvedRequestId !== requestId) ||
          (settled?.resolvedTarget && settled.resolvedTarget !== 'child') ||
          (typeof settled?.resolvedOptionIndex === 'number' &&
            settled.resolvedOptionIndex !== prepared.optionIndex) ||
          (res?.duplicate && settled?.resolution && settled.resolution !== prepared.optionText),
        );
        if (settledByOther) {
          const targetLabel = settled?.resolvedTarget === 'supervisor' ? '主控' : '子任务';
          const actualOption =
            settled?.resolution?.trim() ||
            (typeof settled?.resolvedOptionIndex === 'number'
              ? prepared.escalation.options[settled.resolvedOptionIndex]
              : undefined);
          detail = actualOption
            ? `已由其他方式拍板并通知${targetLabel}：**${actualOption}**`
            : `已由其他方式拍板并通知${targetLabel}`;
        } else {
          detail = `已拍板：**${prepared.optionText}**`;
        }
      }
    } catch (err) {
      status = 'failed';
      cardStatus = isUncertainDeliveryError(err) ? 'uncertain' : 'failed';
      // A downstream error may quote the submitted message. Only retain its HTTP status/code in logs.
      const httpStatus = err instanceof PierError ? err.status : undefined;
      const errorCode = err instanceof PierError ? err.code : undefined;
      detail = formatDeliveryErrorText(err, prepared.kind === 'send' ? 'send' : 'action');
      this.host.log('warn', 'pier.notify.feishu.action_failed', {
        actionId: action.actionId,
        kind: action.kind,
        requestId,
        httpStatus,
        ...(errorCode && { errorCode }),
      });
    }

    this.store.settleFeishuAction(action.actionId, status, detail);
    if (messageId && transport && this.isCurrentBinding(binding, transport)) {
      try {
        await transport.patchCard(
          messageId,
          buildActionStatusCard({
            title,
            sessionId: prepared.kind === 'send' ? '' : action.sessionId,
            status: cardStatus,
            detail,
          }),
        );
      } catch (err) {
        this.host.log('warn', 'pier.notify.feishu.patch_card_failed', {
          actionId: action.actionId,
          code: extractFeishuErrorCode(err),
        });
      }
    }
  }

  private acknowledgeSession(
    transport: FeishuTransport,
    binding: StoredFeishuBinding,
    messageId: string,
    sessionId: string,
    source:
      | { category: 'reply'; rootId: string; threadId?: string }
      | { category: 'dispatch' }
      | { category: 'direct'; title: string },
  ): Promise<void> {
    const { principalId, appId, tenantKey, openId } = binding;
    const anchorKey = { principalId, appId, tenantKey, openId, sessionId };
    return this.inSessionThread({ principalId, appId, sessionId }, async () => {
      if (!this.isCurrentBinding(binding, transport)) return;
      const { category } = source;
      const existingAnchor = this.store.getFeishuSessionAnchor(anchorKey);
      const fallbackRootId = category === 'reply' ? source.rootId : messageId;
      const fallbackThreadId = category === 'reply' ? source.threadId : undefined;
      const targetRootId = existingAnchor?.rootMessageId ?? fallbackRootId;
      const targetThreadId = existingAnchor?.threadId ?? fallbackThreadId;

      let text: string;
      if (category === 'direct') {
        const cleanTitle = cleanSessionTitle(source.title).slice(0, 40);
        const sent = `已发给「${cleanTitle}」`;
        text = existingAnchor ? sent : sent + '，后续回复会汇总在这个话题里';
      } else if (category === 'reply') {
        text = '已转达';
      } else {
        text = '已开始新任务，在这个话题里回复就能继续聊';
      }

      let activeRootId = targetRootId;
      let activeThreadId = targetThreadId;
      let ack: FeishuSentMessage | undefined;

      // The native send has succeeded. Persist the inbound mapping and initial anchor before
      // awaiting Feishu's reply so a Hub restart mid-ack never splits later cards into a new thread.
      if (category === 'reply') {
        this.store.recordFeishuThread({
          principalId,
          sessionId,
          category,
          messageId,
          rootId: source.rootId,
          threadId: source.threadId,
        });
      } else if (!existingAnchor) {
        this.store.recordFeishuThread({
          principalId,
          sessionId,
          category,
          messageId,
          rootId: messageId,
        });
      }
      if (!existingAnchor) {
        this.store.upsertFeishuSessionAnchor({
          ...anchorKey,
          rootMessageId: activeRootId,
          threadId: activeThreadId,
        });
      }

      try {
        ack = await transport.replyText(activeRootId, text, { replyInThread: true });
      } catch (err) {
        const code = extractFeishuErrorCode(err);
        if (
          existingAnchor &&
          code !== undefined &&
          FEISHU_STALE_ANCHOR_ERROR_CODES.has(code) &&
          fallbackRootId !== existingAnchor.rootMessageId
        ) {
          if (!this.isCurrentBinding(binding, transport)) return;
          this.store.deleteFeishuSessionAnchor(anchorKey);
          activeRootId = fallbackRootId;
          activeThreadId = fallbackThreadId;
          if (category !== 'reply') {
            this.store.recordFeishuThread({
              principalId,
              sessionId,
              category,
              messageId,
              rootId: activeRootId,
            });
          }
          this.store.upsertFeishuSessionAnchor({
            ...anchorKey,
            rootMessageId: activeRootId,
            threadId: activeThreadId,
          });
          const fallbackText =
            category === 'direct'
              ? `已发给「${cleanSessionTitle(source.title).slice(0, 40)}」，后续回复会汇总在这个话题里`
              : text;
          ack = await this.safeReplyText(transport, activeRootId, fallbackText, {
            replyInThread: true,
          });
        } else {
          this.host.log('warn', 'pier.notify.feishu.reply_failed', {
            messageId: activeRootId,
            code,
          });
        }
      }

      if (!this.isCurrentBinding(binding, transport)) return;
      const resolvedThreadId = ack?.threadId || activeThreadId;
      if (resolvedThreadId && resolvedThreadId !== activeThreadId) {
        this.store.upsertFeishuSessionAnchor({
          ...anchorKey,
          rootMessageId: activeRootId,
          threadId: resolvedThreadId,
        });
      }
      if (
        (category === 'reply' && activeRootId === source.rootId) ||
        (category !== 'reply' && activeRootId === messageId)
      ) {
        if (resolvedThreadId && resolvedThreadId !== fallbackThreadId) {
          this.store.recordFeishuThread({
            principalId,
            sessionId,
            category,
            messageId,
            rootId: activeRootId,
            threadId: resolvedThreadId,
          });
        }
      }
      if (ack?.messageId) {
        this.store.recordFeishuThread({
          principalId,
          sessionId,
          category,
          messageId: ack.messageId,
          rootId: activeRootId,
          threadId: resolvedThreadId,
        });
      }
    });
  }

  private async handleSessionCommand(
    cmd: FeishuSlashCommand,
    transport: FeishuTransport,
    binding: StoredFeishuBinding,
    subject: PluginSubject,
    messageId: string,
  ): Promise<void> {
    const reply = (text: string) => this.safeReplyText(transport, messageId, text);
    if (cmd.kind === 'help') {
      await reply(
        [
          '/s [关键词] 查看当前进行中的对话',
          '/to <编号或关键词> <消息> 发消息给指定对话（关键词不含空格）',
          '/<编号> <消息> 按最近一次 /s 的编号快捷发送',
          '在任意对话的话题里直接回复，就能继续聊',
        ].join('\n'),
      );
      return;
    }
    if (cmd.kind === 'usage') {
      await reply(
        '这样用：/to 1 请继续、/1 请继续，或 /to 关键词 请继续（关键词不含空格；带空格的标题请先发 /s 后按编号发送）',
      );
      return;
    }

    const { principalId, appId, tenantKey, openId } = binding;
    const identity = { principalId, appId, tenantKey, openId };
    if (cmd.kind === 'list') {
      await this.inSessionList(principalId, async () => {
        if (!this.isCurrentBinding(binding, transport)) return;
        const active = await listActiveSessionsForFeishu(this.host, subject, { query: cmd.query });
        if (!this.isCurrentBinding(binding, transport)) return;
        const sessions = active.map(toSanitizedSnapshotItem);
        if (!sessions.length) {
          await reply('没找到进行中的对话');
          return;
        }
        const { actionId } = this.store.createFeishuAction({
          ...identity,
          kind: 'session_picker',
          sessionId: sessions[0].sessionId,
          payload: { sessions },
        });
        try {
          await transport.sendCard(
            openId,
            buildSessionPickerCard({ actionId, sessions, query: cmd.query }),
          );
        } catch (err) {
          this.store.discardFeishuAction(actionId);
          throw err;
        }
        // Only a delivered list for the still-active binding and transport can update numbered shortcuts.
        if (!this.isCurrentBinding(binding, transport)) return;
        this.store.saveFeishuSessionSnapshot(principalId, sessions);
      });
      return;
    }

    const target = isNumericSessionTarget(cmd.target)
      ? await this.inSessionList(principalId, async () => {
          if (!this.isCurrentBinding(binding, transport)) return undefined;
          return resolveNumericSessionTarget(
            this.store.getFeishuSessionSnapshot(principalId),
            cmd.target,
          );
        })
      : await findFeishuSessionByKeyword(this.host, subject, cmd.target);
    if (!target || !this.isCurrentBinding(binding, transport)) return;
    switch (target.kind) {
      case 'invalid_index':
        await reply('编号要从 1 开始，先发 /s 看看当前列表');
        return;
      case 'snapshot_missing':
        await reply('列表已过期，先发 /s 刷新一下再按编号发送');
        return;
      case 'index_out_of_range':
        await reply(`编号超出范围了（当前是 1–${target.max}），发 /s 可重新查看`);
        return;
      case 'not_found':
        await reply('没找到相关对话，发 /s 看看当前列表');
        return;
      case 'ambiguous': {
        const { candidates } = target;
        const { actionId } = this.store.createFeishuAction({
          ...identity,
          kind: 'session_disambiguate',
          sessionId: candidates[0].sessionId,
          payload: { candidates, message: cmd.message },
        });
        try {
          await transport.sendCard(
            openId,
            buildSessionDisambiguateCard({
              actionId,
              keyword: cmd.target,
              messagePreview: cmd.message,
              candidates,
            }),
          );
        } catch (err) {
          this.store.discardFeishuAction(actionId);
          throw err;
        }
        return;
      }
      case 'matched':
        try {
          await this.sendSessionMessage(subject, target.item.sessionId, cmd.message);
        } catch (err) {
          this.host.log('warn', 'pier.notify.feishu.command_failed', {
            messageId,
            kind: cmd.kind,
            httpStatus: err instanceof PierError ? err.status : undefined,
            errorCode: err instanceof PierError ? err.code : undefined,
            code: extractFeishuErrorCode(err),
          });
          if (!this.isCurrentBinding(binding, transport)) return;
          await reply(formatDeliveryErrorText(err, 'send'));
          return;
        }
        await this.acknowledgeSession(transport, binding, messageId, target.item.sessionId, {
          category: 'direct',
          title: target.item.title,
        });
    }
  }

  async handleInboundMessage(event: FeishuInboundMessageEvent): Promise<void> {
    const senderType = event.sender?.sender_type;
    if (senderType && senderType !== 'user') return;
    const message = event.message;
    if (message?.chat_type && message.chat_type !== 'p2p') return;
    const messageId = message?.message_id?.trim() ?? '';
    const openId = event.sender?.sender_id?.open_id?.trim() ?? '';
    if (!messageId || !openId) return;
    if (!this.store.tryClaimInboundMessage(messageId)) return;

    const appId =
      event.app_id?.trim() ||
      this.activeCredentials?.appId ||
      this.resolveCredentials()?.appId ||
      '';
    const tenantKey = event.tenant_key?.trim() || event.sender?.tenant_key?.trim() || 'default';
    const transport = this.getActiveTransport();
    if (!transport) return;

    if (message?.message_type !== 'text') {
      await this.safeReplyText(
        transport,
        messageId,
        '目前只支持文字消息（手机上可以用飞书语音转文字）。',
      );
      return;
    }
    const text = parseInboundText(message.content);
    if (!text) return;

    // 1. Check one-time pair code binding first.
    const pairMatch = PAIR_CODE_PATTERN.exec(text);
    if (pairMatch) {
      const code = pairMatch[1]!;
      const redeemed = this.store.redeemFeishuPairCode(code, {
        appId,
        tenantKey,
        openId,
      });
      if (redeemed.ok) {
        await this.safeReplyText(
          transport,
          messageId,
          '绑定成功！以后这里的通知和回复都会直接连通你的 AI Pier。',
        );
      } else {
        const reasonText =
          redeemed.reason === 'expired'
            ? '配对码已过期，请在 AI Pier 设置页重新生成。'
            : redeemed.reason === 'used'
              ? '这个配对码已经用过了，请重新生成。'
              : '配对码无效，请核对后重试。';
        await this.safeReplyText(transport, messageId, reasonText);
      }
      return;
    }

    // 2. Require active binding.
    const binding = this.store.getFeishuBindingByIdentity(appId, tenantKey, openId);
    if (!binding) {
      await this.safeReplyText(
        transport,
        messageId,
        '还没绑定 AI Pier，请先在 Pier 设置 → Notify 里生成配对码发给我。',
      );
      return;
    }
    const subject = normalizeBackgroundSubject(
      this.store.getPrincipalSubject(binding.principalId) ?? binding.subject,
    );

    // 3. Thread reply -> strictly continue original session; never silently create a new session.
    const rootId = message.root_id?.trim();
    const parentId = message.parent_id?.trim();
    const threadId = message.thread_id?.trim();
    if (rootId || parentId || threadId) {
      const thread = this.store.resolveFeishuThread({ rootId, parentId, threadId });
      if (!thread) {
        await this.safeReplyText(
          transport,
          messageId,
          '这条消息没有关联的对话，无法继续（不会自动新建）。',
        );
        return;
      }
      if (thread.principalId !== binding.principalId) {
        await this.safeReplyText(transport, messageId, '无权给这个对话发消息。');
        return;
      }
      const existingAnchor = this.store.getFeishuSessionAnchor({
        principalId: binding.principalId,
        appId: binding.appId,
        tenantKey: binding.tenantKey,
        openId: binding.openId,
        sessionId: thread.sessionId,
      });
      const replyRootId = thread.rootId || rootId || thread.messageId;
      try {
        await this.sendSessionMessage(subject, thread.sessionId, text);
      } catch (err) {
        this.host.log('warn', 'pier.notify.feishu.reply_send_failed', {
          sessionId: thread.sessionId,
          httpStatus: err instanceof PierError ? err.status : undefined,
          errorCode: err instanceof PierError ? err.code : undefined,
        });
        if (!this.isCurrentBinding(binding, transport)) return;
        await this.safeReplyText(
          transport,
          existingAnchor?.rootMessageId || replyRootId,
          formatDeliveryErrorText(err, 'send'),
          { replyInThread: true },
        );
        return;
      }
      await this.acknowledgeSession(transport, binding, messageId, thread.sessionId, {
        category: 'reply',
        rootId: replyRootId,
        threadId: threadId || thread.threadId,
      });
      return;
    }

    // Only top-level DMs can select a different session.
    const command = parseFeishuSlashCommand(text);
    if (command) {
      try {
        await this.handleSessionCommand(command, transport, binding, subject, messageId);
      } catch (err) {
        this.host.log('warn', 'pier.notify.feishu.command_failed', {
          messageId,
          kind: command.kind,
          httpStatus: err instanceof PierError ? err.status : undefined,
          errorCode: err instanceof PierError ? err.code : undefined,
          code: extractFeishuErrorCode(err),
        });
        if (!this.isCurrentBinding(binding, transport)) return;
        await this.safeReplyText(transport, messageId, formatDeliveryErrorText(err, 'command'));
      }
      return;
    }

    // 4. Direct message text dispatch to configured default target.
    const target = binding.defaultTarget;
    if (!target) {
      await this.safeReplyText(
        transport,
        messageId,
        '还没设置默认任务目标，请先在 Pier 设置 → Notify 里配置，或发 /s 选择已有对话。',
      );
      return;
    }

    let createdSessionId = '';
    try {
      if (target.mode === 'matter') {
        const res = await this.host.requestAs<{
          delegation?: { childSessionId?: string };
          receipt?: Receipt;
        }>(subject, {
          origin: 'human',
          method: 'POST',
          url: '/api/matters/dispatch',
          payload: {
            matterId: target.matterId,
            ...(target.supervisorSessionId && { supervisorSessionId: target.supervisorSessionId }),
            ...(target.deviceId && { deviceId: target.deviceId }),
            ...(target.agent && { agent: target.agent }),
            ...(target.cwd && { cwd: target.cwd }),
            text,
            goal: text.slice(0, 120),
            ...(target.pierMcp && { pierMcp: target.pierMcp }),
            requestId: randomUUID(),
          },
        });
        createdSessionId = res.delegation?.childSessionId || res.receipt?.sessionId || '';
      } else {
        const receipt = await this.host.requestAs<Receipt>(subject, {
          origin: 'human',
          method: 'POST',
          url: '/api/workspace/sessions',
          payload: {
            deviceId: target.deviceId,
            agent: target.agent,
            cwd: target.cwd,
            text,
            pierMcp: target.pierMcp ?? 'read',
            requestId: randomUUID(),
          },
        });
        createdSessionId = receipt.sessionId || '';
      }
    } catch (err) {
      if (!this.isCurrentBinding(binding, transport)) return;
      await this.safeReplyText(transport, messageId, formatDeliveryErrorText(err, 'dispatch'));
      return;
    }

    if (createdSessionId) {
      await this.acknowledgeSession(transport, binding, messageId, createdSessionId, {
        category: 'dispatch',
      });
    } else {
      await this.safeReplyText(transport, messageId, '已开始新任务');
    }
  }
}
