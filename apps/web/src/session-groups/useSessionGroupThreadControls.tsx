import { useMemo, useState } from 'react';
import type { Session, SessionGroup } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { SessionGroupSwitcher } from './SessionGroupSwitcher.tsx';
import { AddGroupMemberDialog } from './AddGroupMemberDialog.tsx';

export function useSessionGroupThreadControls({
  client,
  session,
  catalogSessions,
  sessionGroupsBySession,
  disabled,
  onSelectSession,
}: {
  client: PierClient;
  session?: Session;
  catalogSessions: readonly Session[];
  sessionGroupsBySession?: ReadonlyMap<string, SessionGroup>;
  disabled?: boolean;
  onSelectSession?(sessionId: string): void;
}) {
  const [addOpen, setAddOpen] = useState(false);
  const group = session ? sessionGroupsBySession?.get(session.id) : undefined;
  const groupedSessionIds = useMemo(() => {
    const ids = new Set<string>();
    if (sessionGroupsBySession) {
      for (const sid of sessionGroupsBySession.keys()) ids.add(sid);
    }
    return ids;
  }, [sessionGroupsBySession]);

  const openAdd = disabled ? undefined : () => setAddOpen(true);

  const switcher =
    session && !disabled ? (
      <SessionGroupSwitcher
        client={client}
        session={session}
        group={group}
        catalogSessions={catalogSessions}
        onSelectSession={onSelectSession}
        onOpenAddMember={openAdd}
      />
    ) : null;

  const dialog =
    session && !disabled ? (
      <AddGroupMemberDialog
        open={addOpen}
        client={client}
        sourceSession={session}
        group={group}
        allSessions={catalogSessions}
        groupedSessionIds={groupedSessionIds}
        onClose={() => setAddOpen(false)}
        onCompleted={(nextId) => onSelectSession?.(nextId)}
      />
    ) : null;

  return { group, openAdd, switcher, dialog };
}
