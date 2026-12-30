// Comma for Teams one-click authorization page layout (`connect-comma.tsx`), matching `connect.css.ts`.
import { style } from "@vanilla-extract/css";
import { vars } from "@stillfail/ui/styles/tokens.css.ts";

export const form = style({ display: "grid", gap: "12px", width: "min(26em, 100%)", marginTop: "8px", textAlign: "left" });
export const metaParts = style({ display: "inline-flex", flexWrap: "wrap", columnGap: "8px", rowGap: "2px" });
export const note = style({ margin: 0, fontSize: vars.textMeta, color: vars.muted });
export const fieldNote = style({ margin: 0, fontSize: vars.textUi, color: vars.muted });
export const inlineLink = style({
  color: vars.accent, fontSize: vars.textUi, textDecoration: "none", width: "fit-content",
  selectors: { "&:hover": { textDecoration: "underline" } },
});
export const details = style({ display: "grid", gap: "6px" });
export const summary = style({
  fontSize: vars.textMeta, color: vars.muted, cursor: "pointer", userSelect: "none",
  selectors: { "&:hover": { color: vars.text } },
});
export const unavailableList = style({ display: "grid", gap: "6px", marginTop: "6px" });
export const bodyBlock = style({ display: "grid", gap: "8px", width: "min(26em, 100%)", marginTop: "4px" });
export const bodyText = style({ margin: 0, fontSize: vars.textUi, color: vars.text });
