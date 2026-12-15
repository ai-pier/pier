import { useEffect, useId, useRef, useState } from 'react';

// All diagrams share Mermaid's module-scoped configuration. SVG is displayed as an inert image.
const load = async () => {
  const { default: mermaid } = await import('mermaid');
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    theme: 'neutral',
    secure: [
      'secure',
      'securityLevel',
      'startOnLoad',
      'maxTextSize',
      'suppressErrorRendering',
      'htmlLabels',
      'flowchart',
      'dompurifyConfig',
    ],
  });
  return mermaid;
};
let renderer: ReturnType<typeof load> | undefined;
export function Diagram({ code }: { code: string }) {
  const staging = useRef<HTMLDivElement>(null);
  const id = 'ai-pier-mermaid-' + useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [result, setResult] = useState<{ source: string; image?: string; error?: string }>();
  useEffect(() => {
    let current = true;
    renderer ??= load();
    void renderer
      .then(async (m) => {
        if (!current || !staging.current) return;
        const { svg } = await m.render(id, code, staging.current);
        if (current)
          setResult({
            source: code,
            image: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg),
          });
      })
      .catch((e) => {
        if (current)
          setResult({ source: code, error: e instanceof Error ? e.message : '无法解析图表' });
      });
    return () => {
      current = false;
    };
  }, [id, code]);
  const shown = result?.source === code ? result : undefined;
  return (
    <figure className="flow-diagram" data-testid="mermaid">
      <div aria-hidden="true" className="flow-diagram-stage" ref={staging} />
      {shown?.image ? (
        <img src={shown.image} alt="Mermaid 图表" />
      ) : (
        <p role="status">{shown?.error ? '图表解析失败' : '正在绘制图表…'}</p>
      )}
      <details>
        <summary>{shown?.error ? '查看错误和图表源码' : '图表源码'}</summary>
        {shown?.error && <p>{shown.error}</p>}
        <pre>{code}</pre>
      </details>
    </figure>
  );
}
