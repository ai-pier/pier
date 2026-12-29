import type { ReactNode } from 'react';
import { Icon } from '../../Icon.tsx';
import type { UiLocale } from '../../i18n.tsx';
import { docBySlug, type DocNavItem, type DocSlug } from '../catalog.ts';
import { archLayers, officialPlugins } from '../arch-data-layers.ts';
import { topologyFlowHops, topologyNodes } from '../arch-data-topology.ts';
import type {
  ArchLayerItem,
  LayerId,
  TopologyHop,
  TopologyNode,
  TopologyNodeId,
} from '../arch-types.ts';

export function LayersCanvas({
  locale,
  selectedLayerId,
  selectedPackageId,
  onSelectLayer,
}: {
  locale: UiLocale;
  selectedLayerId: LayerId;
  selectedPackageId: string | null;
  onSelectLayer: (layerId: LayerId, packageId?: string) => void;
}) {
  const isEn = locale === 'en';
  return (
    <div className="arch-canvas-card" data-testid="arch-view-layers">
      <div className="arch-canvas-head">
        <span className="arch-kicker">
          <Icon name="layers" size={13} />
          <span>{isEn ? 'Downward-Only Dependency Stack' : '依赖严格向下的四层底座'}</span>
        </span>
        <span className="arch-meta-pill">
          {isEn ? 'Click any layer or package' : '点击任意层或包查看职责'}
        </span>
      </div>

      <div className="arch-layer-stack">
        {archLayers.map((layer, index) => {
          const isSelected = layer.id === selectedLayerId;
          return (
            <div key={layer.id} className="arch-layer-slot">
              <div
                role="button"
                tabIndex={0}
                className={
                  'arch-layer-card' + (isSelected ? ' is-selected' : '') + ` tone-${layer.tone}`
                }
                data-testid={`arch-layer-${layer.id}`}
                aria-pressed={isSelected}
                onClick={() => onSelectLayer(layer.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectLayer(layer.id);
                  }
                }}
              >
                <div className="arch-layer-top">
                  <div className="arch-layer-title-row">
                    <span className="arch-tier-badge">{layer.tier}</span>
                    <span className="arch-node-icon">
                      <Icon name={layer.icon} size={15} />
                    </span>
                    <div className="arch-layer-titles">
                      <strong>{layer.title[locale]}</strong>
                      <span>{layer.tagline[locale]}</span>
                    </div>
                  </div>
                  <span className="arch-select-dot" aria-hidden="true" />
                </div>

                <div className="arch-pkg-row">
                  {layer.packages.map((pkg) => {
                    const isPkgActive = isSelected && selectedPackageId === pkg.id;
                    return (
                      <button
                        key={pkg.id}
                        type="button"
                        className={'arch-pkg-chip' + (isPkgActive ? ' is-active' : '')}
                        data-testid={`arch-pkg-${pkg.id}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectLayer(layer.id, pkg.id);
                        }}
                      >
                        <code>{pkg.name}</code>
                        <small>{pkg.note[locale]}</small>
                      </button>
                    );
                  })}
                </div>
              </div>

              {index < archLayers.length - 1 && (
                <div className="arch-down-connector" aria-hidden="true">
                  <span className="arch-down-line" />
                  <span className="arch-down-label">
                    <Icon name="chevronDown" size={12} />
                    <span>
                      {index === 0
                        ? isEn
                          ? 'Consumes HTTP/SSE, SDK & generic slots only'
                          : '仅通过 HTTP/SSE、SDK 与通用槽位向下调用'
                        : index === 1
                          ? isEn
                            ? 'Loads opt-in v1 contracts (0 plugins by default)'
                            : '按需挂载 v1 扩展契约（默认加载 0 个插件）'
                          : isEn
                            ? 'Shared canonical types & headless reducers'
                            : '统一协议契约与无 UI 时间线归约内核'}
                    </span>
                  </span>
                  <span className="arch-down-line" />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ArchDocAction({
  slug,
  label,
  locale,
  visibleDocBySlug,
  onNavigateDoc,
}: {
  slug: DocSlug;
  label: string;
  locale: UiLocale;
  visibleDocBySlug?: ReadonlyMap<DocSlug, DocNavItem>;
  onNavigateDoc: (slug: DocSlug) => void;
}) {
  if (!visibleDocBySlug || visibleDocBySlug.has(slug)) {
    return (
      <button
        type="button"
        className="btn arch-doc-link-btn"
        data-testid="arch-doc-link-btn"
        onClick={() => onNavigateDoc(slug)}
      >
        <span>{label}</span>
      </button>
    );
  }
  const ghPath = docBySlug.get(slug)?.githubPath?.[locale];
  if (!ghPath) return null;
  return (
    <a
      className="btn arch-doc-link-btn"
      data-testid="arch-doc-external-link"
      href={`https://github.com/ai-pier/pier/blob/main/${ghPath}`}
      target="_blank"
      rel="noopener noreferrer"
    >
      <span>{label.replace(/→\s*$/, '↗')}</span>
    </a>
  );
}

export function LayerInspector({
  locale,
  layer,
  selectedPackageId,
  visibleDocBySlug,
  onNavigateDoc,
}: {
  locale: UiLocale;
  layer: ArchLayerItem;
  selectedPackageId: string | null;
  visibleDocBySlug?: ReadonlyMap<DocSlug, DocNavItem>;
  onNavigateDoc: (slug: DocSlug) => void;
}) {
  const isEn = locale === 'en';
  const activePkg = selectedPackageId
    ? layer.packages.find((item) => item.id === selectedPackageId)
    : undefined;

  return (
    <div className="arch-inspector-body" data-testid="arch-inspector-layers">
      <div className="arch-inspector-head">
        <div className="arch-inspector-badges">
          <span className={`arch-badge tone-${layer.tone}`}>{layer.tier}</span>
          {activePkg && <code className="arch-focus-code">{activePkg.name}</code>}
        </div>
        <h3>{layer.title[locale]}</h3>
        <p>{layer.tagline[locale]}</p>
      </div>

      <section className="arch-detail-block">
        <h4>{isEn ? 'Real Responsibilities' : '真实职责与模块分工'}</h4>
        <ul className="arch-bullet-list">
          {layer.responsibilities[locale].map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </section>

      <section className="arch-detail-block">
        <h4>{isEn ? 'Key Exports & Entry Points' : '核心导出与接入入口'}</h4>
        <div className="arch-code-pills">
          {layer.exportsList.map((entry) => (
            <code key={entry}>{entry}</code>
          ))}
        </div>
      </section>

      <section className="arch-redline-box">
        <div className="arch-redline-head">
          <Icon name="shield" size={13} />
          <strong>{isEn ? 'Architectural Boundary Redline' : '架构边界红线'}</strong>
        </div>
        <p>{layer.boundaryRedline[locale]}</p>
      </section>

      {layer.id === 'extensions' && (
        <section className="arch-detail-block">
          <div className="arch-plugin-head">
            <h4>{isEn ? '10 Official PierPlugin v1 Packages' : '10 大官方插件矩阵（按需加载）'}</h4>
            <span className="arch-meta-pill">{isEn ? '0 loaded by default' : '默认 0 插件'}</span>
          </div>
          <div className="arch-plugin-grid">
            {officialPlugins.map((plugin) => (
              <div key={plugin.id} className="arch-plugin-item">
                <div className="arch-plugin-item-top">
                  <Icon name={plugin.icon} size={12} />
                  <code>{plugin.id}</code>
                </div>
                <p>{plugin.summary[locale]}</p>
              </div>
            ))}
          </div>
        </section>
      )}

      <div className="arch-inspector-footer">
        <ArchDocAction
          slug={layer.docSlug}
          label={layer.docLabel[locale]}
          locale={locale}
          visibleDocBySlug={visibleDocBySlug}
          onNavigateDoc={onNavigateDoc}
        />
      </div>
    </div>
  );
}

export function TopologyCanvas({
  locale,
  nodes = topologyNodes,
  flowHops = topologyFlowHops,
  selectedNodeId,
  onSelectNode,
}: {
  locale: UiLocale;
  nodes?: readonly TopologyNode[];
  flowHops?: readonly TopologyHop[];
  selectedNodeId: TopologyNodeId;
  onSelectNode: (nodeId: TopologyNodeId) => void;
}) {
  const isEn = locale === 'en';
  const activeIndex = nodes.findIndex((item) => item.id === selectedNodeId);
  const activeHop = flowHops[Math.max(0, activeIndex)] ?? flowHops[0];

  const isReached = (index: number) => index <= activeIndex;

  const nodeButton = (node: TopologyNode, index: number, extra?: ReactNode) => {
    const isSelected = node.id === selectedNodeId;
    return (
      <button
        type="button"
        className={
          'arch-topo-node' +
          (isSelected ? ' is-selected' : '') +
          (isReached(index) ? ' is-reached' : '') +
          ` tone-${node.tone}`
        }
        data-testid={`arch-topo-node-${node.id}`}
        aria-pressed={isSelected}
        onClick={() => onSelectNode(node.id)}
      >
        <div className="arch-topo-node-head">
          <span className="arch-step-badge">{node.step}</span>
          <span className="arch-node-icon">
            <Icon name={node.icon} size={14} />
          </span>
          <div className="arch-topo-node-titles">
            <strong>{node.title[locale]}</strong>
            <span>{node.subtitle[locale]}</span>
          </div>
        </div>
        {extra}
        <div className="arch-tag-row">
          {node.protocolTags.map((tag) => (
            <span key={tag} className="arch-proto-tag">
              {tag}
            </span>
          ))}
        </div>
      </button>
    );
  };

  const edgeStrip = (edgeIndex: number, label: string) => {
    const active = edgeIndex < activeIndex;
    const current = edgeIndex === activeIndex - 1;
    return (
      <div
        className={'arch-topo-edge' + (active ? ' is-active' : '') + (current ? ' is-current' : '')}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 26" className="arch-edge-svg" width="24" height="26">
          <line x1="12" y1="0" x2="12" y2="21" className="arch-edge-line" />
          <path d="M7 16 L12 22 L17 16" className="arch-edge-arrow" />
        </svg>
        <span className="arch-edge-pill">{label}</span>
      </div>
    );
  };

  return (
    <div className="arch-canvas-card" data-testid="arch-view-topology">
      <div className="arch-canvas-head">
        <span className="arch-kicker">
          <Icon name="network" size={13} />
          <span>{isEn ? 'Live Request Path Walkthrough' : '真实跨设备请求链路高亮'}</span>
        </span>
        <span className="arch-meta-pill">
          {isEn
            ? `Hop ${activeIndex + 1} / ${nodes.length}`
            : `第 ${activeIndex + 1} / ${nodes.length} 跳`}
        </span>
      </div>

      <div
        className="arch-hop-strip"
        role="group"
        aria-label={isEn ? 'Request path steps' : '请求路径步骤'}
      >
        {flowHops.map((hop, idx) => (
          <button
            key={hop.id}
            type="button"
            className={
              'arch-hop-chip' +
              (hop.nodeId === selectedNodeId ? ' is-active' : '') +
              (idx < activeIndex ? ' is-passed' : '')
            }
            data-testid={`arch-hop-${hop.index}`}
            aria-pressed={hop.nodeId === selectedNodeId}
            onClick={() => onSelectNode(hop.nodeId)}
          >
            <span className="arch-hop-num">{hop.index}</span>
            <span>{hop.label[locale]}</span>
          </button>
        ))}
      </div>

      <div className="arch-hop-banner">
        <span className="arch-live-dot" aria-hidden="true" />
        <span>{activeHop.edgeNote[locale]}</span>
      </div>

      <div className="arch-topo-diagram">
        {nodeButton(nodes[0]!, 0)}
        {edgeStrip(0, 'HTTP / SSE / WebSocket')}
        {nodeButton(nodes[1]!, 1)}
        {edgeStrip(1, isEn ? 'Outbound Pinned WSS' : '出站证书固定 WSS')}
        {nodeButton(nodes[2]!, 2)}
        {edgeStrip(2, isEn ? 'JSON-RPC + Streams' : 'JSON-RPC + 双向数据流')}
        {nodeButton(
          nodes[3]!,
          3,
          <div className="arch-sub-grid">
            <div className="arch-sub-box">
              <strong>Mac Workstation</strong>
              <span>{isEn ? 'Origin history & write lock' : '本机原生历史与写锁'}</span>
            </div>
            <div className="arch-sub-box">
              <strong>Linux Devbox</strong>
              <span>{isEn ? 'Origin history & write lock' : '本机原生历史与写锁'}</span>
            </div>
          </div>,
        )}
        {edgeStrip(3, '0600 Unix Socket (runtime-broker.sock)')}
        {nodeButton(nodes[4]!, 4)}
        {edgeStrip(4, isEn ? 'Per-Runtime Adapter Boundary' : '按运行时隔离适配器边界')}
        {nodeButton(
          nodes[5]!,
          5,
          <div className="arch-agent-strip">
            <span>Codex CLI</span>
            <span>Claude Code</span>
            <span>Agy CLI &amp; App</span>
            <span>ACP</span>
          </div>,
        )}
      </div>
    </div>
  );
}

export function TopologyInspector({
  locale,
  node,
  visibleDocBySlug,
  onNavigateDoc,
}: {
  locale: UiLocale;
  node: TopologyNode;
  visibleDocBySlug?: ReadonlyMap<DocSlug, DocNavItem>;
  onNavigateDoc: (slug: DocSlug) => void;
}) {
  const isEn = locale === 'en';
  return (
    <div className="arch-inspector-body" data-testid="arch-inspector-topology">
      <div className="arch-inspector-head">
        <div className="arch-inspector-badges">
          <span className={`arch-badge tone-${node.tone}`}>
            {isEn ? `Hop ${node.step}` : `节点 ${node.step}`}
          </span>
          {node.protocolTags.slice(0, 2).map((tag) => (
            <code key={tag} className="arch-focus-code">
              {tag}
            </code>
          ))}
        </div>
        <h3>{node.title[locale]}</h3>
        <p>{node.subtitle[locale]}</p>
      </div>

      <div className="arch-triad-list">
        <section className="arch-triad-card">
          <div className="arch-triad-label">
            <Icon name="layers" size={13} />
            <strong>{isEn ? 'What It Owns' : '管什么'}</strong>
          </div>
          <p>{node.owns[locale]}</p>
        </section>

        <section className="arch-triad-card">
          <div className="arch-triad-label">
            <Icon name="folder" size={13} />
            <strong>{isEn ? 'What It Stores' : '存什么'}</strong>
          </div>
          <p>{node.stores[locale]}</p>
        </section>

        <section className="arch-triad-card is-failure">
          <div className="arch-triad-label">
            <Icon name="alert" size={13} />
            <strong>{isEn ? 'If It Fails' : '挂了会怎样'}</strong>
          </div>
          <p>{node.onFailure[locale]}</p>
        </section>
      </div>

      <section className="arch-detail-block">
        <h4>{isEn ? 'Design Guarantees' : '关键工程细节'}</h4>
        <ul className="arch-bullet-list">
          {node.highlights[locale].map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </section>

      <div className="arch-inspector-footer">
        <ArchDocAction
          slug={node.docSlug}
          label={node.docLabel[locale]}
          locale={locale}
          visibleDocBySlug={visibleDocBySlug}
          onNavigateDoc={onNavigateDoc}
        />
      </div>
    </div>
  );
}
