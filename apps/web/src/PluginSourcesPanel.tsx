import { useEffect, useRef, useState } from 'react';
import { PierSelect, focusInputIfDesktop } from '@ai-pier/react';
import type { PluginSource } from '../../daemon/src/plugin-catalog.ts';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import type { Controls } from './PluginManager.tsx';

export function OriginBadge({ kind }: { kind: PluginSource['kind'] | 'local' }) {
  const { pick } = useLocale();
  const names = {
    community: pick('社区', 'Community'),
    official: pick('官方', 'Official'),
    internal: pick('内网', 'Internal'),
    local: pick('本地', 'Local'),
  };
  return <span className="plugin-badge plugin-origin">{names[kind]}</span>;
}

export function PluginSourcesPanel({
  sources,
  busy,
  submit,
}: Controls & { sources: PluginSource[] }) {
  const { pick, locale, isEn } = useLocale();
  const [adding, setAdding] = useState(false);
  const urlInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (adding) focusInputIfDesktop(urlInputRef.current);
  }, [adding]);
  const [sourceKind, setSourceKind] = useState<PluginSource['kind']>('community');
  const [removing, setRemoving] = useState('');
  return (
    <section className="plugin-sources">
      <div className="plugin-source-bar">
        <h2>
          {pick('插件目录源', 'Plugin sources')} <small>{sources.length}</small>
        </h2>
        <div className="plugin-actions">
          <button
            className="btn btn-ghost"
            type="button"
            disabled={busy || !sources.some((s) => s.enabled)}
            onClick={() => submit({ path: 'sources/refresh' })}
          >
            <Icon name="refresh" size={14} />
            {pick('刷新目录', 'Refresh catalogs')}
          </button>
          <button
            className="btn"
            type="button"
            disabled={busy}
            aria-expanded={adding}
            onClick={() => setAdding(!adding)}
          >
            <Icon name="plus" size={14} />
            {pick('添加插件源', 'Add source')}
          </button>
        </div>
      </div>
      {adding && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const name = String(data.get('name')).trim();
            submit({
              path: 'sources',
              body: { url: data.get('url'), kind: data.get('kind'), ...(name && { name }) },
              onSuccess: () => setAdding(false),
            });
          }}
        >
          <input
            ref={urlInputRef}
            name="url"
            required
            aria-label={pick('目录地址', 'Catalog URL')}
            placeholder="github:owner/repo · https://…/catalog.json"
          />
          <input
            name="name"
            aria-label={pick('源名称', 'Source name')}
            placeholder={pick('名称（可选）', 'Optional label')}
          />
          <PierSelect
            name="kind"
            ariaLabel={pick('来源类型', 'Source type')}
            title={pick('选择来源类型', 'Select source type')}
            locale={isEn ? 'en' : 'zh'}
            value={sourceKind}
            disabled={busy}
            options={[
              { value: 'community', label: pick('社区', 'Community') },
              { value: 'internal', label: pick('内网', 'Internal') },
              { value: 'official', label: pick('官方', 'Official') },
            ]}
            onChange={(next) => setSourceKind(next as PluginSource['kind'])}
          />
          <button className="btn btn-primary" type="submit" disabled={busy}>
            {pick('订阅', 'Subscribe')}
          </button>
          <p>
            {pick(
              '仅拉取目录信息。请勿在地址中填写凭据。',
              'Only catalog metadata is fetched. Keep credentials out of URLs.',
            )}
          </p>
        </form>
      )}
      {sources.map((source) => (
        <div className="plugin-source-bar" key={source.id}>
          <div className="plugin-source-details">
            <div className="plugin-title-row">
              <strong>{source.name}</strong>
              <OriginBadge kind={source.kind} />
              <small>
                {!source.enabled
                  ? pick('已停用', 'Disabled')
                  : source.lastRefreshedAt
                    ? pick('最近刷新 ', 'Last refreshed ') +
                      new Date(source.lastRefreshedAt).toLocaleString(locale)
                    : pick('尚未刷新', 'Never refreshed')}
              </small>
            </div>
            <p>{source.url}</p>
            {source.lastError && (
              <div role="alert" className="plugin-issue">
                {pick('刷新失败', 'Refresh failed')} · {source.lastError}
                {source.lastRefreshedAt && pick('（仅展示缓存）', ' (cached results only)')}
              </div>
            )}
          </div>
          <div className="plugin-actions">
            {removing === source.id ? (
              <>
                <button className="btn btn-ghost" type="button" onClick={() => setRemoving('')}>
                  {pick('取消', 'Cancel')}
                </button>
                <button
                  className="btn"
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    submit({
                      path: 'sources/' + encodeURIComponent(source.id),
                      method: 'DELETE',
                      onSuccess: () => setRemoving(''),
                    })
                  }
                >
                  {pick('确认移除', 'Confirm removal')}
                </button>
              </>
            ) : (
              <button
                className="btn btn-ghost"
                type="button"
                disabled={busy}
                onClick={() => setRemoving(source.id)}
              >
                {pick('移除', 'Remove')}
              </button>
            )}
          </div>
        </div>
      ))}
    </section>
  );
}
