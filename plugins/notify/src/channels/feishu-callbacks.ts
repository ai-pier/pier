import { randomUUID } from 'node:crypto';
import type { Decision, PendingQuestion, QuestionResponse, Receipt } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  normalizeBackgroundSubject,
  type NotifyApprovalDetail,
  type NotifyEscalationDetail,
} from '../model.ts';
import type { NotifyStore, StoredFeishuAction, StoredFeishuBinding } from '../store.ts';
import {
  buildActionStatusCard,
  evaluateApprovalCardSafety,
  scrubSensitiveTokens,
} from './feishu-cards.ts';
import type {
  FeishuCredentials,
  FeishuCardActionEvent,
  FeishuCardCallbackResponse,
  FeishuInboundMessageEvent,
  FeishuTransport,
} from './feishu-transport.ts';
import {
  actionCardTitle,
  parseInboundText,
  buildQuestionResponseFromCallback,
} from './feishu-callback-payload.ts';

const PAIR_CODE_PATTERN = /^(?:\/pair\s+)?(PIER-[A-Z0-9]{4}-[A-Z0-9]{4})$/i;

export abstract class FeishuCallbacks {
  protected abstract readonly host: PierPluginServerHost;
  protected abstract readonly store: NotifyStore;
  protected abstract trackBackground(task: Promise<void>): void;
  protected abstract getActiveTransport(): FeishuTransport | undefined;
  abstract resolveCredentials(): FeishuCredentials | undefined;
  protected transport?: FeishuTransport;
  protected activeCredentials?: FeishuCredentials;

