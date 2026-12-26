import { useLayoutEffect, useRef } from "react";

/** Centres the active tab of a horizontally scrolling strip on mount and whenever `active` changes. */
export function useActiveInView<T extends HTMLElement>(active: string) {
  const strip = useRef<T>(null);
  useLayoutEffect(() => {
    const element = strip.current;
    const tab = element?.querySelector<HTMLElement>('[aria-current="page"], [aria-selected="true"]');
    if (!element || !tab) return;
    // Moves only the strip: scrollIntoView would also scroll the page vertically.
    const stripBox = element.getBoundingClientRect();
    const tabBox = tab.getBoundingClientRect();
    element.scrollLeft += tabBox.left + tabBox.width / 2 - (stripBox.left + stripBox.width / 2);
  }, [active]);
  return strip;
}
