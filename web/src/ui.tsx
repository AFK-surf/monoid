// The console's own parts beside @stillfail/ui's (its parts.tsx and waiting.tsx, all of which this gives too): a time,
// a page's way back.
import { setPrefs, usePrefs } from "./prefs.ts";
import type { Stamp } from "./core/shapes.ts";
import { ChevronLeft } from "@stillfail/ui/icons.tsx";
import { ICON, Tip } from "@stillfail/ui/parts.tsx";
import { Link } from "wouter-preact";
import * as css from "./ui.css.ts";

export * from "@stillfail/ui/parts.tsx";
export * from "@stillfail/ui/waiting.tsx";

/** A back link that only phones show, where an opened page hides the sidebar. */
export function MobileBack({ to, label }: { to: string; label: string }) {
  return <Link className={css.mobileBack} to={to}><ChevronLeft {...ICON} />{label}</Link>;
}

/** Every relative time on the page follows one switch, kept on this device (prefs.ts): a click on any of them flips all between "3 分钟前" and the date. */
function useAbsoluteTime(): [boolean, () => void] {
  const absolute = usePrefs((p) => p.absoluteTime);
  return [absolute, () => setPrefs({ absoluteTime: !absolute })];
}

function isoOf(at: number): string | undefined {
  if (!Number.isFinite(at)) return undefined;
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** A time as the core says it (fresh each minute): relative by default; clicking flips every time on the page to absolute and back. `fixed`: always relative, not a switch (the sidebar's), the date on hover. */
export function Time({ stamp, className, fixed = false }: { stamp: Stamp | undefined; className?: string; fixed?: boolean }) {
  const [switched, flip] = useAbsoluteTime();
  if (!stamp) return null;
  const absolute = switched && !fixed;
  return (
    <Tip label={absolute ? stamp.ago : stamp.full}><time className={`${fixed ? "" : css.timeToggle}${className ? ` ${className}` : ""}`.trim()} dateTime={isoOf(stamp.at)}
      data-full={stamp.full} onClick={fixed ? undefined : (e) => { e.preventDefault(); e.stopPropagation(); flip(); }}>
      {absolute ? stamp.full : stamp.ago}
    </time></Tip>
  );
}
