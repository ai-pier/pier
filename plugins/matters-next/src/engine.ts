import { randomUUID } from 'node:crypto';
import { historyLimits, PierError, type Detail, type PierEvent, type Receipt } from '@ai-pier/core';
import type { HumanSendLifecycleEvent, PierPluginServerHost } from '@ai-pier/core/plugin';
import type { Delegation, Review } from './model.ts';
import { MattersStore, type DelegationInput } from './store.ts';

function invalidate(d: Delegation) {
  d.reviewRev++;
  d.pendingCallback = false;
  delete d.callbackRequestId;
  delete d.callbackKind;
  if (d.status === 'reviewing') d.status = 'active';
}
function intervene(
  d: Delegation,
  reason: string,
  options?: string[],
  remainingBlocking?: Review['findings'],
) {
  invalidate(d);
  d.status = 'needs-human';
  d.escalation = { reason, options, remainingBlocking };
}
function schedule(d: Delegation, kind: 'review' | 'revise') {
  d.pendingCallback = true;
  d.callbackKind = kind;
  d.callbackRequestId = randomUUID();
}
function closed(d: Delegation) {
  return d.status === 'completed' || d.status === 'cancelled';
}
function idle(detail: Detail) {
  return (
    detail.session.activity.state === 'idle' &&
    !detail.queuedMessages?.length &&
    !detail.turns?.some((t) => t.status === 'running') &&
    !detail.steerableTurnId &&
    !detail.queueableTurnId &&
    !detail.interruptibleTurnId
  );
}
function lastResult(detail: Detail) {
  const turn = detail.turns?.at(-1);
  if (turn && turn.status !== 'completed') return;
  const message = detail.messages.findLast(
    (m) =>
      m.role === 'assistant' &&
      !m.provisional &&
      !m.presentation &&
      m.phase !== 'commentary' &&
      (!turn || !m.turnId || m.turnId === turn.id),
  );
  if (!message && !turn) return;
  return { id: turn?.id ?? message?.turnId ?? message!.id, summary: message?.text.slice(0, 500) };
}
function terminalFailedTurnIndex(input: DelegationInput, detail: Detail): number | undefined {
  const queued = input.delivery === 'queue' || !!input.queuedId;
  const source =
    input.clientMessageId &&
    detail.messages.find(
      (m) => m.role === 'user' && m.sourceMessageId === input.clientMessageId && !m.provisional,
    );
  if (queued && !source) return undefined;
  const turnId = queued ? source && source.turnId : input.turnId || (source && source.turnId);
  if (!turnId || !detail.turns?.length) return undefined;
  const idx = detail.turns.findIndex((t) => t.id === turnId);
  if (idx === -1) return undefined;
  const status = detail.turns[idx].status;
  return status === 'failed' || status === 'interrupted' ? idx : undefined;
}
function consumed(input: DelegationInput, detail: Detail) {
  const queued = input.delivery === 'queue' || !!input.queuedId;
  const source =
    input.clientMessageId &&
    detail.messages.find(
      (m) => m.role === 'user' && m.sourceMessageId === input.clientMessageId && !m.provisional,
    );
  if (queued && !source) return false;
  const turnId = queued ? source && source.turnId : input.turnId || (source && source.turnId);
  if (!turnId) return false;
  const turn = detail.turns?.find((t) => t.id === turnId);
  return turn
    ? turn.status === 'completed'
    : detail.messages.some(
        (m) =>
          m.role === 'assistant' &&
          m.turnId === turnId &&
          !m.provisional &&
          m.phase !== 'commentary',
      );
}
function blockingList(review?: Review) {
  return (
    review?.findings
      ?.filter((f) => f.level === 'blocking')
      .map((f, i) =>
        [
          String(i + 1) + '. ' + f.title,
          f.location,
          '触发路径 ' + f.triggerPath,
          '修复要求 ' + f.fix,
        ]
          .filter(Boolean)
          .join('\n'),
      )
      .join('\n') ?? ''
  );
}
function stale(): never {
  throw new PierError('review_stale', '产出或托管状态已变化，请重新核对最新轮次。', 409);
}

