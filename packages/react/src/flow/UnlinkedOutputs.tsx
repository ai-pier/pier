import type { LiveMessage } from '@ai-pier/core';
import { RichText } from './RichText.tsx';
import { SyncDisclosure } from './SyncDisclosure.tsx';

const outputTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });

export function UnlinkedOutputs({ outputs }: { outputs: readonly LiveMessage[] }) {
  const syncing = outputs.filter((output) => !output.streamInterrupted).length;
  const interrupted = outputs.length - syncing;
  const label = syncing ? `有 ${syncing} 条新回复正在同步` : `有 ${interrupted} 条回复已中断`;
  return (
    <SyncDisclosure
      label={syncing && interrupted ? `${label}，另有 ${interrupted} 条已中断` : label}
      syncing={syncing > 0}
      testId="unlinked-outputs"
    >
      {syncing > 0 && <p className="flow-sync-help">同步完成后，回复会自动合并到上方对话。</p>}
      {outputs.map((output) => {
        const time = Date.parse(output.at);
        return (
          <article key={output.id} className="flow-sync-item">
            <div className="flow-sync-meta">
              {Number.isFinite(time) && <time dateTime={output.at}>{outputTime.format(time)}</time>}
              {output.streamInterrupted && <span>输出已中断，以下为已收到的内容</span>}
            </div>
            <RichText messageId={output.id} text={output.text} />
          </article>
        );
      })}
    </SyncDisclosure>
  );
}
