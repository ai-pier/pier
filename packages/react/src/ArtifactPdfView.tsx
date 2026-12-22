import { useEffect, useState } from 'react';

function formatByteSize(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function ArtifactPdfView({
  dataBase64,
  mimeType,
  name,
  size,
  locale,
}: {
  dataBase64: string;
  mimeType: string;
  name: string;
  size?: number;
  locale: 'zh' | 'en';
}) {
  const isEn = locale === 'en';
  const [objectUrl, setObjectUrl] = useState<string>('');
  const [decodeFailed, setDecodeFailed] = useState(false);
  const [frameFailed, setFrameFailed] = useState(false);

  useEffect(() => {
    setDecodeFailed(false);
    setFrameFailed(false);
    if (!dataBase64) {
      setDecodeFailed(true);
      setObjectUrl('');
      return;
    }
    try {
      const binary = atob(dataBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: mimeType || 'application/pdf' });
      const url = URL.createObjectURL(blob);
      setObjectUrl(url);
      return () => URL.revokeObjectURL(url);
    } catch {
      setDecodeFailed(true);
      setObjectUrl('');
    }
  }, [dataBase64, mimeType]);

  if (decodeFailed) {
    return (
      <div className="pier-artifact-state" role="alert" data-testid="artifact-pdf-error">
        <p>{isEn ? 'Failed to decode PDF data.' : 'PDF 数据解码失败。'}</p>
      </div>
    );
  }
  if (!objectUrl) return null;

  const sizeLabel = formatByteSize(size);
  const downloadName = name.toLowerCase().endsWith('.pdf') ? name : `${name}.pdf`;

  return (
    <div className="pier-artifact-pdf-stage" data-testid="artifact-pdf-preview">
      <div className="pier-artifact-pdf-bar" data-testid="artifact-pdf-bar">
        <div className="pier-artifact-pdf-meta">
          <span className="pier-artifact-pdf-badge" aria-hidden="true">
            PDF
          </span>
          <span className="pier-artifact-pdf-name" title={name}>
            {name}
          </span>
          {sizeLabel && <span className="pier-artifact-pdf-size">{sizeLabel}</span>}
        </div>
        <div className="pier-artifact-pdf-actions">
          <a
            href={objectUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="pier-artifact-pdf-btn"
            data-testid="artifact-pdf-open"
          >
            {isEn ? 'Open in new tab' : '新标签打开'}
          </a>
          <a
            href={objectUrl}
            download={downloadName}
            className="pier-artifact-pdf-btn is-primary"
            data-testid="artifact-pdf-download"
          >
            {isEn ? 'Download PDF' : '下载 PDF'}
          </a>
        </div>
      </div>
      <div className="pier-artifact-pdf-hint" data-testid="artifact-pdf-fallback-hint">
        {isEn
          ? 'If your browser (especially on mobile) cannot preview PDFs inline, open in a new tab or download above.'
          : '若当前浏览器（尤其是移动端）不支持内联预览 PDF，请直接点击上方「新标签打开」或「下载 PDF」。'}
      </div>
      <div className="pier-artifact-pdf-frame-wrap">
        {frameFailed ? (
          <div
            className="pier-artifact-pdf-fallback"
            role="status"
            data-testid="artifact-pdf-fallback"
          >
            <p>
              {isEn
                ? 'Inline PDF preview could not be loaded in this browser.'
                : '当前浏览器未能加载内联 PDF 预览，可直接新开或下载查看。'}
            </p>
            <div className="pier-artifact-pdf-actions">
              <a
                href={objectUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="pier-artifact-pdf-btn"
              >
                {isEn ? 'Open in new tab' : '新标签打开'}
              </a>
              <a
                href={objectUrl}
                download={downloadName}
                className="pier-artifact-pdf-btn is-primary"
              >
                {isEn ? 'Download PDF' : '下载 PDF'}
              </a>
              <button
                type="button"
                className="pier-artifact-pdf-btn"
                onClick={() => setFrameFailed(false)}
              >
                {isEn ? 'Retry preview' : '重试预览'}
              </button>
            </div>
          </div>
        ) : (
          <iframe
            className="pier-artifact-pdf-iframe"
            data-testid="artifact-pdf-iframe"
            title={name}
            src={objectUrl}
            onError={() => setFrameFailed(true)}
          />
        )}
      </div>
    </div>
  );
}