export class DelegationEngine {
  private readonly store: MattersStore;
  private readonly host: PierPluginServerHost;
  private readonly sending = new Set<string>();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private stopped = false;
  constructor(store: MattersStore, host: PierPluginServerHost) {
    this.store = store;
    this.host = host;
  }
  close() {
    this.stopped = true;
    for (const timer of this.retries.values()) clearTimeout(timer);
  }
  private save(d: Delegation) {
    this.store.save(d);
    this.host.notifyWorkspaceChange();
    return d;
  }
  private observe(id: string, completedTurnId?: string) {
    void this.reconcile(id, { completedTurnId }).catch((error) => {
      this.host.log('warn', 'Cannot reconcile delegation', {
        id,
        code: error instanceof PierError ? error.code : 'read_failed',
      });
    });
  }
  private observeParent(d: Delegation) {
    const parent = this.store.forChild(d.supervisorSessionId);
    if (parent) this.observe(parent.id);
  }

  // Creation and resume have already committed. A read error must not invite a second launch.
  async refresh(id: string) {
    const before = this.store.getDelegation(id);
    if (!before) return;
    try {
      await this.reconcile(id);
    } catch (error) {
      if (this.stopped) return;
      const d = this.store.getDelegation(id);
      if (!d) return;
      if (d.reviewRev !== before.reviewRev || closed(d) || d.status !== 'active') throw error;
      intervene(d, '无法读取已绑定的子会话，请核对后恢复。');
      this.save(d);
    }
  }

  handleHumanSend(event: HumanSendLifecycleEvent, recovering = false) {
    const { sessionId, requestId } = event;
    const changed = this.store.transaction(() => {
      const d = this.store.forChild(sessionId);
      if (!d) return;
      const prev = this.store.inputs(d.id).find((i) => i.requestId === requestId);
      if (
        prev &&
        (event.phase === 'dispatching' ? prev.state !== 'failed' : prev.state !== 'dispatching')
      )
        return;
      if (event.phase === 'dispatching') {
        this.store.putInput(d.id, {
          requestId,
          state: 'dispatching',
          delivery: event.delivery ?? 'start',
          textPreview: event.textPreview.slice(0, 300),
        });
        if (d.status === 'reviewing') invalidate(d);
      } else if (event.phase === 'delivered') {
        this.delivered(
          d,
          requestId,
          event.receipt,
          event.delivery ?? prev?.delivery,
          prev?.textPreview,
        );
      } else {
        if (!prev) return;
        const unknown = event.deliveryUnknown || event.code === 'delivery_unknown';
        this.store.putInput(d.id, { ...prev, state: unknown ? 'unknown' : 'failed' });
        if (unknown) intervene(d, '投递结果未知，请核对原生会话后恢复托管。');
      }
      return this.save(d);
    });
    if (changed && !recovering && event.phase !== 'dispatching') this.observe(changed.id);
  }
  private delivered(
    d: Delegation,
    requestId: string,
    receipt: Receipt,
    delivery: DelegationInput['delivery'] = 'start',
    textPreview?: string,
  ) {
    const { turnId, queuedId, clientMessageId } = receipt;
    this.store.putInput(d.id, {
      requestId,
      state: 'delivered',
      turnId,
      queuedId,
      clientMessageId,
      delivery,
      textPreview,
    });
    d.inputRev++;
    invalidate(d);
    if (receipt.turnStatus === 'failed') intervene(d, '原生执行失败。');
  }

  handleEvent(event: PierEvent) {
    const state =
      event.type === 'turn.started'
        ? 'running'
        : event.type === 'turn.completed'
          ? 'idle'
          : event.type === 'turn.failed'
            ? 'failed'
            : event.type === 'turn.interrupted'
              ? 'interrupted'
              : event.activity?.state;
    if (!state && event.type !== 'transcript.changed' && event.type !== 'message.completed') return;
    const d = this.store.forChild(event.sessionId);
    if (d) {
      if (state) {
        d.lastChildActivity = state;
        if (d.status !== 'paused-by-human' && d.status !== 'needs-human') {
          if (state === 'running' || state === 'waiting-approval') {
            if (d.status === 'reviewing') invalidate(d);
            d.status = state === 'running' ? 'active' : 'waiting-approval';
          } else if (state === 'failed' || state === 'interrupted' || state === 'waiting-input') {
            intervene(d, '子会话需要处理，状态 ' + state);
          }
        }
        this.save(d);
      }
      if (state === 'idle' || !state)
        this.observe(d.id, event.type === 'turn.completed' ? event.turnId : undefined);
    }
    if (state === 'idle') {
      for (const pending of this.store.listDelegations(true)) {
        if (pending.pendingCallback && this.target(pending) === event.sessionId)
          void this.flush(pending.id);
      }
    }
  }

