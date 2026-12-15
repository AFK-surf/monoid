// The console's own parts among the shared ones (ui.tsx): a time, the way back; and where its pages put
// @stillfail/ui's parts (its parts.css.ts, just before this in the cascade).
import { globalStyle, style } from "@vanilla-extract/css";
import { vars } from "@stillfail/ui/styles/tokens.css.ts";
import { DIALOG_INNER, dialogBody } from "@stillfail/ui/parts.css.ts";
import { pageBar } from "./styles/sidebar.css.ts";
import { card } from "./styles/pages.css.ts";
export const mobileBack = style({
  display: "none", alignItems: "center", gap: "2px", color: vars.muted, fontSize: vars.textUi, lineHeight: "20px",
  "@media": {
    "(max-width: 700px)": {
      display: "inline-flex", marginBottom: "12px",
      selectors: {
        [`${pageBar} &`]: { margin: "0" },
      },
    },
  },
});
export const timeToggle = style({
  cursor: "pointer",
  selectors: {
    "&:hover": { textDecoration: "underline dotted", textUnderlineOffset: "2px" },
  },
});
/** Cards in a dialog sit at its padding, as its choices and command lines do: their corners are the dialog's, less it. */
globalStyle(`${dialogBody} ${card}`, { borderRadius: DIALOG_INNER });
