import { useId, useState, type KeyboardEvent } from 'react';
import { matterLimits } from '../model.ts';
import { Icon } from './Icon.tsx';

interface EscalationCustomReplyProps {
  isEn: boolean;
  busy: boolean;
  /** Read-only / unsupported hosts still render the input but cannot submit. */
  disabled: boolean;
  variant: 'primary' | 'inline';
  onSubmit: (text: string) => void;
}

export function EscalationCustomReply({
  isEn,
  busy,
  disabled,
  variant,
  onSubmit,
}: EscalationCustomReplyProps) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const inputId = useId();
  const maxChars = matterLimits.escalationCustomReplyChars;
  const trimmed = text.trim();
  const tooLong = trimmed.length > maxChars;
  const cannotSubmit = disabled || busy || trimmed.length === 0 || tooLong;

  const submit = () => {
    const value = text.trim();
    if (!value) {
      setError(isEn ? 'Please enter a decision first.' : '请先填写拍板意见。');
      return;
    }
    if (value.length > maxChars) {
      setError(
        isEn
          ? `Decision must be at most ${maxChars} characters.`
          : `拍板意见不能超过 ${maxChars} 字。`,
      );
      return;
    }
    setError('');
    onSubmit(value);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      if (!cannotSubmit) submit();
    }
  };

  if (variant === 'inline') {
    return (
      <div
        className="matter-esc-custom matter-esc-custom--inline"
        data-testid="escalation-custom-box"
        data-variant="inline"
      >
        <label className="matter-esc-custom-label" htmlFor={inputId}>
          {isEn ? 'Or write a custom decision' : '或填写自定义拍板意见'}
        </label>
        <div className="matter-esc-custom-inline-row">
          <input
            id={inputId}
            data-testid="escalation-custom-input"
            className="matter-esc-custom-input"
            type="text"
            value={text}
            maxLength={maxChars}
            disabled={disabled || busy}
            placeholder={isEn ? 'Type your own decision…' : '输入自定义拍板意见…'}
            aria-label={isEn ? 'Custom decision text' : '自定义拍板意见'}
            onChange={(event) => {
              setText(event.target.value);
              if (error) setError('');
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !cannotSubmit) {
                event.preventDefault();
                submit();
              }
            }}
          />
          <button
            type="button"
            className="matter-esc-btn matter-esc-custom-submit"
            data-testid="escalation-custom-submit"
            disabled={cannotSubmit}
            onClick={submit}
            title={
              isEn
                ? 'Send this custom decision and resume the delegation'
                : '发送自定义拍板意见并恢复托管'
            }
          >
            {busy ? (
              isEn ? (
                'Sending…'
              ) : (
                '发送中…'
              )
            ) : (
              <>
                <Icon name="send" size={12} />
                <span>{isEn ? 'Send' : '发送'}</span>
              </>
            )}
          </button>
        </div>
        {error && (
          <p className="matter-esc-custom-error" role="alert" data-testid="escalation-custom-error">
            {error}
          </p>
        )}
      </div>
    );
  }

  return (
    <div
      className="matter-esc-custom matter-esc-custom--primary"
      data-testid="escalation-custom-box"
      data-variant="primary"
    >
      <label className="matter-esc-custom-label" htmlFor={inputId}>
        {isEn ? 'Write your decision' : '填写你的拍板意见'}
      </label>
      <textarea
        id={inputId}
        data-testid="escalation-custom-input"
        className="matter-esc-custom-textarea"
        rows={3}
        value={text}
        maxLength={maxChars}
        disabled={disabled || busy}
        placeholder={
          isEn
            ? 'Describe the decision yourself — the child session will receive it and resume…'
            : '没有合适的方案？直接写下你的拍板决定，子会话将收到并继续托管…'
        }
        aria-label={isEn ? 'Custom decision text' : '自定义拍板意见'}
        onChange={(event) => {
          setText(event.target.value);
          if (error) setError('');
        }}
        onKeyDown={onKeyDown}
      />
      <div className="matter-esc-custom-foot">
        <span className={'matter-esc-custom-hint' + (tooLong ? ' is-error' : '')}>
          {isEn
            ? `Send & resume · Ctrl/⌘+Enter · ${trimmed.length}/${maxChars}`
            : `发送并恢复托管 · Ctrl/⌘+Enter · ${trimmed.length}/${maxChars}`}
        </span>
        <button
          type="button"
          className="matter-esc-btn is-primary matter-esc-custom-submit"
          data-testid="escalation-custom-submit"
          disabled={cannotSubmit}
          onClick={submit}
        >
          <Icon name="send" size={13} />
          <span>
            {busy
              ? isEn
                ? 'Sending…'
                : '发送中…'
              : isEn
                ? 'Send Decision & Resume'
                : '发送拍板并恢复托管'}
          </span>
        </button>
      </div>
      {error && (
        <p className="matter-esc-custom-error" role="alert" data-testid="escalation-custom-error">
          {error}
        </p>
      )}
    </div>
  );
}
