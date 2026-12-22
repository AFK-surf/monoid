// A console's request to add a machine's station (connect.tsx): on a page standing alone (@stillfail/ui standPage), a
// form as wide as a column, the workspaces to pick from and the station's name as its fields.
import { style } from "@vanilla-extract/css";
import { vars } from "@stillfail/ui/styles/tokens.css.ts";

export const form = style({ display: "grid", gap: "12px", width: "min(26em, 100%)", marginTop: "8px", textAlign: "left" });
export const metaParts = style({ display: "inline-flex", flexWrap: "wrap", columnGap: "8px", rowGap: "2px" });
export const note = style({ margin: 0, fontSize: vars.textMeta, color: vars.muted });

// The web host cannot scroll. Keep the actions reachable when a person manages many pools.
export const provisionPage = style({ height: "100%", overflow: "auto", overflowWrap: "anywhere" });
