import { PierError } from '@ai-pier/core';
import type { PierNodePluginHost } from '@ai-pier/core/plugin';
import {
  runGitCommit,
  runGitDiff,
  runGitLog,
  runGitStage,
  runGitStatus,
  runGitUnstage,
} from './git-exec.ts';
import {
  gitLimits,
  type GitCommitResult,
  type GitDiffResult,
  type GitLogResult,
  type GitNodeCommitParams,
  type GitNodeDiffParams,
  type GitNodeLogParams,
  type GitNodeStageParams,
  type GitNodeStatusParams,
  type GitPluginOptions,
  type GitStageResult,
  type GitStatusResult,
} from './model.ts';

function resolveMaxDiffBytes(optionVal: unknown, configVal: unknown): number {
  const candidate = optionVal ?? configVal;
  if (candidate === undefined) return gitLimits.defaultMaxDiffBytes;
  if (
    typeof candidate !== 'number' ||
    !Number.isFinite(candidate) ||
    candidate < 4096 ||
    candidate > gitLimits.maxFullDiffBytes
  ) {
    throw new Error('Invalid git plugin option: maxDiffBytes');
  }
  return Math.floor(candidate);
}

function asObject(params: unknown): Record<string, unknown> {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new PierError('invalid_request', 'Git RPC 参数必须为对象。', 400);
  }
  return params as Record<string, unknown>;
}

function requireCwd(obj: Record<string, unknown>): string {
  if (typeof obj.cwd !== 'string' || !obj.cwd.trim()) {
    throw new PierError('invalid_cwd', '必须提供有效的 cwd 目录路径。', 400);
  }
  return obj.cwd;
}

export function registerGitNode(host: PierNodePluginHost, options: GitPluginOptions = {}): void {
  const defaultMaxDiffBytes = resolveMaxDiffBytes(options.maxDiffBytes, host.config.maxDiffBytes);

  host.registerMethod<GitNodeStatusParams, GitStatusResult>('status', (params, ctx) => {
    const obj = asObject(params);
    return runGitStatus(ctx.deviceId, { cwd: requireCwd(obj) }, ctx.signal);
  });

  host.registerMethod<GitNodeDiffParams, GitDiffResult>('diff', (params, ctx) => {
    const obj = asObject(params);
    return runGitDiff(
      ctx.deviceId,
      {
        cwd: requireCwd(obj),
        ...(typeof obj.file === 'string' && { file: obj.file }),
        ...(obj.staged === true && { staged: true }),
        ...(typeof obj.commit === 'string' && { commit: obj.commit }),
        ...(obj.full === true && { full: true }),
        ...(typeof obj.maxBytes === 'number' && { maxBytes: obj.maxBytes }),
      },
      ctx.signal,
      defaultMaxDiffBytes,
    );
  });

  host.registerMethod<GitNodeStageParams, GitStageResult>('stage', (params, ctx) => {
    const obj = asObject(params);
    return runGitStage(
      ctx.deviceId,
      {
        cwd: requireCwd(obj),
        ...(Array.isArray(obj.paths) && { paths: obj.paths as string[] }),
        ...(obj.all === true && { all: true }),
      },
      ctx.signal,
    );
  });

  host.registerMethod<GitNodeStageParams, GitStageResult>('unstage', (params, ctx) => {
    const obj = asObject(params);
    return runGitUnstage(
      ctx.deviceId,
      {
        cwd: requireCwd(obj),
        ...(Array.isArray(obj.paths) && { paths: obj.paths as string[] }),
        ...(obj.all === true && { all: true }),
      },
      ctx.signal,
    );
  });

  host.registerMethod<GitNodeCommitParams, GitCommitResult>('commit', (params, ctx) => {
    const obj = asObject(params);
    if (typeof obj.message !== 'string') {
      throw new PierError('invalid_commit_message', '提交说明必须为字符串。', 400);
    }
    return runGitCommit(
      ctx.deviceId,
      {
        cwd: requireCwd(obj),
        message: obj.message,
      },
      ctx.signal,
    );
  });

  host.registerMethod<GitNodeLogParams, GitLogResult>('log', (params, ctx) => {
    const obj = asObject(params);
    return runGitLog(
      ctx.deviceId,
      {
        cwd: requireCwd(obj),
        ...(typeof obj.limit === 'number' && { limit: obj.limit }),
      },
      ctx.signal,
    );
  });
}
