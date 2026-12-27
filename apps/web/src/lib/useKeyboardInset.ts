import { useEffect, type RefObject } from "react";

type VisibleArea = { height: number; offsetTop: number; scale: number };

/** How much of a full-height surface is hidden above and below the visible area, in CSS pixels. */
export function hiddenEdges(surfaceHeight: number, visible: VisibleArea) {
  // Pinch zoom also shrinks the visible area, but nothing covers the page then.
  if (visible.scale > 1.01) return { top: 0, bottom: 0 };
  return { top: Math.max(0, Math.round(visible.offsetTop)), bottom: Math.max(0, Math.round(surfaceHeight - visible.height - visible.offsetTop)) };
}

/**
 * Phones draw the virtual keyboard over the page without changing 100dvh. This publishes the covered space on a
 * full-height element as --viewport-top and --keyboard-inset, so its styles can keep the content in view.
 */
export function useKeyboardInset(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const element = ref.current;
    const viewport = window.visualViewport;
    if (!element || !viewport) return;
    let previous = "";
    const update = () => {
      const { top, bottom } = hiddenEdges(element.getBoundingClientRect().height, viewport);
      if (`${top}/${bottom}` === previous) return;
      previous = `${top}/${bottom}`;
      element.style.setProperty("--viewport-top", `${top}px`);
      element.style.setProperty("--keyboard-inset", `${bottom}px`);
      const focused = document.activeElement;
      if (bottom > 0 && element.contains(focused) && focused?.matches("input, textarea, select")) focused.scrollIntoView({ block: "nearest" });
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => { viewport.removeEventListener("resize", update); viewport.removeEventListener("scroll", update); };
  }, [ref]);
}
