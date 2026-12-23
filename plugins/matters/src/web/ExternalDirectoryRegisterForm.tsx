import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { ExternalDirectoryClient } from '../directory-client.ts';
import type { ExternalCoordinatorEntry } from '../directory-model.ts';

function splitTools(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface ExternalDirectoryRegisterFormProps {
  dirClient: ExternalDirectoryClient;
  isEn: boolean;
  onRegistered(entry: ExternalCoordinatorEntry): void;
  onError(error: unknown): void;
}

export function ExternalDirectoryRegisterForm({
  dirClient,
  isEn,
  onRegistered,
  onError,
}: ExternalDirectoryRegisterFormProps) {
  const [name, setName] = useState('');
  const [moduleLabel, setModuleLabel] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [description, setDescription] = useState('');
  const [maxRelayRounds, setMaxRelayRounds] = useState('3');
  const [disallowedToolsText, setDisallowedToolsText] = useState('');

  const registerMutation = useMutation({
    mutationFn: () => {
      const rounds = Number(maxRelayRounds);
      const tools = splitTools(disallowedToolsText);
      return dirClient.register({
        name: name.trim(),
        module: moduleLabel.trim(),
        sessionId: sessionId.trim(),
        ...(ownerName.trim() && { ownerName: ownerName.trim() }),
        ...(description.trim() && { description: description.trim() }),
        ...(Number.isInteger(rounds) && { maxRelayRounds: rounds }),
        ...(tools.length > 0 && { defaultDisallowedTools: tools }),
      });
    },
    onSuccess: (created) => {
      setName('');
      setModuleLabel('');
      setSessionId('');
      setOwnerName('');
      setDescription('');
      setMaxRelayRounds('3');
      setDisallowedToolsText('');
      onRegistered(created);
    },
    onError,
  });

  return (
    <form
      className="matter-dir-form"
      data-testid="matter-directory-register-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!registerMutation.isPending) registerMutation.mutate();
      }}
    >
      <div className="matter-dir-form-grid">
        <label className="matter-dir-field">
          <span>{isEn ? 'Name *' : '短名称 *'}</span>
          <input
            className="matter-dir-input"
            data-testid="matter-dir-input-name"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={isEn ? 'e.g. Payments Lead' : '如：支付网关对外主控'}
          />
        </label>
        <label className="matter-dir-field">
          <span>{isEn ? 'Module / Repo *' : '负责模块 / 仓库 *'}</span>
          <input
            className="matter-dir-input"
            data-testid="matter-dir-input-module"
            required
            value={moduleLabel}
            onChange={(e) => setModuleLabel(e.target.value)}
            placeholder="payments-api"
          />
        </label>
      </div>
      <label className="matter-dir-field">
        <span>{isEn ? 'Target Session ID *' : '目标会话 ID *'}</span>
        <input
          className="matter-dir-input is-mono"
          data-testid="matter-dir-input-session"
          required
          value={sessionId}
          onChange={(e) => setSessionId(e.target.value)}
          placeholder="device.<deviceId>.codex.src.session-id"
        />
      </label>
      <div className="matter-dir-form-grid">
        <label className="matter-dir-field">
          <span>{isEn ? 'Owner (optional)' : '负责人（可选）'}</span>
          <input
            className="matter-dir-input"
            data-testid="matter-dir-input-owner"
            value={ownerName}
            onChange={(e) => setOwnerName(e.target.value)}
          />
        </label>
        <label className="matter-dir-field">
          <span>{isEn ? 'Max Relay Rounds (1-10)' : '最大互回轮次（1-10）'}</span>
          <input
            type="number"
            min={1}
            max={10}
            className="matter-dir-input"
            data-testid="matter-dir-input-rounds"
            value={maxRelayRounds}
            onChange={(e) => setMaxRelayRounds(e.target.value)}
          />
        </label>
      </div>
      <label className="matter-dir-field">
        <span>{isEn ? 'Scope & Boundary' : '对外能力与边界说明'}</span>
        <textarea
          rows={2}
          className="matter-dir-textarea"
          data-testid="matter-dir-input-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>
      <label className="matter-dir-field">
        <span>
          {isEn
            ? 'Default Disallowed Tools (optional, comma/newline)'
            : '默认禁用工具（可选，逗号或换行分隔）'}
        </span>
        <input
          className="matter-dir-input is-mono"
          data-testid="matter-dir-input-tools"
          placeholder="Bash, Write"
          value={disallowedToolsText}
          onChange={(e) => setDisallowedToolsText(e.target.value)}
        />
      </label>
      <div className="matter-dir-form-actions">
        <button
          type="submit"
          className="matter-dir-btn is-primary"
          data-testid="matter-dir-register-submit"
          disabled={
            registerMutation.isPending || !name.trim() || !moduleLabel.trim() || !sessionId.trim()
          }
        >
          {registerMutation.isPending
            ? isEn
              ? 'Saving…'
              : '登记中…'
            : isEn
              ? 'Register'
              : '确认登记'}
        </button>
      </div>
    </form>
  );
}
