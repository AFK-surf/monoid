// A page standing alone (standPage.tsx): the app's tokens and ground (the page's global styles), a column in the
// middle, what it says centred, its buttons in a row under it. The host document keeps `overflow: hidden`, so the
// page itself scrolls vertically and centers with auto margins rather than `place-content: center` (which clips
// overflowing top content above `scrollTop = 0` on short or landscape viewports).
import { globalStyle, style } from "@vanilla-extract/css";
import { vars } from "./styles/tokens.css.ts";

export const page = style({
  height: "100%", overflowY: "auto", overflowX: "hidden", overscrollBehaviorY: "contain",
  display: "flex", flexDirection: "column", alignItems: "center", gap: "8px",
  padding: "max(24px, var(--safe-top, 0px)) max(24px, var(--safe-right, 0px)) max(24px, var(--safe-bottom, 0px)) max(24px, var(--safe-left, 0px))",
  textAlign: "center", overflowWrap: "anywhere",
});
// Keep direct children at their natural height when scrolling, and center vertically when they fit without clipping top.
globalStyle(`${page} > *`, { flexShrink: 0, maxWidth: "100%" });
globalStyle(`${page} > :first-child`, { marginTop: "auto" });
globalStyle(`${page} > :last-child`, { marginBottom: "auto" });
export const illus = style({ display: "block", maxWidth: "100%", height: "auto" });
export const title = style({ margin: "8px 0 0", fontSize: vars.textTitle, fontWeight: "600", selectors: { "&:focus": { outline: "none" } } });
export const lead = style({ margin: "0", color: vars.muted, maxWidth: "30em" });
export const actions = style({ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: "8px", marginTop: "4px" });
