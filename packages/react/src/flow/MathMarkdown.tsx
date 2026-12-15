import Markdown, { type Components } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkMath from 'remark-math';
import remarkGfm from 'remark-gfm';
const remarkPlugins = [remarkGfm, remarkMath];
const rehypePlugins: NonNullable<React.ComponentProps<typeof Markdown>['rehypePlugins']> = [
  [rehypeKatex, { output: 'mathml', trust: false, maxSize: 20, maxExpand: 500 }],
];
export default function MathMarkdown({
  source,
  components,
}: {
  source: string;
  components: Components;
}) {
  return (
    <Markdown components={components} remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins}>
      {source}
    </Markdown>
  );
}
