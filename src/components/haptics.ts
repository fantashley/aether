import { isMobileApp, nativeHaptic } from "../native";

/**
 * A light haptic tap, where the device has one. The phone apps ask the system
 * for its own. Android browsers have the Vibration API. iOS Safari doesn't, but since iOS 18 it gives a tick when
 * a switch control (`<input type="checkbox" switch>`) is toggled, so a
 * hidden one is toggled through its label. Elsewhere, nothing happens.
 */
export function hapticTap(): void {
  // Best effort: a failure here must never stop what the tap is for.
  try {
    tap();
  } catch {
    // No haptics, then.
  }
}

function tap(): void {
  if (isMobileApp) return nativeHaptic();
  if (typeof navigator.vibrate === "function") {
    navigator.vibrate(10);
    return;
  }
  if (!/iPhone|iPad|iPod/.test(navigator.userAgent) && !(navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) return;
  const label = document.createElement("label");
  label.setAttribute("aria-hidden", "true");
  label.style.cssText = "position:fixed;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none;";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.setAttribute("switch", "");
  input.tabIndex = -1;
  label.appendChild(input);
  document.body.appendChild(label);
  try {
    label.click();
  } finally {
    label.remove();
  }
}
