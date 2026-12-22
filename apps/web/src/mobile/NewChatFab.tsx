import { useLocale } from '../i18n.tsx';
import { Icon } from '../Icon.tsx';

/**
 * Thumb-zone primary action on the mobile list root. It enters the compose
 * layer through the same navigation fact source as the sidebar "new chat"
 * button; it never creates a session itself.
 */
export function NewChatFab({ onClick, onPrewarm }: { onClick(): void; onPrewarm?(): void }) {
  const { isEn } = useLocale();
  const label = isEn ? 'New chat' : '新对话';
  return (
    <button
      type="button"
      className="mobile-new-chat-fab"
      data-testid="mobile-new-chat-fab"
      aria-label={label}
      onPointerDown={onPrewarm}
      onTouchStart={onPrewarm}
      onClick={onClick}
    >
      <Icon name="plus" size={20} />
      <span>{label}</span>
    </button>
  );
}
