import { useCallback, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { SessionRenameDialog, type SessionRenameDialogProps } from '@ai-pier/react';
import type { PierClient } from '@ai-pier/sdk';
import type { Session } from '@ai-pier/core';
import { pierKeys } from '../pier-cache.ts';

type RenameLocale = SessionRenameDialogProps['locale'];
type RenameTheme = SessionRenameDialogProps['theme'];

export function useSessionRenameDialog(
  api: PierClient,
  locale: RenameLocale,
  theme: RenameTheme,
  session: Session | undefined,
): { openRename: () => void; dialog: ReactNode } {
  const cache = useQueryClient();
  const [open, setOpen] = useState(false);
  const openRename = useCallback(() => setOpen(true), []);
  const renameSession = useCallback(
    async (id: string, title: string | null) => {
      await api.renameSession(id, title);
      await Promise.all([
        cache.invalidateQueries({ queryKey: pierKeys.catalog }),
        cache.invalidateQueries({ queryKey: pierKeys.session(id) }),
      ]);
    },
    [api, cache],
  );

  const dialog =
    open && session ? (
      <SessionRenameDialog
        session={session}
        locale={locale}
        theme={theme}
        rename={renameSession}
        close={() => setOpen(false)}
      />
    ) : null;

  return { openRename, dialog };
}
