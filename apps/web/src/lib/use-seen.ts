import { useEffect, useState, type RefObject } from "react";

/**
 * False until most of the element has been on screen once, for motion that plays a single time.
 * Always true where motion is unwanted or can't be timed, so the finished state shows.
 */
export function useSeen(element: RefObject<Element | null>, threshold = 0.4): boolean {
  const [seen, setSeen] = useState(true);
  useEffect(() => {
    if (!element.current || typeof IntersectionObserver === "undefined") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    setSeen(false);
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        setSeen(true);
        observer.disconnect();
      },
      { threshold },
    );
    observer.observe(element.current);
    return () => observer.disconnect();
  }, [element, threshold]);
  return seen;
}
