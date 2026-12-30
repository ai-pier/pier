import type { ReactNode } from 'react';
import type { Detail } from '@ai-pier/core';
import { useSubmissionPreviews } from './useSessionSend.ts';

export function SubmissionHandoff({
  detail,
  detailUpdatedAt,
  children,
}: {
  detail: Detail;
  detailUpdatedAt?: number;
  children(view: ReturnType<typeof useSubmissionPreviews>): ReactNode;
}) {
  return children(useSubmissionPreviews(detail, { detailUpdatedAt }));
}
