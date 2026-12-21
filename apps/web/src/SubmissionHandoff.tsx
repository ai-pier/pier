import type { ReactNode } from 'react';
import type { Detail } from '@ai-pier/core';
import { useSubmissionPreviews } from './useSessionSend.ts';

export function SubmissionHandoff({
  detail,
  children,
}: {
  detail: Detail;
  children(view: ReturnType<typeof useSubmissionPreviews>): ReactNode;
}) {
  return children(useSubmissionPreviews(detail));
}
