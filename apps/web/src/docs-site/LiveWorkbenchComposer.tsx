import type { UiLocale } from '../i18n.tsx';
import {
  BUILTIN_RULE_OPTIONS,
  type BuiltinRuleOption,
  type LiveSimStage,
  type MatterKey,
  type OnboardingStage,
  type OverlayStage4Option,
  type StageStepDef,
} from './live-workbench-data.ts';
import { canSubmitCurrentStage } from './live-workbench-sim-state.ts';

export interface LiveWorkbenchComposerProps {
  readonly locale: UiLocale;
  readonly isEn: boolean;
  readonly onboardingStage: OnboardingStage;
  readonly activeMatterId: MatterKey;
  readonly stage: LiveSimStage;
  readonly hasMatterB: boolean;
  readonly activeRule: BuiltinRuleOption;
  readonly stage4Step: StageStepDef;
  readonly stage4OverlayOptions: readonly OverlayStage4Option[];
  readonly composerValue: string;
  readonly actionPending: boolean;
  readonly onDraftChange: (value: string) => void;
  readonly onSend: () => void;
  readonly onApplyRuleSteer: (rule: BuiltinRuleOption, midRun: boolean) => void;
  readonly onJumpStage: (stage: OnboardingStage) => void;
  readonly onRetryAnotherRule: () => void;
  readonly onRunStage4Overlay: (option: OverlayStage4Option) => void;
  readonly onJumpQuickStart: () => void;
  readonly onResetAll: () => void;
}

