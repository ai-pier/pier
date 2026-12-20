import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { createApp, h } from 'vue';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PierClient } from '@ai-pier/sdk';
import {
  MessageFlow as ReactFlow,
  RunningBar as ReactBar,
  WorkDisclosure as ReactWork,
  type MessageFlowProps,
} from '@ai-pier/react';
import {
  MessageFlow as VueFlow,
  RunningBar as VueBar,
  WorkDisclosure as VueWork,
  type RunningBarProps,
} from '@ai-pier/vue';
import { RunningBar as WebBar } from '../src/RunningBar.tsx';
import { LocaleProvider } from '../src/i18n.tsx';
import '../src/app.css';

const params = new URLSearchParams(location.search);
const language = params.get('locale');
const locale = language === 'en' || language === 'zh' ? language : undefined;
const now = Date.now();
const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();
const running = { state: 'running', since: ago(17) } as const;
const turns = [{ id: 'turn', status: 'running', startedAt: ago(75) }] as const;
const rows: Record<string, RunningBarProps> = {
  work: { activity: running },
  turn: { activity: running, turns },
  focus: {
    activity: { ...running, focus: { text: '检查 API · inspect', since: ago(5) } },
    turns,
    awaitingReply: { since: now - 9000 },
  },
  reply: { activity: running, turns, awaitingReply: { since: now - 9000 } },
  approval: { activity: { state: 'waiting-approval' }, turns, awaitingReply: {} },
  input: { activity: { state: 'waiting-input', since: ago(3780) } },
  long: { activity: { state: 'running', since: ago(90120) } },
  wait: {
    activity: {
      ...running,
      waiting: [
        { kind: 'task', id: 'build', since: ago(3780) },
        { kind: 'timer', label: '计时 · Timer', since: ago(90120) },
      ],
    },
  },
};

const done = { id: 'done', live: false, duration: 3780000 };
const live = { id: 'live', live: true, start: now - 90120000 };
const sections: MessageFlowProps = {
  sessionId: 'sections',
  turns: [{ id: 'history', status: 'completed' }],
  messages: [
    {
      id: 'first',
      turnId: 'history',
      role: 'tool',
      text: '',
      at: ago(94000),
      completedAt: ago(90220),
      presentation: { kind: 'tool', name: 'build', status: 'completed' },
    },
    {
      id: 'update',
      turnId: 'history',
      role: 'assistant',
      text: '✓',
      phase: 'commentary',
      at: ago(90200),
    },
    {
      id: 'second',
      turnId: 'history',
      role: 'tool',
      text: '',
      at: ago(90150),
      completedAt: ago(30),
      presentation: { kind: 'tool', name: 'check', status: 'completed' },
    },
  ],
};

const client = new PierClient();
const cache = new QueryClient();
const web = createRoot(document.getElementById('web')!);
function webView(ready: boolean) {
  return (
    <LocaleProvider initialLocale={locale}>
      <QueryClientProvider client={cache}>
        {ready &&
          Object.entries(rows).map(([key, props]) => (
            <WebBar
              key={key}
              client={client}
              stale={params.has('stale')}
              questionOpen={params.has('question')}
              awaitingReply={props.awaitingReply}
              detail={{
                session: {
                  id: 'sample',
                  nativeId: 'sample',
                  agent: 'synthetic',
                  activity: props.activity,
                  title: 'Sample',
                  cwd: '/',
                  updatedAt: ago(0),
                },
                messages: [],
                turns: props.turns?.slice(),
                interruptibleTurnId: key === 'turn' ? 'turn' : undefined,
                access: { mode: 'reply' },
                acceptsImages: false,
              }}
            />
          ))}
      </QueryClientProvider>
    </LocaleProvider>
  );
}

// The host can embed all three bars in a document with a different language.
flushSync(() => web.render(webView(false)));
document.documentElement.lang = params.get('doc') ?? '';
web.render(webView(true));
const publicRows = {
  ...rows,
  pending: { activity: { state: 'idle' }, pendingSince: now - 3000 },
} satisfies Record<string, RunningBarProps>;
createRoot(document.getElementById('react')!).render(
  <>
    {Object.entries(publicRows).map(([key, props]) => (
      <ReactBar key={key} {...props} locale={locale} />
    ))}
    <ReactWork {...done} />
    <ReactWork {...live} />
    <ReactFlow {...sections} />
  </>,
);
createApp({
  render: () => [
    ...Object.entries(publicRows).map(([key, props]) => h(VueBar, { key, ...props, locale })),
    h(VueWork, done),
    h(VueWork, live),
    h(VueFlow, sections),
  ],
}).mount('#vue');
