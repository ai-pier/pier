import '../src/design-system.css';
import '../src/app.css';
import '../src/workspace.css';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PierClient, PierClientError } from '@ai-pier/sdk';
import type { Detail, Operation } from '@ai-pier/core';
import { LocaleProvider } from '../src/i18n.tsx';
import { ConfirmDialogProvider } from '../src/ConfirmDialog.tsx';
import { Composer } from '../src/Composer.tsx';
import { NewSession } from '../src/NewSession.tsx';
import { useSubmissionPreviews } from '../src/useSessionSend.ts';
import { newSessionKey } from '../src/workspace/workspace-view-helpers.ts';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false, staleTime: Infinity },
    mutations: { retry: false },
  },
});

const client = new PierClient({ baseUrl: window.location.origin, token: 'test-token' });

const sessionId = 'sample.aaaaaaaaaaaaaaaaaaaaaaaa.attach-ui-1';

const detail: Detail = {
  session: {
    id: sessionId,
    nativeId: 'attach-ui-1',
    agent: 'sample',
    agentLabel: 'Sample',
    title: 'Attachment UI Test',
    cwd: '/tmp/pier-attach-ui',
    updatedAt: '2026-12-28T00:00:00.000Z',
    activity: { state: 'idle' },
  },
  access: { mode: 'reply' },
  acceptsImages: true,
  canConfigureReply: false,
  messages: [],
};

const emptyOperationOptions = (_sid: string, _rid: string) => ({
  queryKey: ['op', _sid, _rid] as const,
  retry: false as const,
  queryFn: async (): Promise<Operation> => {
    throw new PierClientError('operation_not_found', 'Operation not found', 404);
  },
});

const params = new URLSearchParams(window.location.search);
const view = params.get('view') ?? 'composer';
const theme = params.get('theme') ?? 'light';
const lang = params.get('lang');
const initialDeviceId = params.get('deviceId') ?? undefined;
const initialText = params.has('initialText') ? (params.get('initialText') ?? '') : undefined;
const seedNonce = Number(params.get('seedNonce') ?? '0') || 0;
if (lang === 'en' || lang === 'zh') {
  try {
    localStorage.setItem('ai-pier.locale', lang);
  } catch {
    /* ignore */
  }
}
document.documentElement.setAttribute('data-theme', theme);

function ComposerHost() {
  const { pending, photosInThread } = useSubmissionPreviews(detail);
  return (
    <>
      {pending.map((item) => (
        <div key={item.outgoing.requestId} data-testid="pending-submission">
          <span data-testid="pending-submission-text">{item.outgoing.text}</span>
          {item.cancelSend && (
            <button
              type="button"
              data-testid="cancel-pending-send"
              onClick={() => item.cancelSend?.()}
            >
              Cancel
            </button>
          )}
        </div>
      ))}
      <Composer
        id={sessionId}
        detail={detail}
        sessions={[detail.session]}
        client={client}
        editorMarkdown={false}
        stale={false}
        offline={false}
        operationOptions={emptyOperationOptions}
        photosInThread={photosInThread}
      />
    </>
  );
}

function NewSessionSwitchHost({ reuseInstance }: { reuseInstance: boolean }) {
  const [seededText, setSeededText] = useState<string | undefined>(undefined);
  const [nonce, setNonce] = useState(0);
  const mountKey = reuseInstance ? 'reused-instance' : newSessionKey(0, nonce, seededText);
  return (
    <>
      <div>
        <button
          type="button"
          data-testid="switch-to-seeded"
          onClick={() => {
            setSeededText('switch runtime only');
            setNonce((n) => n + 1);
          }}
        >
          Seeded
        </button>
        <button
          type="button"
          data-testid="switch-to-empty-seeded"
          onClick={() => {
            setSeededText('');
            setNonce((n) => n + 1);
          }}
        >
          Empty Seeded
        </button>
        <button
          type="button"
          data-testid="switch-to-home"
          onClick={() => {
            setSeededText(undefined);
            setNonce((n) => n + 1);
          }}
        >
          Home
        </button>
      </div>
      <NewSession
        key={mountKey}
        client={client}
        seedNonce={nonce}
        editorMarkdown={false}
        initialCwd="/tmp/pier-attach-ui"
        initialAgent="sample"
        initialText={seededText}
        sessions={[detail.session]}
      />
    </>
  );
}

function ComposerSwitchHost() {
  const [activeId, setActiveId] = useState(sessionId);
  const activeDetail = {
    ...detail,
    session: { ...detail.session, id: activeId, title: `Session ${activeId}` },
  };
  const { pending, photosInThread } = useSubmissionPreviews(activeDetail);
  return (
    <>
      <div>
        <button type="button" data-testid="switch-session-s" onClick={() => setActiveId(sessionId)}>
          Session S
        </button>
        <button
          type="button"
          data-testid="switch-session-t"
          onClick={() => setActiveId(`${sessionId}-other`)}
        >
          Session T
        </button>
      </div>
      {pending.map((item) => (
        <div key={item.outgoing.requestId} data-testid="pending-submission">
          <span data-testid="pending-submission-text">{item.outgoing.text}</span>
        </div>
      ))}
      <Composer
        id={activeId}
        detail={activeDetail}
        sessions={[activeDetail.session]}
        client={client}
        editorMarkdown={false}
        stale={false}
        offline={false}
        operationOptions={emptyOperationOptions}
        photosInThread={photosInThread}
      />
    </>
  );
}

function App() {
  return (
    <LocaleProvider syncTitle={false}>
      <ConfirmDialogProvider>
        <QueryClientProvider client={queryClient}>
          {view === 'composer-switch' ? (
            <ComposerSwitchHost />
          ) : view === 'new-session-switch' ? (
            <NewSessionSwitchHost reuseInstance={params.get('reuse') === '1'} />
          ) : view === 'new-session' ? (
            <NewSession
              client={client}
              seedNonce={seedNonce}
              editorMarkdown={false}
              initialCwd="/tmp/pier-attach-ui"
              initialAgent="sample"
              initialDeviceId={initialDeviceId}
              initialText={initialText}
              sessions={[detail.session]}
            />
          ) : (
            <ComposerHost />
          )}
        </QueryClientProvider>
      </ConfirmDialogProvider>
    </LocaleProvider>
  );
}

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(<App />);
}
