import { useState, type ReactNode } from 'react';

const SLIDE_SPLIT_RE = /(?:^|\r?\n)[ \t]*<!--\s*slide\s*-->[ \t]*(?:\r?\n|$)/i;

export function splitCarouselSlides(source: string): string[] {
  return source
    .split(SLIDE_SPLIT_RE)
    .map((slide) => slide.trim())
    .filter((slide) => slide.length > 0);
}

export function MarkdownCarousel({
  source,
  renderSlide,
}: {
  source: string;
  renderSlide: (markdown: string) => ReactNode;
}) {
  const slides = splitCarouselSlides(source);
  const [index, setIndex] = useState(0);
  if (slides.length === 0) return null;
  const active = Math.min(index, slides.length - 1);

  return (
    <div className="markdown-carousel" data-testid="markdown-carousel">
      {slides.length > 1 && (
        <div className="markdown-carousel-bar">
          <span className="markdown-carousel-count" data-testid="markdown-carousel-count">
            {active + 1} / {slides.length}
          </span>
          <div className="markdown-carousel-dots" role="tablist" aria-label="Slides">
            {slides.map((_, idx) => (
              <button
                key={idx}
                type="button"
                role="tab"
                aria-selected={idx === active}
                aria-label={`Slide ${idx + 1}`}
                className={`markdown-carousel-dot${idx === active ? ' is-active' : ''}`}
                onClick={() => setIndex(idx)}
              />
            ))}
          </div>
          <div className="markdown-carousel-nav">
            <button
              type="button"
              className="markdown-carousel-btn"
              aria-label="Previous slide"
              disabled={active === 0}
              onClick={() => setIndex((i) => Math.max(0, i - 1))}
            >
              ‹
            </button>
            <button
              type="button"
              className="markdown-carousel-btn"
              aria-label="Next slide"
              disabled={active >= slides.length - 1}
              onClick={() => setIndex((i) => Math.min(slides.length - 1, i + 1))}
            >
              ›
            </button>
          </div>
        </div>
      )}
      <div key={active} className="markdown-carousel-stage" data-testid="markdown-carousel-slide">
        {renderSlide(slides[active]!)}
      </div>
    </div>
  );
}