  private async safeReplyText(
    transport: FeishuTransport,
    messageId: string,
    text: string,
  ): Promise<{ messageId?: string } | undefined> {
    try {
      return await transport.replyText(messageId, text);
    } catch (err) {
      this.host.log('warn', 'pier.notify.feishu.reply_failed', {
        messageId,
        error: err instanceof Error ? err.message : String(err),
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

    // Validate option/form input BEFORE claiming so malformed input doesn't consume the action.
    let prepared:
      | {
          kind: 'approval';
          decision: Decision;
          key: string;
          summary: string;
        }
      | {
          kind: 'question';
          response: QuestionResponse;
          summary: string;
        }
      | {
          kind: 'escalation';
          escalation: NotifyEscalationDetail;
          optionIndex: number;
          optionText: string;
          summary: string;
        };

    try {
      if (existing.kind === 'approval') {
        const approval = existing.payload.approval as NotifyApprovalDetail;
        const safety = evaluateApprovalCardSafety(approval);
        const allowedChoices = (existing.payload.allowedChoices as Decision[] | undefined) ?? [];
        const decision = optionIndex !== undefined ? allowedChoices[optionIndex] : undefined;
        if (decision !== 'accept' && decision !== 'decline') {
          return { toast: { type: 'error', content: '无效的审批选项。' } };
        }
        if (decision === 'accept' && (!safety.hasDescription || safety.descriptionTruncated)) {
          return {
            toast: {
              type: 'error',
              content: '审批依据不完整或已截断，禁止一键批准，请在 Pier Web 核实后操作。',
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
      } else {
        const escalation = existing.payload.escalation as NotifyEscalationDetail;
        const optText = optionIndex !== undefined ? escalation.options?.[optionIndex] : undefined;
        if (optionIndex === undefined || typeof optText !== 'string') {
          return { toast: { type: 'error', content: '无效的拍板选项索引。' } };
        }
        prepared = {
          kind: 'escalation',
          escalation,
          optionIndex,
          optionText: scrubSensitiveTokens(optText),
          summary: scrubSensitiveTokens(optText),
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '操作参数无效。';
      return { toast: { type: 'error', content: msg } };
    }

    const requestId = randomUUID();
    const claim = this.store.claimFeishuAction(actionId, {
      requestId,
      selectedIndex: optionIndex,
      selectedValue: prepared.summary,
    });
    if (!claim.claimed) {
      if (claim.reason === 'expired') {
        return { toast: { type: 'warning', content: '该通知卡片已过期，请在 Pier Web 中处理。' } };
      }
      return { toast: { type: 'info', content: '该操作已提交或已被处理，请勿重复点击。' } };
    }

    const title = actionCardTitle(existing.kind);
    this.trackBackground(
      this.executeClaimedAction({
        action: claim.action,
        binding,
        requestId,
        messageId,
        title,
        prepared,
      }),
    );

    return {
      toast: { type: 'info', content: '已提交，正在处理…' },
      card: {
        type: 'raw',
        data: buildActionStatusCard({
          title,
          sessionId: existing.sessionId,
          status: 'processing',
          detail: `已提交选择：**${prepared.summary}**\n正在同步到原会话…`,
        }),
      },
    };
  }

  private async executeClaimedAction(input: {
    action: StoredFeishuAction;
    binding: StoredFeishuBinding;
    requestId: string;
    messageId: string;
    title: string;
    prepared:
      | { kind: 'approval'; decision: Decision; key: string; summary: string }
      | { kind: 'question'; response: QuestionResponse; summary: string }
      | {
          kind: 'escalation';
          escalation: NotifyEscalationDetail;
          optionIndex: number;
          optionText: string;
          summary: string;
        };
  }): Promise<void> {
    const { action, binding, requestId, messageId, title, prepared } = input;
    const subject = normalizeBackgroundSubject(
      this.store.getPrincipalSubject(binding.principalId) ?? binding.subject,
    );
    let status: 'succeeded' | 'failed' = 'succeeded';
    let detail = '';

    try {
      if (prepared.kind === 'approval') {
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
        detail = `已完成审批：**${prepared.summary}**`;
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
          const targetLabel = settled?.resolvedTarget === 'supervisor' ? '主控会话' : '子会话';
          const actualOption =
            settled?.resolution?.trim() ||
            (typeof settled?.resolvedOptionIndex === 'number'
              ? prepared.escalation.options[settled.resolvedOptionIndex]
              : undefined);
          detail = actualOption
            ? `该事项已由其他操作拍板并通知${targetLabel}：**${actualOption}**（本次点击未重复发送）`
            : `该事项已由其他操作拍板并通知${targetLabel}（本次点击未重复发送）`;
        } else {
          detail = `已拍板并通知子会话：**${prepared.optionText}**`;
        }
      }
    } catch (err) {
      status = 'failed';
      const msg = err instanceof Error ? err.message : String(err);
      detail = `执行失败（未自动重试）：${msg}`;
      this.host.log('warn', 'pier.notify.feishu.action_failed', {
        actionId: action.actionId,
        kind: action.kind,
        requestId,
        error: msg,
      });
    }

    this.store.settleFeishuAction(action.actionId, status, detail);
    if (messageId && this.transport) {
      try {
        await this.transport.patchCard(
          messageId,
          buildActionStatusCard({
            title,
            sessionId: action.sessionId,
            status,
            detail,
          }),
        );
      } catch (err) {
        this.host.log('warn', 'pier.notify.feishu.patch_card_failed', {
          actionId: action.actionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * Handle `im.message.receive_v1`:
   * - One-time pair code redemption (`PIER-XXXX-XXXX`);
   * - Thread reply continuation (`root_id` / `parent_id` -> mapped session with `origin: 'human'`;
   *   missing mapping explicitly errors and NEVER silently creates a new session);
   * - Direct message text dispatch to user's bound default session target or default matter.
   */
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
        '当前版本仅支持文字消息（手机端可直接使用飞书键盘语音转文字）。',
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
          '绑定成功！你的飞书账号已与 AI Pier 关联，后续通知卡片与话题追问均可直达原会话。',
        );
      } else {
        const reasonText =
          redeemed.reason === 'expired'
            ? '配对码已过期，请在 AI Pier 设置页重新生成。'
            : redeemed.reason === 'used'
              ? '该配对码已被使用，请重新生成。'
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
        '当前飞书账号尚未绑定 AI Pier。请先在 Pier 设置 → Notify 中生成配对码，并直接发送给我完成绑定。',
      );
      return;
    }
    const subject = normalizeBackgroundSubject(
      this.store.getPrincipalSubject(binding.principalId) ?? binding.subject,
    );

    // 3. Thread reply -> strictly continue original session; never silently create a new session.
    const rootId = message.root_id?.trim();
    const parentId = message.parent_id?.trim();
    if (rootId || parentId) {
      const thread = this.store.resolveFeishuThread({ rootId, parentId });
      if (!thread) {
        await this.safeReplyText(
          transport,
          messageId,
          '未找到该话题对应的 Pier 会话映射，无法续聊（系统不会自动新建会话）。',
        );
        return;
      }
      if (thread.principalId !== binding.principalId) {
        await this.safeReplyText(transport, messageId, '无权向该话题对应的会话发送消息。');
        return;
      }
      try {
        await this.host.requestAs<Receipt>(subject, {
          origin: 'human',
          method: 'POST',
          url: '/api/sessions/' + encodeURIComponent(thread.sessionId) + '/messages',
          payload: { text, requestId: randomUUID() },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.safeReplyText(transport, messageId, `发送至原会话失败：${msg}`);
        return;
      }
      // Decoupled from native send: persist thread mapping and attempt ack without falsely reporting failure.
      this.store.recordFeishuThread({
        messageId,
        rootId: rootId || thread.rootId || thread.messageId,
        principalId: binding.principalId,
        sessionId: thread.sessionId,
        category: 'reply',
      });
      const ack = await this.safeReplyText(
        transport,
        messageId,
        `已发送至原会话（${thread.sessionId}）。`,
      );
      if (ack?.messageId) {
        this.store.recordFeishuThread({
          messageId: ack.messageId,
          rootId: rootId || thread.rootId || thread.messageId,
          principalId: binding.principalId,
          sessionId: thread.sessionId,
          category: 'reply',
        });
      }
      return;
    }

    // 4. Direct message text dispatch to configured default target.
    const target = binding.defaultTarget;
    if (!target) {
      await this.safeReplyText(
        transport,
        messageId,
        '尚未配置默认派单目标。请在 AI Pier 设置 → Notify 中配置默认设备/引擎/目录或默认事项后再私聊派单。',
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
      const msg = err instanceof Error ? err.message : String(err);
      await this.safeReplyText(transport, messageId, `派单失败：${msg}`);
      return;
    }

    // Persist thread mapping BEFORE attempting Feishu ack so an ack network failure
    // never drops thread continuity or tricks the user into re-sending a duplicate task.
    if (createdSessionId) {
      this.store.recordFeishuThread({
        messageId,
        rootId: messageId,
        principalId: binding.principalId,
        sessionId: createdSessionId,
        category: 'dispatch',
      });
    }
    const ack = await this.safeReplyText(
      transport,
      messageId,
      createdSessionId
        ? `已为你创建会话（${createdSessionId}），直接在此话题下回复即可继续对话。`
        : '已派发任务。',
    );
    if (createdSessionId && ack?.messageId) {
      this.store.recordFeishuThread({
        messageId: ack.messageId,
        rootId: messageId,
        principalId: binding.principalId,
        sessionId: createdSessionId,
        category: 'dispatch',
      });
    }
  }
}
