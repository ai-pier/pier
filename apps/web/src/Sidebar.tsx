import { useQueryClient } from '@tanstack/react-query';
import { PierSessionSidebar, type PierSessionSidebarProps } from '@ai-pier/react/shell';
import { useLocale } from './i18n.tsx';
import { pierKeys } from './pier-cache.ts';
import { problem } from './environment.ts';

export function Sidebar(props: PierSessionSidebarProps) {
  const cache = useQueryClient();
  const { locale } = useLocale();
  return (
    <PierSessionSidebar
      {...props}
      className="sidebar"
      locale={locale}
      resizable
      showPluginOverlays={false}
      onRenameSession={async (id, title) => {
        try {
          await props.client.renameSession(id, title);
        } catch (error) {
          throw new Error(problem(error), { cause: error });
        }
        await Promise.all([
          cache.invalidateQueries({ queryKey: pierKeys.catalog }),
          cache.invalidateQueries({ queryKey: pierKeys.session(id) }),
        ]);
      }}
      onArchiveSession={
        props.client.setSessionArchived
          ? async (id, archived) => {
              try {
                await props.client.setSessionArchived!(id, archived);
              } catch (error) {
                throw new Error(problem(error), { cause: error });
              }
              await Promise.all([
                cache.invalidateQueries({ queryKey: pierKeys.catalog }),
                cache.invalidateQueries({ queryKey: pierKeys.session(id) }),
              ]);
            }
          : undefined
      }
    />
  );
}
