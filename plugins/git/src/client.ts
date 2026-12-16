import type { PierClient } from '@ai-pier/sdk';
import type {
  GitCommitRequestBody,
  GitCommitResult,
  GitDiffResult,
  GitLogResult,
  GitStageRequestBody,
  GitStageResult,
  GitStatusResult,
} from './model.ts';

export class GitClient {
  private readonly pier: PierClient;

  constructor(pier: PierClient) {
    this.pier = pier;
  }

  status(sessionId: string, options?: { signal?: AbortSignal }): Promise<GitStatusResult> {
    const qs = new URLSearchParams({ sessionId });
    return this.pier.requestJson(`/api/plugins/git/status?${qs.toString()}`, {
      signal: options?.signal,
    });
  }

  diff(
    sessionId: string,
    options: {
      file?: string;
      staged?: boolean;
      commit?: string;
      full?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<GitDiffResult> {
    const qs = new URLSearchParams({ sessionId });
    if (options.file) qs.set('file', options.file);
    if (options.staged) qs.set('staged', '1');
    if (options.commit) qs.set('commit', options.commit);
    if (options.full) qs.set('full', '1');
    return this.pier.requestJson(`/api/plugins/git/diff?${qs.toString()}`, {
      signal: options.signal,
    });
  }

  log(
    sessionId: string,
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<GitLogResult> {
    const qs = new URLSearchParams({ sessionId });
    if (options.limit !== undefined) qs.set('limit', String(options.limit));
    return this.pier.requestJson(`/api/plugins/git/log?${qs.toString()}`, {
      signal: options.signal,
    });
  }

  stage(input: GitStageRequestBody, options?: { signal?: AbortSignal }): Promise<GitStageResult> {
    return this.pier.requestJson('/api/plugins/git/stage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal: options?.signal,
    });
  }

  unstage(input: GitStageRequestBody, options?: { signal?: AbortSignal }): Promise<GitStageResult> {
    return this.pier.requestJson('/api/plugins/git/unstage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal: options?.signal,
    });
  }

  commit(
    input: GitCommitRequestBody,
    options?: { signal?: AbortSignal },
  ): Promise<GitCommitResult> {
    return this.pier.requestJson('/api/plugins/git/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal: options?.signal,
    });
  }
}
