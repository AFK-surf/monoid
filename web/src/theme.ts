// 外观: follow the system, or always light, or always dark — kept on this device by the core (prefs.ts). What shows is
// data-theme on the root ("light"/"dark"; absent for the system), which the palette in styles/global.css.ts and the
// brand pictures follow. index.html sets it before the first paint from the copy of the core's last value
// (`stillfail.appearance`), so a dark page never paints light first; the core's value then keeps it.
import { useEffect, useState } from "preact/compat";
import type { Appearance } from "./core/shapes.ts";
import { onPrefs, prefs } from "./prefs.ts";
import { followMotion } from "@stillfail/ui/motion.ts";
import { APPEARANCE_EVENT as EVENT, announceAppearance } from "./appearanceEvent.ts";

export type { Appearance };

/** What the page shows: its root's choice, or the system's when it says none. */
function shown(): Appearance {
  if (typeof document === "undefined") return "system";
  const theme = document.documentElement.dataset.theme;
  return theme === "light" || theme === "dark" ? theme : "system";
}

function darkMedia(): MediaQueryList | null {
  return typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
}

/** Puts a choice on the page. */
function applyAppearance(value: Appearance): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (value === shown()) return;
  if (value === "system") delete root.dataset.theme;
  else root.dataset.theme = value;
  announceAppearance();
}

let stopFollowing: (() => void) | null = null;

/** The page shows the appearance kept on this device from now on, and moves as its motion setting says; call once
 * before the first render. */
export function followAppearance(): () => void {
  if (stopFollowing) return stopFollowing;
  applyAppearance(prefs().appearance);
  const stopAppearance = onPrefs(() => applyAppearance(prefs().appearance));
  const stopMotion = typeof matchMedia === "function" ? onPrefs(followMotion(() => prefs().motion)) : null;
  const stop = () => {
    if (stopFollowing !== stop) return;
    stopFollowing = null;
    stopAppearance();
    stopMotion?.();
  };
  stopFollowing = stop;
  return stop;
}

/** Whether the page shows dark now: its choice, or the system's when following it. */
export function useDark(): boolean {
  const [appearance, setShown] = useState(shown);
  const [system, setSystem] = useState(() => darkMedia()?.matches ?? false);
  useEffect(() => {
    const media = darkMedia();
    const update = () => { if (media) setSystem(media.matches); };
    const again = () => setShown(shown());
    again();
    if (media) {
      setSystem(media.matches);
      if (typeof media.addEventListener === "function") media.addEventListener("change", update);
      else media.addListener?.(update);
    }
    if (typeof window !== "undefined") window.addEventListener(EVENT, again);
    return () => {
      if (media) {
        if (typeof media.removeEventListener === "function") media.removeEventListener("change", update);
        else media.removeListener?.(update);
      }
      if (typeof window !== "undefined") window.removeEventListener(EVENT, again);
    };
  }, []);
  return appearance === "system" ? system : appearance === "dark";
}
