import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { CardHost } from '../../src/flow/CardHost.tsx';
import { RichText } from '../../src/flow/RichText.tsx';
import { MessageFlow, RunningBar } from '../../src/index.ts';
const client = {
  async image() {
    throw new Error('No image requested');
  },
  async html(session: string, key: string) {
    if (session !== 'fixture-session' || key !== 'fixture-key')
      throw new Error('Unexpected resource');
    document.documentElement.dataset.loads = String(
      Number(document.documentElement.dataset.loads || 0) + 1,
    );
    return '<p>可视化已绘制</p>';
  },
};
const form = {
  title: '任务信息',
  fallback: '填写后提交',
  sections: [
    {
      items: [
        { type: 'field', kind: 'text', name: 'task', label: '任务名' },
        {
          type: 'field',
          kind: 'choice',
          name: 'level',
          label: '优先级',
          choices: [
            { value: 'normal', title: '普通' },
            { value: 'high', title: '高' },
          ],
        },
        {
          type: 'button',
          title: '提交任务',
          action: { id: 'send', reply: '安排任务', submit: true, confirm: '提交这些信息？' },
        },
        {
          type: 'button',
          title: '打开知识库',
          action: { id: 'open-kb', open: 'persona://kb/docs' },
        },
      ],
    },
  ],
};
const html = {
  title: '交互说明',
  fallback: '说明文字',
  sections: [
    {
      items: [
        {
          type: 'html',
          key: 'widget',
          title: '交互页面',
          html: `<button id="b" onclick="document.getElementById('counter').textContent='已选择';persona.reply('继续讨论')">选择</button><p id="counter">未选择</p>`,
        },
      ],
    },
  ],
};
const markdown = (...cards: unknown[]) =>
  cards.map((c) => '```persona-view\n' + JSON.stringify(c) + '\n```').join('\n\n');
function App() {
  const [calls, setCalls] = useState<string[]>([]);
  return (
    <main data-pier-ui>
      <CardHost
        onReply={(r) => {
          setCalls((c) => [...c, r.protocolText]);
        }}
        onOpen={() => {}}
        canOpen={(t) => t.kind === 'web'}
      >
        <RichText messageId="native-message" text={markdown(form, html)} />
      </CardHost>
      <aside aria-label="状态栏示例">
        <RunningBar
          activity={{ state: 'waiting-input' }}
          trailing={<button type="button">宿主控件</button>}
        />
        <RunningBar
          activity={{ state: 'running' }}
          turns={[
            {
              id: 'active-turn',
              status: 'running',
              startedAt: new Date(Date.now() - 60000).toISOString(),
            },
          ]}
        />
        <RunningBar activity={{ state: 'idle' }} />
      </aside>
      <section aria-label="历史回放">
        <MessageFlow
          sessionId="replay"
          messages={[
            { id: 'readonly', role: 'assistant', text: markdown(form) },
            {
              id: 'history-action',
              role: 'user',
              text: '已安排\n<persona-action view="readonly/0" action="send">{"values":{"task":"历史值","level":"high"}}</persona-action>',
            },
          ]}
        />
      </section>
      <output data-testid="calls">{calls.join('\n')}</output>
      <div style={{ height: '150vh' }} />
      <section aria-label="原生资源">
        <MessageFlow
          sessionId="fixture-session"
          client={client}
          messages={[
            {
              id: 'native-viz',
              role: 'assistant',
              phase: 'final_answer',
              text: '',
              presentation: {
                kind: 'visualization',
                htmlKey: 'fixture-key',
                mode: 'wide',
                title: '可视化示例',
              },
            },
          ]}
        />
      </section>
      <div style={{ height: '120vh' }} />
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
