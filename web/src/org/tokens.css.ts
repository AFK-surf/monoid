import { globalStyle as rule, keyframes, style } from "@vanilla-extract/css";
import { vars } from "@stillfail/ui/styles/tokens.css.ts";

const corner = { control: 8, notice: 10, dialog: 16, tag: 6 };
const line = `0.5px solid ${vars.line}`,
  edge = `0.5px solid ${vars.lineStrong}`;
const micro = "150ms cubic-bezier(.22,1,.36,1)";
const wide = "(min-width: 1080px)",
  narrow = "(max-width: 760px)";
const slide = keyframes({
  from: { transform: "translateX(32px)", opacity: 0 },
  to: { transform: "translateX(0)", opacity: 1 },
});
export const shell = style({
  display: "flex",
  height: "100dvh",
  background: vars.canvas,
  color: vars.text,
  fontFamily: vars.fontBody,
  fontSize: vars.textBody,
  fontSynthesis: "none",
  lineHeight: 1.5,
  fontVariantNumeric: "tabular-nums",
  overflowWrap: "anywhere",
  "@media": { [narrow]: { flexDirection: "column" } },
});
rule(`${shell} *`, { minWidth: 0, boxSizing: "border-box" });
rule(`${shell} :is(h1,h2)`, {
  fontWeight: 500,
  fontSize: vars.textTitle,
  margin: 0,
  lineHeight: 1.5,
});
rule(`${shell} strong`, { fontWeight: 500 });
rule(`${shell} :is(small,dt)`, { display: "block", color: vars.muted, fontSize: vars.textMeta });
rule(`${shell} :is(button,input:where(:not([type=checkbox])),textarea,select)`, {
  font: "inherit",
  fontVariantNumeric: "inherit",
  color: "inherit",
  background: "transparent",
  padding: "4px 10px",
  border: edge,
  borderRadius: corner.control,
  maxWidth: "100%",
  minHeight: 32,
});
rule(`${shell} :is(input:not([type=checkbox]),textarea)`, { width: "100%" });
rule(`${shell} input[type=checkbox]`, { flexShrink: 0, margin: 0 });
rule(`${shell} select`, { appearance: "auto", cursor: "pointer" });
rule(`${shell} option`, {
  background: `light-dark(${vars.canvas}, ${vars.raised})`,
  color: vars.text,
});
rule(`${shell} button`, {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 8,
  cursor: "pointer",
  transition: `background ${micro}, transform 120ms ease-out`,
});
rule(`${shell} button:enabled:hover`, { background: vars.hover });
rule(`${shell} button:enabled:active`, { transform: "scale(.97)" });
rule(`${shell} button:disabled`, { cursor: "default", opacity: 0.55 });
rule(`${shell} button[data-primary]`, {
  background: vars.primary,
  color: vars.onPrimary,
  fontWeight: 500,
  borderColor: "transparent",
});
rule(`${shell} button[data-primary]:enabled:hover`, { background: vars.primaryHover });
rule(`${shell} [data-danger]`, { color: vars.red });
rule(`${shell} :is(button,select):focus-visible`, {
  outline: `2px solid ${vars.accent}`,
  outlineOffset: 2,
});
export const side = style({
  display: "flex",
  flexDirection: "column",
  gap: 20,
  background: vars.sidebar,
  width: 236,
  flexShrink: 0,
  padding: "20px 12px",
  borderRight: line,
  overflowY: "auto",
  "@media": {
    [narrow]: {
      width: "100%",
      padding: "8px 16px",
      gap: 8,
      borderRight: "none",
      borderBottom: line,
      maxHeight: "38dvh",
    },
  },
});
export const bottom = style({
  marginTop: "auto",
  display: "grid",
  gap: 8,
  padding: "0 10px",
  "@media": { [narrow]: { display: "none" } },
});
export const mobile = style({ "@media": { "(min-width: 761px)": { display: "none" } } });
export const nav = style({
  display: "grid",
  gap: 4,
  "@media": { [narrow]: { gridTemplateColumns: "repeat(5,1fr)" } },
});
rule(`${shell} .${nav} button`, {
  justifyContent: "start",
  border: "none",
  padding: "8px 12px 8px 10px",
  color: vars.muted,
  "@media": { [narrow]: { justifyContent: "center", padding: 4 } },
});
rule(`${nav} span`, { "@media": { [narrow]: { display: "none" } } });
rule(`${shell} button[aria-current=page],${shell} button[aria-pressed=true]`, {
  background: vars.selected,
  color: vars.text,
});
export const surface = style({
  flex: 1,
  overflowY: "auto",
  padding: "24px 32px",
  containerType: "inline-size",
  "@media": { [narrow]: { padding: "16px 16px calc(20px + var(--safe-bottom, 0px))" } },
});
export const top = style({
  display: "flex",
  gap: 12,
  alignItems: "center",
  flexWrap: "wrap",
  justifyContent: "space-between",
  marginBottom: 24,
});
rule(`${shell} .${top} :is(button,select)`, { minHeight: 28, padding: "2px 10px" });
export const flow = style({ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" });
export const pair = style([flow, { justifyContent: "space-between" }]);
export const stack = style({ display: "grid", gap: 12, alignContent: "start" });
export const group = style([stack, { marginBottom: 32 }]);
export const quiet = style({ color: vars.muted, fontSize: vars.textMeta });
export const check = style({ display: "flex", alignItems: "flex-start", gap: 8 });
rule(`${shell} .${check} input[type=checkbox]`, { marginTop: 2 });
export const row = style({
  display: "grid",
  gap: 16,
  alignItems: "start",
  padding: "12px 10px",
  width: "100%",
  gridTemplateColumns: "var(--tracks)",
  textAlign: "left",
  borderTop: line,
  "@container": { "(max-width: 620px)": { gridTemplateColumns: "1fr 1fr", gap: 8 } },
});
rule(`${shell} button.${row}`, {
  display: "grid",
  border: "none",
  borderTop: line,
  borderRadius: 0,
  padding: "12px 10px",
  alignItems: "start",
  gap: 16,
  "@container": { "(max-width: 620px)": { gap: 8 } },
});
rule(`.${row}:first-child`, { borderTop: "none" });
export const header = style([
  row,
  quiet,
  {
    borderTop: "none",
    padding: "4px 10px",
    "@container": { "(max-width: 620px)": { display: "none" } },
  },
]);
export const compact = style({
  "@container": { "(min-width: 621px)": { display: "none !important" } },
});
export const prop = style({
  display: "grid",
  gap: 12,
  margin: 0,
  gridTemplateColumns: "1fr 1fr",
  alignItems: "baseline",
});
rule(`.${prop} dd`, { margin: 0, textAlign: "right" });
export const notice = style({
  borderRadius: corner.notice,
  padding: "12px 16px",
  background: vars.sidebar,
  display: "grid",
  gap: 4,
  selectors: { "&[data-warn]": { color: vars.amber, background: vars.amberBg } },
});
export const drawer = style({
  width: "min(410px,100%)",
  background: `light-dark(${vars.canvas}, ${vars.raised})`,
  color: vars.text,
  border: "none",
  borderLeft: edge,
  padding: 20,
  margin: "0 0 0 auto",
  height: "100dvh",
  maxHeight: "100dvh",
  maxWidth: "100%",
  overflowY: "auto",
  animation: `${slide} 250ms cubic-bezier(.32,.72,0,1)`,
  "@media": {
    [narrow]: { paddingBottom: "calc(20px + var(--safe-bottom, 0px))" },
    [wide]: {
      position: "relative",
      flexShrink: 0,
    },
  },
});
export const dialog = style({
  width: "min(448px,100% - 24px)",
  maxHeight: "calc(100dvh - 32px)",
  padding: 20,
  background: `light-dark(${vars.canvas}, ${vars.raised})`,
  color: vars.text,
  border: edge,
  borderRadius: corner.dialog,
  margin: "auto",
  boxShadow: `0 8px 32px ${vars.shadow}`,
});
rule(`.${dialog}::backdrop,.${drawer}::backdrop`, { background: vars.overlay });
export const footer = style([flow, { flexWrap: "wrap-reverse", marginTop: 8 }]);
export const empty = style({
  margin: "auto",
  textAlign: "center",
  padding: 24,
  display: "grid",
  justifyItems: "center",
  gap: 16,
});
export const meter = style({
  height: 5,
  borderRadius: 4,
  background: vars.selected,
  overflow: "hidden",
  marginTop: 8,
});
rule(`.${meter} span`, {
  display: "block",
  height: "100%",
  background: vars.primary,
  borderRadius: 4,
});
rule(`.${meter} [data-hot]`, { background: vars.amber });
rule(`.${meter} [data-danger]`, { background: vars.red });
export const meters = style({
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit,minmax(min(205px,100%),1fr))",
  gap: 20,
});
export const json = style({
  whiteSpace: "pre-wrap",
  fontSize: vars.textMeta,
  padding: 12,
  background: vars.sidebar,
  borderRadius: corner.control,
});
export const caution = style({
  display: "block",
  fontSize: vars.textMeta,
  color: vars.amber,
  marginTop: 4,
});
export const filter = style([flow, { alignItems: "flex-end" }]);
rule(`${shell} .${filter} button`, { minHeight: 32 });
rule(`${shell} h2[tabindex="-1"]`, { outline: "none" });
rule(`${shell} .${footer} button[data-danger]`, {
  color: vars.red,
  background: vars.redBg,
  borderColor: "transparent",
  fontWeight: 500,
});
rule(`${shell} .${footer} button`, { "@media": { "(max-width: 400px)": { flex: "1 0 100%" } } });
rule(`${shell} .${row} > span > small:first-child + small`, { paddingTop: 2 });
export const tag = style({
  padding: "1px 6px",
  borderRadius: corner.tag,
  background: vars.neutralBg,
  fontSize: vars.textMeta,
});
export const policy = style([group, { maxWidth: 640 }]);
export const policyRow = style([
  pair,
  {
    minHeight: 40,
    padding: "8px 0",
    flexWrap: "nowrap",
    selectors: { "&:not(:last-child)": { borderBottom: line } },
    "@media": { [narrow]: { minHeight: 44 } },
  },
]);
rule(`${shell} .${policyRow} button[role=switch]`, {
  border: "none",
  borderRadius: "999px",
  width: 36,
  height: 20,
  minHeight: 20,
  flexShrink: 0,
  justifyContent: "start",
  padding: 2,
  background: vars.lineStrong,
});
rule(`${shell} .${policyRow} button[aria-checked=true]`, { background: vars.primary });
rule(`.${policyRow} button span`, {
  width: 16,
  height: 16,
  borderRadius: "50%",
  background: vars.canvas,
  transition: `transform ${micro}`,
});
rule(`.${policyRow} button[aria-checked=true] span`, {
  transform: "translateX(16px)",
  background: vars.onPrimary,
});
rule(`${shell} .${footer} button:disabled`, {
  background: vars.neutralBg,
  color: vars.muted,
  borderColor: "transparent",
  opacity: 1,
});
rule(`${shell} :is(button,select),${shell} .${top} button,${shell} .${filter} button`, {
  "@media": { [narrow]: { minHeight: 44 } },
});
rule(`.${side} > .${stack}`, {
  "@media": { [narrow]: { gridTemplateColumns: "1fr auto auto", alignItems: "center", gap: 8 } },
});
rule(`.${side} > .${stack} > div:first-child`, { "@media": { [narrow]: { order: 1 } } });
rule(`.${side} > .${stack} strong`, { "@media": { [narrow]: { display: "none" } } });
rule(`${shell} .${header} + button.${row}`, {
  "@container": { "(max-width: 620px)": { borderTop: "none" } },
});
rule(`.${drawer} > .${stack}`, { "@media": { [narrow]: { gap: 8 } } });
rule(`.${drawer} > .${top}`, { "@media": { [narrow]: { marginBottom: 12 } } });