  // Read from the owning runtime without holding SQLite across an await, then fence the snapshot.
  private async reconcile(
    id: string,
    { cold, completedTurnId }: { cold?: boolean; completedTurnId?: string } = {},
  ) {
    const start = this.store.requireDelegation(id);
    if (
      closed(start) ||
      start.status === 'needs-human' ||
      (start.pendingCallback && start.callbackKind === 'revise')
    )
      return;
    const detail = await this.host.readSession(start.childSessionId, historyLimits.maxTurns);
    if (this.stopped) return;
    const wake = this.store.transaction(() => {
      const d = this.store.getDelegation(id);
      if (
        !d ||
        d.reviewRev !== start.reviewRev ||
        d.inputRev !== start.inputRev ||
        d.lastChildActivity !== start.lastChildActivity ||
        closed(d) ||
        d.status === 'needs-human'
      )
        return;
      const state = detail.session.activity.state;
      const paused = d.status === 'paused-by-human';
      d.lastChildActivity = state;
      const inputs = this.store.inputs(id);
      // Keep proof as each turn completes, before it can rotate out of the history window.
      for (const input of inputs) {
        if (input.state === 'delivered' && consumed(input, detail)) {
          input.state = 'consumed';
          this.store.putInput(id, input);
        }
      }
      if (!idle(detail)) {
        if (!paused) {
          if (d.status === 'reviewing') invalidate(d);
          if (['failed', 'interrupted', 'waiting-input'].includes(state))
            intervene(d, '子会话需要处理，状态 ' + state);
          else d.status = state === 'waiting-approval' ? 'waiting-approval' : 'active';
        }
        this.save(d);
        return;
      }
      if (d.status === 'waiting-approval') d.status = 'active';
      if (inputs.some((i) => i.state === 'dispatching')) return;
      const result = lastResult(detail);
      if (completedTurnId && result && detail.turns?.length && completedTurnId !== result.id)
        return;
      const resultIdx =
        result && detail.turns?.length ? detail.turns.findIndex((t) => t.id === result.id) : -1;
      if (result && resultIdx >= 0) {
        for (const input of inputs) {
          if (input.state !== 'delivered') continue;
          const failedIdx = terminalFailedTurnIndex(input, detail);
          if (failedIdx !== undefined && resultIdx > failedIdx) {
            input.state = 'acknowledged';
            this.store.putInput(id, input);
          }
        }
      }
      const outstanding = inputs.filter((i) => i.state === 'delivered');
      if (outstanding.length) {
        if (
          !paused &&
          ((detail.session.agent === 'agy' && (cold || completedTurnId)) ||
            outstanding.some((i) =>
              i.delivery === 'queue' ? !i.clientMessageId : !i.turnId && !i.clientMessageId,
            ))
        ) {
          intervene(d, '无法确认原生轮次或排队输入的消费情况。');
          this.save(d);
        }
        return;
      }
      if (!result) return;
      if (result.id !== d.resultTurnId || d.resultRev !== d.inputRev) {
        if (d.status === 'reviewing') invalidate(d);
        d.resultRev = d.inputRev;
        d.resultTurnId = result.id;
        d.lastSummary = result.summary;
      }
      const hasUnreviewedOutput =
        d.resultRev > d.reviewedResultRev ||
        Boolean(d.resultTurnId && d.resultTurnId !== d.reviewedResultTurnId);
      if (
        !paused &&
        d.status === 'active' &&
        hasUnreviewedOutput &&
        !this.store.hasChildren(d.childSessionId)
      ) {
        d.status = 'reviewing';
        d.reviewRev++;
        schedule(d, 'review');
      }
      this.save(d);
      return d.pendingCallback;
    });
    if (wake) await this.flush(id);
  }

