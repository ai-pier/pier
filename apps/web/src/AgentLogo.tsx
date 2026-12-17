export { AgentLogo } from '@ai-pier/react/workbench';

export function BrandMark({ size = 24 }: { size?: number }) {
  return (
    <span className="brand-mark" aria-hidden="true" style={{ width: size, height: size }}>
      <svg viewBox="0 0 24 24" width={size * 0.66} height={size * 0.66} fill="none">
        <path
          d="M4.5 7.5 12 3.5l7.5 4v9L12 20.5l-7.5-4v-9Z"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
        <circle cx="12" cy="12" r="2.6" fill="currentColor" />
        <path
          d="M12 3.5v5.9M19.5 7.5l-5.2 3.1M4.5 16.5l5.2-3.1"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}
