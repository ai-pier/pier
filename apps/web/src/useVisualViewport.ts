import { useLayoutEffect } from 'react';

/** The workbench owns the page, including fixed drawers and top-layer dialogs. */
export function useVisualViewport() {
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;

    const { body, documentElement } = document;
    let frame = 0;
    function reset() {
      if (!body.hasAttribute('data-pier-vv')) return;
      body.removeAttribute('data-pier-vv');
      body.style.removeProperty('--pier-vv-height');
      body.style.removeProperty('--pier-vv-top');
    }
    const sync = () => {
      frame = 0;
      const { height, offsetTop, scale } = viewport;
      // Leave native layout resizing and pinch zoom alone. The keyboard can
      // resize and pan the visual viewport independently of focus or blur.
      // clientHeight is integer CSS pixels, visualViewport.height can be fractional.
      if (
        scale !== 1 ||
        height <= 0 ||
        (!offsetTop && Math.round(height) >= documentElement.clientHeight)
      ) {
        reset();
        return;
      }
      body.toggleAttribute('data-pier-vv', true);
      body.style.setProperty('--pier-vv-height', `${height}px`);
      body.style.setProperty('--pier-vv-top', `${offsetTop}px`);
    };
    function schedule() {
      if (!frame) frame = requestAnimationFrame(sync);
    }
    sync();
    viewport.addEventListener('resize', schedule);
    viewport.addEventListener('scroll', schedule);
    window.addEventListener('resize', schedule);
    window.addEventListener('pageshow', schedule);
    return () => {
      viewport.removeEventListener('resize', schedule);
      viewport.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('pageshow', schedule);
      cancelAnimationFrame(frame);
      reset();
    };
  }, []);
}