  async reviewDelegation(id: string, r: Review) {
    const before = this.store.requireDelegation(id);
    if (before.status !== 'reviewing' || r.reviewRev !== before.reviewRev) stale();
    const detail = await this.host.readSession(before.childSessionId, historyLimits.maxTurns);
    const d = this.store.transaction(() => {
      const d = this.store.requireDelegation(id);
      if (
        d.status !== 'reviewing' ||
        r.reviewRev !== d.reviewRev ||
        d.resultRev !== d.inputRev ||
        (r.callerSessionId !== undefined && r.callerSessionId !== d.supervisorSessionId) ||
        this.store.getBinding(d.supervisorSessionId)?.role !== 'coordinator' ||
        this.store
          .inputs(id)
          .some((i) => !['consumed', 'failed', 'acknowledged'].includes(i.state)) ||
        d.lastChildActivity !== 'idle' ||
        !idle(detail) ||
        lastResult(detail)?.id !== d.resultTurnId ||
        this.store.hasChildren(d.childSessionId)
      )
        stale();
      const blocking = r.findings?.filter((f) => f.level === 'blocking') ?? [];
      if (
        blocking.some((f) => !f.title.trim() || !f.triggerPath.trim() || !f.fix.trim()) ||
        (r.decision === 'accept' && blocking.length) ||
        (r.decision === 'revise' && !blocking.length)
      )
        throw new PierError(
          'invalid_review_findings',
          '打回必须包含完整的阻断项、触发路径和修复要求。仅剩建议时请验收通过。',
        );
      this.store.addReview(id, r);
      d.reviewedResultRev = d.resultRev;
      d.reviewedResultTurnId = d.resultTurnId;
      d.lastSummary = r.summary;
      if (r.decision === 'accept') {
        invalidate(d);
        d.status = 'completed';
        this.store.clearInputs(id);
      } else if (r.decision === 'escalate' || d.autoRounds >= d.maxAutoRounds) {
        const reason = r.decision === 'revise' ? '已达到自动返工上限。' + r.summary : r.summary;
        intervene(d, reason, r.options, blocking);
      } else {
        invalidate(d);
        schedule(d, 'revise');
      }
      return this.save(d);
    });
    if (d.pendingCallback) await this.flush(id);
    if (closed(d)) this.observeParent(d);
    return this.store.requireDelegation(id);
  }

  change(
    id: string,
    action: 'takeover' | 'cancel' | 'escalate' | 'resume',
    input?: { reason: string; options?: string[]; callerSessionId?: string },
  ) {
    const d = this.store.requireDelegation(id);
    if (closed(d)) throw new PierError('delegation_closed', '托管已结束。', 409);
    if (action === 'escalate') {
      if (d.status !== 'active' && d.status !== 'waiting-approval') stale();
      if (
        input?.callerSessionId &&
        ![d.childSessionId, d.supervisorSessionId].includes(input.callerSessionId)
      )
        stale();
      intervene(d, input!.reason, input!.options);
    } else {
      invalidate(d);
      if (action === 'resume') {
        if (!['paused-by-human', 'needs-human'].includes(d.status))
          throw new PierError('invalid_state', '当前托管未暂停。', 409);
        d.autoRounds = 0;
        d.status = 'active';
        delete d.escalation;
        for (const input of this.store.inputs(id)) {
          if (input.state === 'unknown')
            this.store.putInput(id, { ...input, state: 'acknowledged' });
        }
      } else {
        d.status = action === 'cancel' ? 'cancelled' : 'paused-by-human';
        if (action === 'cancel') this.store.clearInputs(id);
      }
    }
    this.save(d);
    if (closed(d)) this.observeParent(d);
    return d;
  }

