import Markdown, { type Components } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkMath from 'remark-math';
import remarkGfm from 'remark-gfm';
type RemarkPlugins = NonNullable<React.ComponentProps<typeof Markdown>['remarkPlugins']>;
const defaultRemarkPlugins: RemarkPlugins = [remarkGfm, remarkMath];
const rehypePlugins: NonNullable<React.ComponentProps<typeof Markdown>['rehypePlugins']> = [
  [rehypeKatex, { output: 'mathml', trust: false, maxSize: 20, maxExpand: 500 }],
];
export default function MathMarkdown({
  source,
  components,
  urlTransform,
  extraRemarkPlugins,
}: {
  source: string;
  components: Components;
  urlTransform?: (url: string) => string;
  extraRemarkPlugins?: RemarkPlugins;
}) {
  const plugins = extraRemarkPlugins?.length
    ? [...defaultRemarkPlugins, ...extraRemarkPlugins]
    : defaultRemarkPlugins;
  return (
    <Markdown
      components={components}
      remarkPlugins={plugins}
      rehypePlugins={rehypePlugins}
      urlTransform={urlTransform}
    >
      {source}
    </Markdown>
  );
}
