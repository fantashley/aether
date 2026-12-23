import { useEffect, type RefObject } from "react";

/** Of the dialogs open, the last in the page is the one on top. */
const onTop = (box: HTMLElement) => [...document.querySelectorAll('[aria-modal="true"]')].at(-1) === box;

/**
 * A dialog over everything: takes focus as it opens, keeps it while it's the
 * one on top, whatever else tries to take it (a menu giving it back as it
 * closes, or a dialog under this one, say), and gives it back at the end.
 *
 * `onClose`: what Escape does; null for nothing. `first`: what has focus to
 * begin with, its first control or the dialog itself (which needs a
 * tabIndex): for one that opens by itself, so that a key already on its way
 * presses nothing in it.
 */
export function useModal(dialog: RefObject<HTMLElement | null>, onClose: (() => void) | null, returnFocus: HTMLElement | null, first: "control" | "dialog" = "control") {
  useEffect(() => {
    const box = dialog.current!;
    const items = () => [...box.querySelectorAll<HTMLElement>("input:not(:disabled), button:not(:disabled)")];
    const start = () => (first === "dialog" ? box : (items()[0] ?? box));
    let last: HTMLElement = box.contains(document.activeElement) ? (document.activeElement as HTMLElement) : start();
    // What had it may have gone, or be disabled while it works: then the
    // start, or the dialog, and at the very least nothing outside it.
    const take = () => {
      for (const el of [last, start(), box]) {
        el.focus();
        if (box.contains(document.activeElement)) return;
      }
      (document.activeElement as HTMLElement | null)?.blur();
    };
    take();
    const onFocus = (e: FocusEvent) => {
      const to = e.target as HTMLElement;
      if (box.contains(to)) last = to;
      else if (onTop(box)) take();
    };
    // First of all, so Escape closes this and nothing under it (a thread, say).
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || !onTop(box)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose?.();
      } else if (e.key === "Tab") {
        const all = items();
        const i = all.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        (all[(i < 0 ? 0 : i + (e.shiftKey ? -1 : 1) + all.length) % all.length] ?? box).focus();
      }
    };
    document.addEventListener("focusin", onFocus);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("focusin", onFocus);
      window.removeEventListener("keydown", onKey, true);
      if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    };
  }, [dialog, onClose, returnFocus, first]);
}
