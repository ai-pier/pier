import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { createApp, h } from 'vue';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PierClient } from '@ai-pier/sdk';
import { RunningBar as ReactBar } from '@ai-pier/react';
import { RunningBar as VueBar, type RunningBarProps } from '@ai-pier/vue';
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
  wait: { activity: { ...running, waiting: [{ kind: 'task' }] } },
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
  Object.entries(publicRows).map(([key, props]) => (
    <ReactBar key={key} {...props} locale={locale} />
  )),
);
createApp({
  render: () =>
    Object.entries(publicRows).map(([key, props]) => h(VueBar, { key, ...props, locale })),
}).mount('#vue');
