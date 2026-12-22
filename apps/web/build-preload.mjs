import { relative, resolve, sep } from 'node:path';

export function normalizeBase(input) {
  const trimmed = (input || '/').trim();
  const leading = trimmed.startsWith('/') ? trimmed : '/' + trimmed;
  return leading.endsWith('/') ? leading : leading + '/';
}

/**
 * Collect `<link rel="modulepreload" ... />` tags for every static transitive
 * JS chunk imported by `entryPoint` so the browser downloads the entry and its
 * static dependency graph in a single round-trip instead of discovering chunks
 * only after parsing the entry bundle. Dynamic imports (`React.lazy`) are
 * intentionally excluded so deferred routes stay off the critical path.
 */
export function collectStaticModulePreloads(metafile, entryPoint, { webDir, staging, basePrefix }) {
  const outputs = metafile?.outputs ?? {};
  const entryOutput = Object.keys(outputs).find((path) => outputs[path]?.entryPoint === entryPoint);
  if (!entryOutput) return [];

  const visited = new Set([entryOutput]);
  const preloadPaths = [];
  const queue = [entryOutput];

  while (queue.length > 0) {
    const current = queue.shift();
    const imports = outputs[current]?.imports ?? [];
    for (const imp of imports) {
      if (imp.kind !== 'import-statement') continue;
      if (typeof imp.path !== 'string' || !imp.path.endsWith('.js')) continue;
      if (!Object.hasOwn(outputs, imp.path) || visited.has(imp.path)) continue;
      visited.add(imp.path);
      preloadPaths.push(imp.path);
      queue.push(imp.path);
    }
  }

  return preloadPaths.map((outPath) => {
    const rel = relative(staging, resolve(webDir, outPath)).split(sep).join('/');
    return `<link rel="modulepreload" href="${basePrefix}${rel}" />`;
  });
}
