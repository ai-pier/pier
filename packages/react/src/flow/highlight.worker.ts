import type { HLJSApi } from 'highlight.js';

interface HighlightRequest {
  id: number;
  code: string;
  language: string;
}

interface HighlightResponse {
  id: number;
  html: string | null;
  error?: string;
}

let enginePromise: Promise<HLJSApi> | null = null;

function loadEngine(): Promise<HLJSApi> {
  if (!enginePromise) {
    enginePromise = import('highlight.js/lib/common').then((mod) => mod.default);
  }
  return enginePromise;
}

self.onmessage = (event: MessageEvent<HighlightRequest>) => {
  const { id, code, language } = event.data;
  void loadEngine()
    .then((engine) => {
      if (!engine.getLanguage(language)) {
        const response: HighlightResponse = { id, html: null };
        self.postMessage(response);
        return;
      }
      const html = engine.highlight(code, { language, ignoreIllegals: true }).value;
      const response: HighlightResponse = { id, html };
      self.postMessage(response);
    })
    .catch((err: unknown) => {
      const response: HighlightResponse = {
        id,
        html: null,
        error: err instanceof Error ? err.message : String(err),
      };
      self.postMessage(response);
    });
};
