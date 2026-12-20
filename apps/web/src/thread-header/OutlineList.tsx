import { useLocale } from '../i18n.tsx';
import type { userPrompts } from '../Thread.tsx';

export type OutlineProps = {
  prompts: ReturnType<typeof userPrompts>;
  onJump(id: string): void;
};

export function OutlineList({ prompts, onJump }: OutlineProps) {
  const { isEn } = useLocale();
  return (
    <nav className="thread-outline" aria-label={isEn ? 'Turn outline' : '对话目录'}>
      {prompts.map((prompt, index) => (
        <button type="button" key={prompt.id} onClick={() => onJump(prompt.id)}>
          <small>{index + 1}</small>
          <span>{prompt.text}</span>
        </button>
      ))}
    </nav>
  );
}
