import type { Message } from '@ai-pier/core';
import type { LocalImagePreview, PierImageLoader, TurnImage } from '../image-loader.ts';
import type { PierLocale } from '../primitives/shared.ts';
import { TurnImages } from '../TurnImages.tsx';
import { resolveAttachmentPreview } from '../attachment-handoff/handoff-state.ts';
import { parseFileLink, type FileLinkRef } from './file-link.ts';
import { webLink } from './view-data.ts';

function Attachment({
  message,
  onOpenFile,
}: {
  message: Message;
  onOpenFile?: (ref: FileLinkRef) => void;
}) {
  const p = message.presentation;
  if (p?.kind !== 'attachment') return null;
  const name = p.name || message.text || '附件';
  const href = webLink(p.url);
  const fileRef = !href ? parseFileLink(p.url) : undefined;
  return (
    <div className="flow-attachment">
      <small>附件</small>
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer">
          {name}
        </a>
      ) : fileRef && onOpenFile ? (
        <button
          type="button"
          className="flow-file-chip"
          data-testid="file-link-chip"
          data-file-path={fileRef.path}
          title={fileRef.path}
          onClick={() => onOpenFile(fileRef)}
        >
          <span className="flow-file-chip-name">{fileRef.name}</span>
        </button>
      ) : (
        <span>{name}</span>
      )}
      {p.mediaType && <small>{p.mediaType}</small>}
    </div>
  );
}

export function FlowAttachments({
  items,
  client,
  sessionId,
  locale = 'zh',
  imagePreviews,
  onOpenFile,
}: {
  items: readonly Message[];
  client?: PierImageLoader;
  sessionId: string;
  locale?: PierLocale;
  imagePreviews?: ReadonlyMap<string, LocalImagePreview>;
  onOpenFile?: (ref: FileLinkRef) => void;
}) {
  const media = new Map<string, TurnImage>();
  const files: Message[] = [];
  for (const m of items) {
    if (m.presentation?.kind !== 'attachment') continue;
    const resolved = resolveAttachmentPreview(m, imagePreviews);
    if (resolved.imageKey && client) {
      media.set(resolved.imageKey, {
        imageKey: resolved.imageKey,
        name: m.presentation.name,
        ...(resolved.preview && { preview: resolved.preview }),
      });
    } else {
      files.push(m);
    }
  }
  return (
    <>
      {client && media.size > 0 && (
        <TurnImages
          client={client}
          sessionId={sessionId}
          images={[...media.values()]}
          locale={locale}
        />
      )}
      {files.map((m) => (
        <Attachment key={m.id} message={m} onOpenFile={onOpenFile} />
      ))}
    </>
  );
}
