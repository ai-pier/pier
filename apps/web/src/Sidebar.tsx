import { useQueryClient } from '@tanstack/react-query';
import { PierSessionSidebar, type PierSessionSidebarProps } from '@ai-pier/react/shell';
import { usePaletteCommands } from './CommandPalette.tsx';
import { useLocale } from './i18n.tsx';
import { pierKeys } from './pier-cache.ts';
import { problem } from './environment.ts';
import { useWorkspaceViewPartition } from './useWorkspaceViewPartition.ts';

export interface WorkspaceSidebarProps extends PierSessionSidebarProps {
  view: string;
  onChangeView(view: string): void;
}

export function Sidebar({
  view,
  onChangeView,
  searchCommands,
  onOpenCommandBar,
  handleSearchShortcut,
  ...props
}: WorkspaceSidebarProps) {
  const cache = useQueryClient();
  const { locale } = useLocale();
  const { secondaryPluginViews } = useWorkspaceViewPartition(view);
  const paletteCommands = usePaletteCommands(secondaryPluginViews, onChangeView);
  return (
    <PierSessionSidebar
      {...props}
      className="sidebar"
      locale={locale}
      resizable
      showPluginOverlays={false}
      searchCommands={searchCommands ?? paletteCommands}
      onOpenCommandBar={onOpenCommandBar}
      handleSearchShortcut={handleSearchShortcut ?? false}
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
