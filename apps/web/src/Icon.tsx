import {
  Icon as WorkbenchIcon,
  hasIconName as hasWorkbenchIconName,
  type IconName as WorkbenchIconName,
} from '@ai-pier/react/workbench';

export type IconName = WorkbenchIconName | 'sliders';

export function hasIconName(name: string | undefined): name is IconName {
  return name === 'sliders' || hasWorkbenchIconName(name);
}

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  if (name === 'sliders') {
    return (
      <svg
        aria-hidden="true"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6" />
      </svg>
    );
  }
  return <WorkbenchIcon name={name} size={size} />;
}
