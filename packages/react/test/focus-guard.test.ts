import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { focusInputIfDesktop, shouldAutoFocusInput } from '../src/primitives/focus-guard.ts';

interface FakeWindowEnv {
  innerWidth?: number;
  matchMedia?: (query: string) => { matches: boolean };
  maxTouchPoints?: number;
}

function withFakeBrowserEnv(env: FakeWindowEnv | null, fn: () => void): void {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    if (env === null) {
      Object.defineProperty(globalThis, 'window', {
        value: undefined,
        configurable: true,
        writable: true,
      });
    } else {
      const fakeWindow: Record<string, unknown> = {};
      if (env.innerWidth !== undefined) fakeWindow.innerWidth = env.innerWidth;
      if (env.matchMedia !== undefined) fakeWindow.matchMedia = env.matchMedia;
      Object.defineProperty(globalThis, 'window', {
        value: fakeWindow,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'navigator', {
        value: { maxTouchPoints: env.maxTouchPoints ?? 0 },
        configurable: true,
        writable: true,
      });
    }
    fn();
  } finally {
    if (originalWindow) {
      Object.defineProperty(globalThis, 'window', originalWindow);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
  }
}

test('shouldAutoFocusInput returns true on desktop fine-pointer hover-capable environments', () => {
  withFakeBrowserEnv(
    {
      innerWidth: 1280,
      maxTouchPoints: 0,
      matchMedia: (q) => ({ matches: q === '(pointer: fine)' }),
    },
    () => {
      assert.equal(shouldAutoFocusInput(), true);
    },
  );
});

test('shouldAutoFocusInput returns false on coarse-pointer or hover-none mobile environments', () => {
  withFakeBrowserEnv(
    {
      innerWidth: 390,
      maxTouchPoints: 5,
      matchMedia: (q) => ({
        matches: q === '(hover: none)' || q === '(max-width: 760px)',
      }),
    },
    () => {
      assert.equal(shouldAutoFocusInput(), false);
    },
  );

  // Even on a wider tablet where hover is unavailable
  withFakeBrowserEnv(
    {
      innerWidth: 1024,
      maxTouchPoints: 5,
      matchMedia: (q) => ({ matches: q === '(hover: none)' }),
    },
    () => {
      assert.equal(shouldAutoFocusInput(), false);
    },
  );

  // Touch-enabled narrow viewport (e.g. mobile emulation with hasTouch: true)
  withFakeBrowserEnv(
    {
      innerWidth: 390,
      maxTouchPoints: 1,
      matchMedia: (q) => ({
        matches: q === '(pointer: fine)' || q === '(max-width: 760px)',
      }),
    },
    () => {
      assert.equal(shouldAutoFocusInput(), false);
    },
  );
});

test('shouldAutoFocusInput allows touch-screen laptops on wide desktop viewports', () => {
  withFakeBrowserEnv(
    {
      innerWidth: 1440,
      maxTouchPoints: 10,
      matchMedia: (q) => ({ matches: q === '(pointer: fine)' }),
    },
    () => {
      assert.equal(shouldAutoFocusInput(), true);
    },
  );
});

test('shouldAutoFocusInput falls back safely when window or matchMedia is unavailable', () => {
  withFakeBrowserEnv(null, () => {
    assert.equal(shouldAutoFocusInput(), false);
  });

  withFakeBrowserEnv({ innerWidth: 1024 }, () => {
    assert.equal(shouldAutoFocusInput(), true);
  });

  withFakeBrowserEnv({ innerWidth: 390 }, () => {
    assert.equal(shouldAutoFocusInput(), false);
  });
});

test('focusInputIfDesktop guards focus on mobile while supporting preventScroll, select, and force', () => {
  let focusCalls: Array<FocusOptions | undefined> = [];
  let selectCalls = 0;
  const mockInput = {
    focus(opts?: FocusOptions) {
      focusCalls.push(opts);
    },
    select() {
      selectCalls += 1;
    },
  };

  // Mobile: suppressed unless force is explicitly true
  withFakeBrowserEnv(
    {
      innerWidth: 390,
      maxTouchPoints: 5,
      matchMedia: (q) => ({ matches: q === '(hover: none)' || q === '(max-width: 760px)' }),
    },
    () => {
      assert.equal(focusInputIfDesktop(mockInput, { select: true }), false);
      assert.equal(focusCalls.length, 0);
      assert.equal(selectCalls, 0);

      // Explicit physical keyboard shortcut (e.g. Cmd/Ctrl+J or Cmd/Ctrl+K)
      assert.equal(focusInputIfDesktop(mockInput, { force: true, preventScroll: true }), true);
      assert.deepEqual(focusCalls, [{ preventScroll: true }]);
    },
  );

  // Desktop: focuses and selects
  focusCalls = [];
  selectCalls = 0;
  withFakeBrowserEnv(
    {
      innerWidth: 1280,
      maxTouchPoints: 0,
      matchMedia: (q) => ({ matches: q === '(pointer: fine)' }),
    },
    () => {
      assert.equal(focusInputIfDesktop(mockInput, { select: true }), true);
      assert.deepEqual(focusCalls, [undefined]);
      assert.equal(selectCalls, 1);
      assert.equal(focusInputIfDesktop(null), false);
    },
  );
});

test('static guard: no native autoFocus on <input> or <textarea> across web, react, and official plugins', async () => {
  const roots = ['apps/web/src', 'packages/react/src'];
  const pluginEntries = await readdir('plugins', { withFileTypes: true });
  for (const entry of pluginEntries) {
    if (!entry.isDirectory()) continue;
    const webDir = join('plugins', entry.name, 'src', 'web');
    try {
      await readdir(webDir);
      roots.push(webDir);
    } catch {
      /* Plugin without a web source tree */
    }
  }

  const violations: string[] = [];
  const inputAutoFocusRe = /<(?:input|textarea)\b[^>]*\bautoFocus\b/s;
  for (const root of roots) {
    const files = await readdir(root, { recursive: true, encoding: 'utf8' });
    for (const rel of files) {
      if (!/\.(?:tsx|jsx)$/.test(rel)) continue;
      const fullPath = join(root, rel).replaceAll('\\', '/');
      const source = await readFile(fullPath, 'utf8');
      if (inputAutoFocusRe.test(source)) {
        violations.push(fullPath);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found forbidden native autoFocus on <input>/<textarea> (use focusInputIfDesktop instead):\n${violations.join('\n')}`,
  );
});

test('static guard: no unguarded ref .select() auto-focus bypasses across web, react, and official plugins', async () => {
  const roots = ['apps/web/src', 'packages/react/src'];
  const pluginEntries = await readdir('plugins', { withFileTypes: true });
  for (const entry of pluginEntries) {
    if (!entry.isDirectory()) continue;
    const webDir = join('plugins', entry.name, 'src', 'web');
    try {
      await readdir(webDir);
      roots.push(webDir);
    } catch {
      /* Plugin without a web source tree */
    }
  }

  // Only explicit physical keyboard shortcut (Cmd/Ctrl+K in SidebarTools.tsx) may call ref.current.select() directly.
  const allowedFiles = new Set(['packages/react/src/sidebar/SidebarTools.tsx']);
  const refSelectRe = /\.current\??\.select\(\)/;
  const violations: string[] = [];

  for (const root of roots) {
    const files = await readdir(root, { recursive: true, encoding: 'utf8' });
    for (const rel of files) {
      if (!/\.(?:tsx?|jsx?)$/.test(rel)) continue;
      const fullPath = join(root, rel).replaceAll('\\', '/');
      if (allowedFiles.has(fullPath)) continue;
      const source = await readFile(fullPath, 'utf8');
      if (refSelectRe.test(source)) {
        violations.push(fullPath);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found unguarded ref .select() bypass (use focusInputIfDesktop(ref, { select: true }) instead):\n${violations.join('\n')}`,
  );
});
