import { useCallback } from "react";

// A callback ref follows the keyed details across navigation and only listens
// while the disclosure is mounted. Native summary toggling stays untouched.
export function useDismissibleDetails() {
  return useCallback((element: HTMLDetailsElement | null) => {
    if (!element) return;
    const outside = (event: PointerEvent) => {
      if (element.open && !element.contains(event.target as Node)) element.open = false;
    };
    const escape = (event: KeyboardEvent) => {
      if (!element.open || event.key !== "Escape" || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      const focusInside = element.contains(document.activeElement);
      element.open = false;
      if (focusInside) element.querySelector("summary")?.focus();
    };
    const activate = (event: MouseEvent) => {
      if (!element.open || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (link instanceof HTMLAnchorElement && link.origin === location.origin && link.pathname === location.pathname && link.search === location.search) {
        element.open = false;
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    element.addEventListener("click", activate);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
      element.removeEventListener("click", activate);
    };
  }, []);
}
