import { useEffect, useState } from 'react';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { SuccessionClient } from '../client.ts';
import type { SuccessionGroupSummary, SuccessionPolicy, SuccessionProposal } from '../model.ts';
import { AdvancedSettings } from './AdvancedSettings.tsx';
import { GroupOverrides } from './GroupOverrides.tsx';
import { HistorySection } from './HistorySection.tsx';
import { UnitField } from './UnitField.tsx';
import { editablePolicy, effectiveProfiles, policyPatch } from './settings.ts';

export interface SettingsPanelProps {
  host: PierWebPluginHost;
  isEn: boolean;
}

export function SettingsPanel({ host, isEn }: SettingsPanelProps) {
  const [original, setOriginal] = useState<SuccessionPolicy>();
  const [policy, setPolicy] = useState<SuccessionPolicy>();
  const [canEdit, setCanEdit] = useState(false);
  const [groups, setGroups] = useState<SuccessionGroupSummary[]>([]);
  const [history, setHistory] = useState<SuccessionProposal[]>([]);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');

  useEffect(() => {
    let active = true;
    const client = new SuccessionClient(host);
    Promise.all([client.getPolicy(), client.listHistory()])
      .then(([res, records]) => {
        if (!active) return;
        const draft = editablePolicy(res.policy);
        setOriginal(draft);
        setPolicy(draft);
        setCanEdit(res.canEdit);
        setGroups(res.groups ?? []);
        setHistory(
          records.history.sort(
            (a, b) =>
              Date.parse(b.completedAt ?? b.updatedAt) - Date.parse(a.completedAt ?? a.updatedAt),
          ),
        );
        setStatus('idle');
      })
      .catch(() => {
        if (active) setStatus('error');
      });
    return () => {
      active = false;
    };
  }, [host]);

  if (!policy || !original) {
    return (
      <div className="psuc-settings" data-testid="succession-settings-panel">
        {status === 'error'
          ? isEn
            ? 'Could not load settings. Reopen this page to try again.'
            : '设置加载失败，请重新打开此页。'
          : isEn
            ? 'Loading settings…'
            : '正在加载换班设置…'}
      </div>
    );
  }

  const saving = status === 'saving';
  const dirty = JSON.stringify(policy) !== JSON.stringify(original);
  const update = (patch: Partial<SuccessionPolicy>) => {
    setPolicy({ ...policy, ...patch });
    setStatus('idle');
  };

  const save = async () => {
    setStatus('saving');
    try {
      const res = await new SuccessionClient(host).updatePolicy(policyPatch(original, policy));
      const saved = editablePolicy(res.policy);
      setOriginal(saved);
      setPolicy(saved);
      setStatus('saved');
    } catch {
      setStatus('error');
    }
  };

  const switches = [
    {
      key: 'autoEnabled',
      label: isEn ? 'Switch automatically when idle' : '空闲时自动换班',
      hint: isEn
        ? 'After a reminder, wait for the conversation to go quiet before switching. Turn this off to decide each time.'
        : '提醒后若你没有手动干预，等对话空闲后自动交接。关闭后只提醒，由你决定是否切换。',
    },
    {
      key: 'distillBeforeCutover',
      label: isEn ? 'Update shared memory before switching' : '换班前自动整理记忆',
      hint: isEn
        ? 'Give the outgoing coordinator up to a minute to save recent progress. If time runs out, use a redacted summary.'
        : '交接前给旧主控最多 1 分钟，把最新进展写入共享记忆。超时自动改用脱敏摘要，不耽误换班。',
    },
  ] as const;
  const props = { policy, isEn, canEdit, onChange: update };
  return (
    <div className="psuc-settings" data-testid="succession-settings-panel">
      <fieldset className="psuc-editor" disabled={saving}>
        <section className="psuc-card">
          <div className="psuc-head">
            <div className="psuc-copy">
              <h4>{isEn ? 'Automatic coordinator handover' : '主控自动换班'}</h4>
              <p className="psuc-muted">
                {isEn
                  ? 'When a conversation gets long, slows down or spans several days, pass recent progress to a new coordinator without interrupting ongoing work.'
                  : '当主控对话过长、变慢或跨天积累消息后，自动整理记忆并交接给新主控，不打断正在进行的工作。'}
              </p>
            </div>
            {canEdit && (
              <div className="psuc-actions">
                <span role="status">
                  {dirty && (
                    <span className="psuc-dirty" data-testid="succession-dirty">
                      {isEn ? 'Unsaved changes' : '有未保存修改'}
                    </span>
                  )}
                  {status === 'saved' && (
                    <span className="psuc-saved">{isEn ? 'Saved' : '已保存'}</span>
                  )}
                </span>
                <button
                  type="button"
                  className="psuc-btn psuc-btn-primary"
                  data-testid="succession-save-policy"
                  disabled={saving}
                  onClick={save}
                >
                  {saving ? (isEn ? 'Saving…' : '保存中…') : isEn ? 'Save changes' : '保存修改'}
                </button>
              </div>
            )}
          </div>
          {status === 'error' && (
            <div className="psuc-error" role="alert">
              {isEn
                ? 'Could not save changes. Check the settings and try again.'
                : '未能保存修改，请检查设置后重试。'}
            </div>
          )}
          <div className="psuc-box">
            {switches.map(({ key, label, hint }) => (
              <div key={key} className="psuc-row">
                <div>
                  <strong>{label}</strong>
                  <p className="psuc-muted">{hint}</p>
                </div>
                <button
                  type="button"
                  role="switch"
                  className="psuc-switch"
                  data-testid={`succession-${key}`}
                  aria-label={label}
                  aria-checked={policy[key]}
                  disabled={!canEdit}
                  onClick={() => update({ [key]: !policy[key] })}
                />
              </div>
            ))}
            <div className="psuc-rhythm">
              <div className={`psuc-actions${policy.autoEnabled ? '' : ' is-dim'}`}>
                <UnitField
                  name="graceMinutes"
                  label={isEn ? 'Wait after reminder' : '提醒后等待'}
                  unit={isEn ? 'min' : '分钟'}
                  min={1}
                  max={1440}
                  value={policy.graceMinutes}
                  disabled={!canEdit}
                  onChange={(graceMinutes) => update({ graceMinutes })}
                />
                <div className="psuc-actions">
                  <UnitField
                    name="quietWindowMinutes"
                    label={isEn ? 'Stay idle for at least' : '至少空闲'}
                    unit={isEn ? 'min' : '分钟'}
                    min={0}
                    max={120}
                    value={policy.quietWindowMinutes}
                    disabled={!canEdit}
                    onChange={(quietWindowMinutes) => update({ quietWindowMinutes })}
                  />
                  {isEn ? 'before switching' : '后再自动切换'}
                </div>
              </div>
              <p className="psuc-muted">
                {policy.autoEnabled
                  ? isEn
                    ? 'You can snooze or skip during the wait. Switching only happens when the conversation is idle.'
                    : '留出时间给你点「暂缓 / 跳过」，等对话空闲后再切换，避免打断手头的任务。'
                  : isEn
                    ? 'Automatic switching is off. You will only see a reminder at the top of the conversation.'
                    : '已关闭自动换班，触发条件后仅在会话顶部弹出提醒，不会自动切换。'}
              </p>
            </div>
          </div>
        </section>
        <GroupOverrides
          {...props}
          policy={{ ...policy, profiles: effectiveProfiles(original, policy) }}
          groups={groups}
        />
        <AdvancedSettings {...props} />
      </fieldset>
      <HistorySection host={host} isEn={isEn} history={history} />
    </div>
  );
}
