import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const reactDir = resolve(import.meta.dirname, '..');

test('PierSessionOverlay enables native questions by default and honors explicit embedProps override', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'pier-overlay-questions-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const outFile = join(workDir, 'overlay-harness.mjs');
  const contents = `
      import { isValidElement, type ReactElement, type ReactNode } from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { PierSessionEmbed, type PierSessionEmbedProps } from './src/SessionEmbed.tsx';
      import { PierSessionOverlay, type PierSessionOverlayProps } from './src/primitives/PierSessionOverlay.tsx';

      function findEmbed(node: ReactNode): ReactElement<PierSessionEmbedProps> | undefined {
        if (!isValidElement(node)) return undefined;
        if (node.type === PierSessionEmbed) return node as ReactElement<PierSessionEmbedProps>;
        const children = (node.props as { children?: ReactNode }).children;
        if (Array.isArray(children)) {
          for (const child of children) {
            const found = findEmbed(child);
            if (found) return found;
          }
          return undefined;
        }
        return findEmbed(children);
      }

      export function inspectOverlay(embedProps?: PierSessionOverlayProps['embedProps']) {
        const stubClient = {
          read: async () => ({
            session: {
              id: 's1',
              nativeId: 's1',
              title: 'Test',
              cwd: '/tmp',
              updatedAt: '2026-12-25T00:00:00.000Z',
              agent: 'codex',
              activity: { state: 'idle' as const },
            },
            messages: [],
            access: { mode: 'reply' as const },
            acceptsImages: false,
          }),
          readLive: async () => ({ sessionId: 's1', version: { epoch: 'e', sequence: 0 }, messages: [] }),
          readToolBody: async () => ({}),
          approvals: async () => [],
          decide: async () => {},
          interrupt: async () => ({ requestId: 'r1', sessionId: 's1', nativeId: 's1' }),
          send: async () => ({ requestId: 'r2', sessionId: 's1', nativeId: 's1' }),
          subscribe: () => () => {},
          image: async () => new Blob(),
          html: async () => '',
        };
        const baseProps: PierSessionOverlayProps = {
          open: true,
          sessionId: 's1',
          client: stubClient,
          onClose: () => {},
          embedProps,
        };
        let captured: ReactElement<PierSessionEmbedProps> | undefined;
        const Inspect = () => {
          captured = findEmbed(PierSessionOverlay(baseProps));
          return null;
        };
        const html = renderToStaticMarkup(<PierSessionOverlay {...baseProps} />);
        renderToStaticMarkup(<Inspect />);
        return {
          html,
          enableQuestions: captured?.props.enableQuestions,
          showHeader: captured?.props.showHeader,
        };
      }
    `;

  await build({
    stdin: { contents, resolveDir: reactDir, loader: 'tsx' },
    outfile: outFile,
    absWorkingDir: reactDir,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    banner: {
      js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`,
    },
  });

  const mod = (await import(pathToFileURL(outFile).href)) as {
    inspectOverlay: (embedProps?: { enableQuestions?: boolean; showHeader?: boolean }) => {
      html: string;
      enableQuestions: boolean | undefined;
      showHeader: boolean | undefined;
    };
  };

  const defaultResult = mod.inspectOverlay();
  assert.match(defaultResult.html, /role="dialog"/);
  assert.equal(defaultResult.enableQuestions, true);
  assert.equal(defaultResult.showHeader, false);

  const disabledResult = mod.inspectOverlay({ enableQuestions: false, showHeader: true });
  assert.equal(disabledResult.enableQuestions, false);
  assert.equal(disabledResult.showHeader, true);
});