  private target(d: Delegation) {
    return d.callbackKind === 'revise' ? d.childSessionId : d.supervisorSessionId;
  }
  private message(d: Delegation) {
    const review = this.store.reviews(d.id).at(-1);
    const list = blockingList(review);
    if (d.callbackKind === 'revise')
      return [review?.revisionMessage, review?.summary, '请修复以下必改项并提供验证结果。', list]
        .filter(Boolean)
        .join('\n');
    return [
      '<pier-matter-events>',
      'delegationId=' + d.id + ' childSessionId=' + d.childSessionId + ' reviewRev=' + d.reviewRev,
      'supervisorSessionId=' + d.supervisorSessionId,
      '目标 ' + d.goal,
      d.acceptanceCriteria,
      d.lastSummary,
      ...this.store
        .inputs(d.id)
        .filter((i) => i.textPreview && i.state === 'consumed')
        .map((i) => '用户补充 ' + i.textPreview),
      list && '优先核对上轮必改项\n' + list,
      '请独立核对最新子会话产出，用 matter_delegate 携 reviewRev 显式提交 accept、revise 或 escalate。仅阻断项可以打回，风格偏好留作建议。',
      '</pier-matter-events>',
    ]
      .filter(Boolean)
      .join('\n');
  }
  private acknowledge(d: Delegation, receipt: Receipt) {
    d.pendingCallback = false;
    if (d.callbackKind === 'revise') {
      d.autoRounds++;
      this.delivered(d, d.callbackRequestId!, receipt);
    } else if (receipt.turnStatus === 'failed') intervene(d, '主控验收回调执行失败。');
    this.save(d);
  }
  private async flush(id: string, attempt = 0) {
    if (this.stopped) return;
    const before = this.store.getDelegation(id);
    if (!before) return;
    const requestId = before.callbackRequestId;
    if (
      !before.pendingCallback ||
      !requestId ||
      this.sending.has(requestId) ||
      this.retries.has(requestId)
    )
      return;
    this.sending.add(requestId);
    const current = () => {
      if (this.stopped) return;
      // The user may have undone this delegation during a native read, delivery or retry.
      const d = this.store.getDelegation(id);
      return d?.pendingCallback && d.callbackRequestId === requestId ? d : undefined;
    };
    try {
      const target = this.target(before);
      const detail = await this.host.readSession(target, 1);
      const d = current();
      if (!d) return;
      if (!idle(detail)) {
        if (['failed', 'interrupted', 'unknown'].includes(detail.session.activity.state)) {
          intervene(d, '目标会话状态异常，请核对。');
          this.save(d);
        }
        return;
      }
      const receipt = await this.host.sendSystemMessage(target, this.message(d), requestId);
      const fresh = current();
      if (fresh) {
        this.store.transaction(() => this.acknowledge(fresh, receipt));
        if (d.callbackKind === 'revise') this.observe(id);
      }
    } catch (error) {
      const d = current();
      if (!d) return;
      if (error instanceof PierError && error.code === 'send_in_progress' && attempt < 5) {
        const timer = setTimeout(
          () => {
            this.retries.delete(requestId);
            if (!this.stopped && current()) void this.flush(id, attempt + 1);
          },
          250 * 2 ** attempt,
        );
        timer.unref();
        this.retries.set(requestId, timer);
      } else {
        intervene(
          d,
          '回调失败，请核对操作 ' +
            requestId +
            ' (' +
            (error instanceof PierError ? error.code : 'unknown') +
            ')',
        );
        this.save(d);
      }
    } finally {
      this.sending.delete(requestId);
    }
  }
  private async recoverOne(id: string) {
    for (const i of this.store.inputs(id).filter((i) => i.state === 'dispatching')) {
      const d = this.store.requireDelegation(id);
      const op = await this.host.readOperation(i.requestId);
      if (this.stopped) return;
      const common = { sessionId: d.childSessionId, requestId: i.requestId };
      if (op?.sessionId === d.childSessionId && op.state === 'completed' && op.receipt)
        this.handleHumanSend(
          {
            ...common,
            phase: 'delivered',
            receipt: op.receipt,
            delivery: i.delivery,
          },
          true,
        );
      else
        this.handleHumanSend(
          {
            ...common,
            phase: 'failed',
            code: op?.error?.code ?? 'unknown',
            deliveryUnknown: op?.state !== 'failed',
          },
          true,
        );
    }
    const d = this.store.requireDelegation(id);
    const requestId = d.callbackRequestId;
    if (requestId) {
      const target = this.target(d);
      const op = await this.host.readOperation(requestId);
      await this.host.readSession(target, 1);
      if (this.stopped) return;
      const fresh = this.store.requireDelegation(id);
      if (fresh.callbackRequestId !== requestId) return;
      if (op?.sessionId === target && op.state === 'completed' && op.receipt) {
        if (fresh.pendingCallback)
          this.store.transaction(() => this.acknowledge(fresh, op.receipt!));
      } else if (!op && fresh.pendingCallback) {
        if (fresh.callbackKind === 'revise') await this.flush(id);
      } else if (fresh.pendingCallback || op) {
        intervene(fresh, '无法确认回调是否送达，请核对操作 ' + requestId);
        this.save(fresh);
        return;
      }
    }
    await this.reconcile(id, { cold: true });
  }
  async recover() {
    for (const d of this.store.listDelegations(true)) {
      if (this.stopped) return;
      try {
        await this.recoverOne(d.id);
      } catch {
        if (this.stopped) return;
        const fresh = this.store.requireDelegation(d.id);
        if (
          !closed(fresh) &&
          fresh.status !== 'paused-by-human' &&
          fresh.status !== 'needs-human'
        ) {
          intervene(fresh, '启动时无法核对原生状态，请人工确认。');
          this.save(fresh);
        }
      }
    }
  }
}
