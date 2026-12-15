import { Fragment, type ReactNode } from 'react';
import type { Message } from '@ai-pier/core';
import type { WorkEntry } from '@ai-pier/core/timeline';
import { Disclosure, StepChevron, StepIcon } from './flow/Steps.tsx';

interface WorkStepsProps {
  entries: readonly WorkEntry[];
  lastId?: string;
  live: boolean;
  renderStep: (message: Message, active: boolean) => ReactNode;
}

/** Render an ordered trace, sharing command grouping across host applications. */
export function WorkSteps({ entries, lastId, live, renderStep }: WorkStepsProps) {
  const render = (message: Message) => (
    <Fragment key={message.id}>{renderStep(message, live && message.id === lastId)}</Fragment>
  );

  return (
    <>
      {entries.map((entry) => {
        if (entry.kind === 'step') return render(entry.message);
        const label = entry.actions
          .slice(0, 3)
          .map((action) => {
            if (action.kind === 'command') return '运行 ' + action.count + ' 条命令';
            if (action.kind === 'read') return '读取 ' + action.count + ' 个文件';
            if (action.kind === 'edit') return '编辑 ' + action.count + ' 个文件';
            return action.name + ' ' + action.count + ' 次';
          })
          .join(' · ');
        return (
          <Disclosure
            key={entry.messages[0].id}
            label={
              <>
                <StepIcon name={entry.actions[0].kind} size={14} />
                <span className="flow-action-heading">{label}</span>
                <StepChevron />
              </>
            }
            className="flow-command-run"
            defaultOpen={!live || entry.messages.at(-1)?.id !== lastId}
          >
            {entry.messages.map(render)}
          </Disclosure>
        );
      })}
    </>
  );
}