export function LiveWorkbenchComposer({
  locale,
  isEn,
  onboardingStage,
  activeMatterId,
  stage,
  hasMatterB,
  activeRule,
  stage4Step,
  stage4OverlayOptions,
  composerValue,
  actionPending,
  onDraftChange,
  onSend,
  onApplyRuleSteer,
  onJumpStage,
  onRetryAnotherRule,
  onRunStage4Overlay,
  onJumpQuickStart,
  onResetAll,
}: LiveWorkbenchComposerProps) {
  const canSend = canSubmitCurrentStage(actionPending, activeMatterId, stage);
  const showStage2RuleChips =
    activeMatterId === 'matter_a' &&
    onboardingStage >= 2 &&
    (stage === 's2_running' || stage === 's2_done');
  const showStage4OverlayChips = onboardingStage === 4 && stage4OverlayOptions.length > 0;

  return (
    <div className="lw-composer-dock" data-testid="lw-composer-dock">
      {onboardingStage === 1 && stage === 's1_done' && (
        <div className="lw-preset-bar" data-testid="lw-stage1-next-hint">
          <span className="lw-preset-label">
            {isEn
              ? 'Task getting bigger? Click "Send ↵" to upgrade this thread into a Matter + Lead →'
              : '活变大了？直接点下方「发送 ↵」，1 句话把普通会话原地升格成事项 + 主控 →'}
          </span>
        </div>
      )}

      {showStage2RuleChips && (
        <div className="lw-preset-bar" data-testid="lw-rule-chips">
          <span className="lw-preset-label">
            {stage === 's2_running'
              ? isEn
                ? 'Steer mid-run — write a rule into this Matter memory:'
                : '运行中随时插话写记忆（仅写入当前事项）：'
              : isEn
                ? 'Click a chip to write live memory, or open a 2nd Matter:'
                : '试试插话写记忆（下轮真生效），或直接再开第 2 个独立事项：'}
          </span>
          <div className="lw-chip-list">
            {BUILTIN_RULE_OPTIONS.map((rule) => (
              <button
                key={rule.id}
                type="button"
                className={'lw-rule-chip' + (rule.id === activeRule.id ? ' is-selected' : '')}
                data-testid={`lw-rule-chip-${rule.id}`}
                disabled={actionPending}
                onClick={() => onApplyRuleSteer(rule, stage === 's2_running')}
              >
                {rule.chipHint && <span className="lw-rule-hint">{rule.chipHint[locale]}</span>}
                <span>{rule.chipLabel[locale]}</span>
              </button>
            ))}
            {!hasMatterB && (
              <button
                type="button"
                className="lw-rule-chip is-next-stage"
                data-testid="lw-open-matter-b-chip"
                onClick={() => onJumpStage(3)}
              >
                <span>{isEn ? '+ Start a 2nd unrelated Matter' : '+ 再开一个完全不同的事项'}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {activeMatterId === 'matter_a' && stage === 's2_memory_saved' && (
        <div className="lw-preset-bar" data-testid="lw-round2-hint">
          <span className="lw-preset-label">
            {isEn
              ? 'Saved to Starlight Gateway memory — click "Send ↵" to see it obeyed on the next run:'
              : '已写入本事项专属记忆 — 点「发送 ↵」亲眼看下一轮真的按新记忆执行：'}
          </span>
        </div>
      )}

      {showStage4OverlayChips && (
        <div className="lw-preset-bar" data-testid="lw-stage4-overlay-chips">
          <span className="lw-preset-label">
            {isEn
              ? 'Simulate channel bridge straight into different Matter leads:'
              : '一键模拟直通不同事项主控（点下方任意芯片立即触发）：'}
          </span>
          <div className="lw-chip-list">
            {stage4OverlayOptions.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className="lw-rule-chip is-overlay"
                data-testid={`lw-overlay-chip-${opt.id}`}
                disabled={actionPending}
                onClick={() => onRunStage4Overlay(opt)}
              >
                {opt.chipHint && <span className="lw-rule-hint">{opt.chipHint[locale]}</span>}
                <span>{opt.chipLabel[locale]}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {activeMatterId === 'matter_a' && stage === 's2_rule_done' ? (
        <div className="lw-finish-bar" data-testid="lw-stage2-done-bar">
          <span className="lw-finish-copy">
            {isEn
              ? 'Memory applied! Now open a 2nd Matter to verify strict isolation.'
              : '新记忆真生效了！顺手再开第 2 个不同事项，验证记忆零串味：'}
          </span>
          <div className="lw-finish-actions">
            <button
              type="button"
              className="btn btn-primary lw-finish-btn"
              data-testid="lw-next-stage-3"
              onClick={() => onJumpStage(3)}
            >
              {isEn ? '+ Open 2nd Matter →' : '+ 再开一个完全不同的事项 →'}
            </button>
            <button
              type="button"
              className="btn lw-finish-btn"
              data-testid="lw-try-another-rule"
              onClick={onRetryAnotherRule}
            >
              {isEn ? 'Try other rule ↺' : '再试另一条记忆 ↺'}
            </button>
          </div>
        </div>
      ) : activeMatterId === 'matter_b' && stage === 's3_done' ? (
        <div className="lw-finish-bar" data-testid="lw-stage3-done-bar">
          <span className="lw-finish-copy">
            {isEn
              ? 'Two Matters, zero cross-talk. Ready to add a 2nd machine?'
              : '双事项各自独立记忆零串味。下一步接入多设备联合：'}
          </span>
          <div className="lw-finish-actions">
            <button
              type="button"
              className="btn btn-primary lw-finish-btn"
              data-testid="lw-next-stage-4"
              onClick={() => onJumpStage(4)}
            >
              {`${stage4Step.numeral} ${stage4Step.label[locale]} →`}
            </button>
          </div>
        </div>
      ) : onboardingStage === 4 && stage === 's4_done' ? (
        <div className="lw-finish-bar" data-testid="lw-finish-bar">
          <span className="lw-finish-copy">
            {isEn
              ? 'Zero lock-in — switch back to your original CLI anytime.'
              : '全链路零入侵，装上 1 分钟就能在自己机器上直接用'}
          </span>
          <div className="lw-finish-actions">
            <button
              type="button"
              className="btn btn-primary lw-finish-btn"
              data-testid="lw-finish-install"
              onClick={onJumpQuickStart}
            >
              {isEn ? '1-Min Install ↓' : '1 分钟本机安装 ↓'}
            </button>
            <button
              type="button"
              className="btn lw-finish-btn"
              data-testid="lw-replay-all"
              onClick={onResetAll}
            >
              {isEn ? 'Replay ↺' : '从第 1 阶重来 ↺'}
            </button>
          </div>
        </div>
      ) : (
        <form
          className="lw-input-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSend) onSend();
          }}
        >
          <input
            type="text"
            className="lw-input"
            data-testid="lw-composer-input"
            aria-label={isEn ? 'Message input' : '发送消息'}
            value={composerValue}
            readOnly={!canSend}
            placeholder={isEn ? 'Running…' : '正在推进中，可直接点上方芯片操作…'}
            onChange={(e) => onDraftChange(e.target.value)}
          />
          <button
            type="submit"
            className={'lw-send-btn' + (canSend ? ' is-ready' : '')}
            data-testid="lw-send-btn"
            disabled={!canSend}
          >
            <span>{isEn ? 'Send ↵' : '发送 ↵'}</span>
          </button>
        </form>
      )}
    </div>
  );
}
