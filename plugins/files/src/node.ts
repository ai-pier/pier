import type { PierNodePluginHost } from '@ai-pier/core/plugin';
import { SafeFsExecutor } from './fs-executor.ts';
import type {
  FilesPluginOptions,
  NodeListDirParams,
  NodeReadFileParams,
  NodeSearchFilesParams,
  NodeStatParams,
  NodeWriteFileParams,
} from './model.ts';

function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim());
  return items.length ? items : undefined;
}

function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function registerFilesNode(
  host: PierNodePluginHost,
  options: FilesPluginOptions = {},
): void {
  const maxReadBytes = options.maxReadBytes ?? readOptionalNumber(host.config.maxReadBytes);
  const allowedRoots = options.allowedRoots ?? readStringArray(host.config.allowedRoots);
  const executor = new SafeFsExecutor({ maxReadBytes, allowedRoots });

  host.registerMethod<NodeListDirParams>('listDir', (params, ctx) =>
    executor.listDir(params ?? ({} as NodeListDirParams), ctx.signal),
  );
  host.registerMethod<NodeStatParams>('stat', (params) =>
    executor.stat(params ?? ({} as NodeStatParams)),
  );
  host.registerMethod<NodeReadFileParams>('readFile', (params) =>
    executor.readFile(params ?? ({} as NodeReadFileParams)),
  );
  host.registerMethod<NodeWriteFileParams>('writeFile', (params) =>
    executor.writeFile(params ?? ({} as NodeWriteFileParams)),
  );
  host.registerMethod<NodeSearchFilesParams>('searchFiles', (params, ctx) =>
    executor.searchFiles(params ?? ({} as NodeSearchFilesParams), ctx.signal),
  );
}
