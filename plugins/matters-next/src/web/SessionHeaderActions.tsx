import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { PierWebSlotContexts } from '@ai-pier/core/plugin';
import { isOpenDelegation } from './api.ts';
import { Icon } from './Icon.tsx';
import type { MattersWebStore } from './store.ts';

export function SessionHeaderActions({
  store,
  context,
}: {
  store: MattersWebStore;
  context: PierWebSlotContexts['session.header.actions'];
}) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const { session, isEn } = context;
  const menuRef = useRef<HTMLDetailsElement>(null);

  const binding = useMemo(
    () => snap.bindings.find((b) => b.sessionId === session.id),
    [snap.bindings, session.id],
  );
  const matter = binding ? snap.matters.find((m) => m.id === binding.matterId) : undefined;
  const openDelegation = useMemo(
    () => store.getOpenDelegationForChild(session.id, binding?.matterId),
    [store, session.id, binding?.matterId, snap.delegations],
  );
  const latestDelegation = useMemo(
    () => store.getDelegationForChild(session.id, binding?.matterId),
    [store, session.id, binding?.matterId, snap.delegations],
  );
  const childDelegations = useMemo(
    () =>
      snap.delegations.filter((d) => d.supervisorSessionId === session.id && isOpenDelegation(d)),
    [snap.delegations, session.id],
  );

  // Close menu when navigating to another session.
  useEffect(() => {
    if (menuRef.current) menuRef.current.open = false;
  }, [session.id]);

  // Close menu on outside click or Escape (capture phase so Escape only dismisses this menu,
  // without leaking to an outer narrow/mobile PierSidePane drawer, and without racing <details>'s async toggle event).
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current?.open && !menuRef.current.contains(event.target as Node)) {
        menuRef.current.open = false;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && menuRef.current?.open) {
        event.preventDefault();
        event.stopPropagation();
        menuRef.current.open = false;
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);

  if (!binding || !matter) return null;

  const isLead = binding.role === 'coordinator';
  const roleLabel = isLead
    ? isEn
      ? 'Lead'
      : '主控'
    : openDelegation?.status === 'paused-by-human'
      ? isEn
        ? 'Taken over'
        : '已接管'
      : openDelegation
        ? isEn
          ? 'Delegated'
          : '托管中'
        : latestDelegation?.status === 'completed'
          ? isEn
            ? 'Accepted'
            : '已验收'
          : latestDelegation?.status === 'cancelled'
            ? isEn
              ? 'Cancelled'
              : '已取消'
            : isEn
              ? 'Filed'
              : '仅归类';

  function closeMenu() {
    if (menuRef.current) menuRef.current.open = false;
  }

  return (
    <details className="head-menu mn-head-menu" ref={menuRef}>
      <summary
        className="mn-head-pill"
        data-testid="mn-header-matter"
        aria-label={`${matter.title} · ${roleLabel}`}
        title={`${matter.title} · ${roleLabel}`}
      >
        <Icon name="folder" size={12} />
        <span className="mn-head-pill-title">{matter.title}</span>
        <em className={'mn-head-pill-role' + (isLead ? ' is-lead' : '')}>{roleLabel}</em>
        {isLead && childDelegations.length > 0 && (
          <span
            className="mn-head-pill-count"
            title={
              isEn
                ? `${childDelegations.length} delegated task${childDelegations.length > 1 ? 's' : ''}`
                : `正在托管 ${childDelegations.length} 个干活对话`
            }
          >
            {childDelegations.length}
          </span>
        )}
      </summary>
      <nav aria-label={isEn ? 'Matter actions' : '事项操作'} data-testid="mn-header-matter-menu">
        <div className="mn-head-menu-meta">
          <strong>{matter.title}</strong>
          <span>
            {roleLabel}
            {isLead && childDelegations.length > 0
              ? isEn
                ? ` · ${childDelegations.length} active`
                : ` · 正在托管 ${childDelegations.length} 个干活对话`
              : ''}
          </span>
        </div>
        {isLead && (
          <button
            type="button"
            data-testid="mn-header-new-chat"
            onClick={() => {
              closeMenu();
              store.openMatterDetail(matter.id, 'new-session', session.id, session.id);
            }}
          >
            <small>+</small>
            <span>{isEn ? 'New chat' : '新建干活对话'}</span>
          </button>
        )}
        <button
          type="button"
          data-testid="mn-header-matter-detail"
          onClick={() => {
            closeMenu();
            store.openMatterDetail(
              matter.id,
              'memory',
              isLead ? session.id : undefined,
              session.id,
            );
          }}
        >
          <small>{isEn ? 'Open' : '详情'}</small>
          <span>{isEn ? 'Matter details' : '事项详情'}</span>
        </button>
      </nav>
    </details>
  );
}
