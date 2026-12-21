import type { MouseEvent } from "react";
import { mentionedUser } from "../matrix/mentions";

/**
 * The person a plain click on a mention (a matrix.to link to them) is for,
 * or null: other links, other buttons and modified clicks are left alone.
 */
export function personClicked(e: MouseEvent): string | null {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return null;
  const a = (e.target as Element).closest?.("a[href]");
  return a ? mentionedUser(a.getAttribute("href")!) : null;
}
