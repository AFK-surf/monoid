// The shared parts on Radix primitives (focus, keyboard, layering and dismissal come from Radix), drawn with the
// tokens: buttons, tips, fields, choices, switches, selects, dialogs, menus, a small panel's parts, a list's first one,
// a column's edge. Pages compose these instead of styling their own. What they say comes from the words the page gave
// (i18n.ts).
import {
  AlertDialog as RAlert, Dialog as RDialog, DropdownMenu, Label, Select as RSelect, Switch as RSwitch,
  ToggleGroup, Tooltip,
} from "radix-ui";
import { createPortal } from "preact/compat";
import { forwardRef, Fragment, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "preact/compat";
import { useBackClose } from "./backClose.ts";
import { Button, ICON, type IconType } from "./button.tsx";
import { Check, ChevronDown, Close, Copy, More, Search } from "./icons.tsx";
import { t } from "./i18n.ts";
import { failure, useToast } from "./toast.tsx";
import * as controlsCss from "./styles/controls.css.ts";
import * as pageCss from "./styles/page.css.ts";
import { Spinner } from "./waiting.tsx";
import * as partsCss from "./parts.css.ts";

export { Button, ButtonLink, buttonClass, ICON, type IconType, type Variant } from "./button.tsx";
export { ErrorLine, FieldStack, RadioChoices, TextArea, TextInput, type Choice } from "./fields.tsx";
export { StandActions, StandPage, type Illustration } from "./standPage.tsx";

/**
 * An icon-only button; its label shows as a tooltip and names it for screen readers. `busy`: a spinner in its place, not
 * pressed again; `failed`: why what it set going failed a moment ago (useDoingFailed), a red mark in its place and the
 * tip saying so.
 */
export const IconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { label: string; icon: IconType; busy?: boolean | undefined; failed?: string | undefined }>(
  function IconButton({ label, icon: Icon, className, busy, failed, ...rest }, ref) {
    return (
      <Tip label={!busy && failed !== undefined ? failed : label}>
        <button ref={ref} type="button" aria-label={label} {...rest} aria-busy={busy || undefined} disabled={rest.disabled || busy}
          className={`${pageCss.iconBtn}${className ? ` ${className}` : ""}`}>
          {busy ? <Spinner />
            : failed !== undefined ? <span className={partsCss.failedMark} style={{ width: 14, height: 14, fontSize: 10 }} role="img" aria-label={t("web-main.doing.failedWhy", { error: failed })}>!</span>
            : <Icon {...ICON} />}
        </button>
      </Tip>
    );
  },
);

/**
 * A tip over a control. The only way anything here explains itself on hover: no native `title`. With no label it never
 * opens, but keeps its place in the tree.
 */
export function Tip({ label, children, side = "bottom", cut }: { label: ReactNode; children: ReactNode; side?: "top" | "bottom" | "left" | "right"; /** Only says what the trigger already shows, so opens only while that is cut short. */ cut?: boolean }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const root = label == null || label === "" ? { open: false }
    : cut ? { open, onOpenChange: (o: boolean) => setOpen(o && trigger.current !== null && isCut(trigger.current)) } : {};
  return (
    <Tooltip.Root {...root}>
      {/* Focus the browser does not show (a click, or a popover focusing its first item or handing focus back) opens none. */}
      <Tooltip.Trigger ref={trigger} asChild onFocus={(e) => { if (!e.currentTarget.matches(":focus-visible")) e.preventDefault(); }}>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className={partsCss.tooltip} side={side} sideOffset={6} collisionPadding={8}>{label}</Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

/** Whether some text in an element is cut short (clipped, or ended with an ellipsis). */
function isCut(el: Element): boolean {
  return [el, ...el.querySelectorAll("*")].some((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== "visible");
}

export function Field({ label, hint, error, children, htmlFor, aside }:
  { label: ReactNode; hint?: ReactNode; error?: ReactNode; children: ReactNode; htmlFor?: string; aside?: ReactNode }) {
  return (
    <div className={partsCss.field} data-invalid={Boolean(error) || undefined}>
      <div className={partsCss.fieldTop}>
        <Label.Root className={partsCss.fieldLabel} htmlFor={htmlFor}>{label}</Label.Root>
        {aside}
      </div>
      {children}
      {error ? <div className={controlsCss.fieldError} role="alert">{error}</div> : hint ? <div className={partsCss.fieldHint}>{hint}</div> : null}
    </div>
  );
}

/** A small set of exclusive options shown side by side. */
export function Segmented<T extends string>({ options, value, onChange, label, className }:
  { options: { value: T; label: ReactNode; disabled?: boolean | undefined }[]; value: T; onChange(value: T): void; label: string; className?: string }) {
  const index = Math.max(0, options.findIndex((o) => o.value === value));
  return (
    <ToggleGroup.Root type="single" className={className ? `${partsCss.segmented} ${className}` : partsCss.segmented} aria-label={label} value={value}
      style={{ "--n": options.length, "--i": index } as CSSProperties}
      onValueChange={(v) => { if (v) onChange(v as T); }}>
      {/* The chosen option's ground is one piece that slides between options. */}
      <span className={partsCss.segmentedThumb} aria-hidden="true" />
      {options.map((o) => (
        <ToggleGroup.Item key={o.value} value={o.value} disabled={o.disabled ?? false} className={partsCss.segmentedOption}>
          <span className={partsCss.segmentedLabel}>{o.label}</span><span className={partsCss.segmentedSizer} aria-hidden="true">{o.label}</span>
        </ToggleGroup.Item>
      ))}
    </ToggleGroup.Root>
  );
}

/** `small`: one to sit in a line of small text. */
/** `busy`: what it set is on its way, a small ring before it, not switched again meanwhile. */
export function Switch({ checked, onChange, label, disabled, id, small = false, busy }: { checked: boolean; onChange(checked: boolean): void; label?: string; disabled?: boolean | undefined; id?: string; small?: boolean; busy?: boolean | undefined }) {
  return (
    <>
      {busy && <Spinner inline={small} label={t("common.saving")} />}
      <RSwitch.Root id={id} className={small ? `${partsCss.switch_} ${partsCss.switchSmall}` : partsCss.switch_} checked={checked} onCheckedChange={onChange} disabled={(disabled || busy) ?? false} aria-busy={busy || undefined} aria-label={label}>
        <RSwitch.Thumb className={small ? `${partsCss.switchThumb} ${partsCss.switchThumbSmall}` : partsCss.switchThumb} />
      </RSwitch.Root>
    </>
  );
}

/** A setting row: what it is on the left, its switch on the right. `compact`: a line among a panel's lines (a detail's
 * rights), on their ground and as tall as one, its description in the meta size. `label`: what the switch is read out as,
 * where the title is more than its words. */
export function SwitchRow({ title, description, checked, onChange, disabled, busy, compact = false, label }:
  { title: ReactNode; description?: ReactNode; checked: boolean; onChange(checked: boolean): void; disabled?: boolean | undefined; busy?: boolean | undefined; compact?: boolean; label?: string }) {
  const id = useId();
  const toggle = <Switch id={id} checked={checked} onChange={onChange} disabled={disabled ?? false} busy={busy} {...(label ? { label } : {})} />;
  return (
    <div className={compact ? `${partsCss.switchRow} ${partsCss.switchRowCompact}` : partsCss.switchRow}>
      <Label.Root htmlFor={id} className={partsCss.switchRowText}>
        <span>{title}</span>
        {description && <span className={partsCss.note}>{description}</span>}
      </Label.Root>
      {compact ? <span className={partsCss.switchRowBox}>{toggle}</span> : toggle}
    </div>
  );
}

/** A search field: its glass before the words, `type="search"`, and where `clearable`, a button that clears what is
 * typed while there is any (the focus put back in the field). `label`: what it is read out as. */
export function SearchInput({ value, onChange, placeholder, label, clearable = false, className }:
  { value: string; onChange(value: string): void; placeholder?: string; label: string; clearable?: boolean; className?: string }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <label className={className ? `${partsCss.search} ${className}` : partsCss.search}>
      <Search {...ICON} />
      <input ref={input} type="search" className={controlsCss.input} value={value} placeholder={placeholder} aria-label={label}
        onChange={(e) => onChange(e.currentTarget.value)} />
      {clearable && value !== "" && (
        <button type="button" className={partsCss.searchClear} aria-label={t("common.clearSearch")}
          onClick={() => { onChange(""); input.current?.focus(); }}><Close size={14} strokeWidth={1.7} /></button>
      )}
    </label>
  );
}

/** One of a FilterPills' choices: its id, its words, how many it holds (none: no count). */
export type FilterPill<T extends string> = { id: T; label: ReactNode; count?: number | string };

/** A row of pills to narrow a list by one of them (`role="tablist"`, each a `tab` selected while it is `value`): its
 * words and how many it holds; wrapping where the row is narrow. `label`: what the row is read out as. */
export function FilterPills<T extends string>({ items, value, onChange, label, className }:
  { items: readonly FilterPill<T>[]; value: T; onChange(id: T): void; label?: string; className?: string }) {
  return (
    <div className={className ? `${partsCss.filterPills} ${className}` : partsCss.filterPills} role="tablist" aria-label={label}>
      {items.map((f) => (
        <button key={f.id} type="button" role="tab" aria-selected={value === f.id} className={partsCss.filterPill} data-on={value === f.id || undefined}
          onClick={() => onChange(f.id)}>{f.label}{f.count !== undefined && <span>{f.count}</span>}</button>
      ))}
    </div>
  );
}

const NONE = "__none__";

/** A dropdown of choices. An option with value "" is allowed and stands for "not set". */
export function Select({ value, onChange, options, id, placeholder, disabled, label }: {
  value: string; onChange(value: string): void; id?: string; placeholder?: string; disabled?: boolean | undefined; label?: string;
  /** `group`: a heading over the run of options that share it. */
  options: { value: string; label: ReactNode; hint?: ReactNode; group?: string }[];
}) {
  // Radix reserves "" for "no selection", so an empty option travels under a stand-in value.
  const encode = (v: string) => (v === "" ? NONE : v);
  const runs = options.reduce<{ group: string | undefined; items: typeof options }[]>((acc, o) => {
    const last = acc[acc.length - 1];
    if (last && last.group === o.group) last.items.push(o); else acc.push({ group: o.group, items: [o] });
    return acc;
  }, []);
  return (
    <RSelect.Root value={encode(value)} onValueChange={(v) => onChange(v === NONE ? "" : v)} disabled={disabled ?? false}>
      <RSelect.Trigger id={id} className={partsCss.select} aria-label={label}>
        <RSelect.Value placeholder={placeholder} />
        <RSelect.Icon className={partsCss.selectIcon}><ChevronDown {...ICON} size={14} /></RSelect.Icon>
      </RSelect.Trigger>
      <RSelect.Portal>
        <RSelect.Content className={`${controlsCss.popover} ${partsCss.selectContent}`} position="popper" sideOffset={4} collisionPadding={8}>
          <RSelect.Viewport className={partsCss.selectViewport}>
            {runs.map((run, i) => {
              const items = run.items.map((o) => (
                <RSelect.Item key={o.value} value={encode(o.value)} className={`${controlsCss.menuItem} ${partsCss.selectItem}`}>
                  <RSelect.ItemText>{o.label}</RSelect.ItemText>
                  {o.hint && <span className={partsCss.selectHint}>{o.hint}</span>}
                  <RSelect.ItemIndicator className={partsCss.selectCheck}><Check {...ICON} size={14} /></RSelect.ItemIndicator>
                </RSelect.Item>
              ));
              return run.group ? <RSelect.Group key={i}><RSelect.Label className={controlsCss.menuLabel}>{run.group}</RSelect.Label>{items}</RSelect.Group> : <Fragment key={i}>{items}</Fragment>;
            })}
          </RSelect.Viewport>
        </RSelect.Content>
      </RSelect.Portal>
    </RSelect.Root>
  );
}

export type Tone = "neutral" | "green" | "blue" | "amber" | "red" | "accent";

export function Pill({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={partsCss.pill} data-tone={tone}>{children}</span>;
}

export type Presence = "online" | "offline" | "busy" | "error";

export function StatusDot({ state, label }: { state: Presence; label?: string }) {
  return <span className={partsCss.statusDot} data-state={state} role={label ? "img" : undefined} aria-label={label} />;
}

// A lettered tile (Avatar.tsx).
export { Avatar } from "./Avatar.tsx";

export function Dialog({ open, title, description, onClose, children, footer, wide }:
  { open: boolean; title: ReactNode; description?: ReactNode; onClose(): void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useBackClose(open, onClose);
  return (
    <RDialog.Root open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <RDialog.Portal>
        <RDialog.Overlay className={partsCss.overlay} />
        {/* Focus the dialog itself rather than its first button, so the close button's tooltip does not pop up on open. */}
        <RDialog.Content className={`${partsCss.dialog}${wide ? ` ${partsCss.dialogWide}` : ""}`} tabIndex={-1}
          onOpenAutoFocus={(e) => { e.preventDefault(); (e.currentTarget as HTMLElement).focus(); }}>
          <div className={partsCss.dialogHead}>
            <RDialog.Title className={partsCss.dialogTitle}>{title}</RDialog.Title>
            <RDialog.Close asChild><IconButton label={t("common.close")} icon={Close} /></RDialog.Close>
          </div>
          {description ? <RDialog.Description className={partsCss.dialogLead}>{description}</RDialog.Description> : <RDialog.Description className={partsCss.srOnly}>{title}</RDialog.Description>}
          <div className={partsCss.dialogBody}>{children}</div>
          {footer && <div className={partsCss.dialogFoot}>{footer}</div>}
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}

/** Asks before something that cannot be undone. `action` names what happens, e.g. "删除连接". */
/** Asks before something that cannot be undone. `error`: why it did not work, said where it was asked (it stays open). */
/** `tone` "primary": what is asked is no harm (the demo's 打开 still.fail), its action solid but not red; `cancel`: what
 * turning it down is called, where 取消 says it wrongly (知道了). No `description`: the title says it all. */
export function Confirm({ open, title, description, action, onConfirm, onClose, busy, error, tone = "danger", cancel }:
  { open: boolean; title: ReactNode; description?: ReactNode; action: string; onConfirm(): void; onClose(): void; busy?: boolean | undefined; error?: string | null | undefined; tone?: "danger" | "primary"; cancel?: string }) {
  useBackClose(open, onClose);
  return (
    <RAlert.Root open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <RAlert.Portal>
        <RAlert.Overlay className={partsCss.overlay} />
        <RAlert.Content className={`${partsCss.dialog} ${partsCss.dialogAlert}`}>
          <RAlert.Title className={partsCss.dialogTitle}>{title}</RAlert.Title>
          {description ? <RAlert.Description className={partsCss.dialogLead}>{description}</RAlert.Description> : <RAlert.Description className={partsCss.srOnly}>{title}</RAlert.Description>}
          {error && <p className={partsCss.dialogError} role="alert">{error}</p>}
          <div className={partsCss.dialogFoot}>
            <RAlert.Cancel asChild><Button variant="ghost">{cancel ?? t("common.cancel")}</Button></RAlert.Cancel>
            <Button variant={tone === "danger" ? "danger-solid" : "primary"} busy={busy ?? false} onClick={onConfirm}>{action}</Button>
          </div>
        </RAlert.Content>
      </RAlert.Portal>
    </RAlert.Root>
  );
}

/** A menu's item. `checked`: one of a choice's (a member's role), the one now chosen with a check at its end. */
/** `note`: what it means, quieter after its words (a choice's: 默认最长授权's each). */
interface MenuItem { label: string; note?: string; icon?: IconType; danger?: boolean; disabled?: boolean | undefined; checked?: boolean; onSelect(): void }
/** Words to press in a small panel: a small pill. `tone`: accent (the one thing to do), quiet, filled (always seen). */
const PanelButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { tone?: "accent" | "quiet" | "filled" }>(
  function PanelButton({ tone, className, type = "button", ...rest }, ref) {
    return <button ref={ref} type={type} className={className ? `${partsCss.panelButton} ${className}` : partsCss.panelButton} data-tone={tone} {...rest} />;
  },
);

/** "…" menu: a list of actions on the thing it sits beside. `trigger`: what opens it in place of "…" (words in a line of words). */
export function Menu({ label = t("web-main.menu.more"), items, trigger }: { label?: string; items: (MenuItem | "separator")[]; trigger?: ReactNode }) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>{trigger ?? <IconButton label={label} icon={More} />}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className={`${controlsCss.popover} ${controlsCss.menuList}`} align="end" sideOffset={4} collisionPadding={8}>
          {items.map((item, i) => item === "separator" ? <DropdownMenu.Separator key={i} className={controlsCss.menuSep} /> : (
            <DropdownMenu.Item key={item.label} className={controlsCss.menuItem} data-danger={item.danger || undefined}
              disabled={item.disabled ?? false} onSelect={item.onSelect}>
              {item.icon && <item.icon {...ICON} />}
              {item.label}
              {item.note && <span className={controlsCss.menuNote}>{item.note}</span>}
              {item.checked !== undefined && <span className={controlsCss.menuCheck}>{item.checked && <Check {...ICON} size={14} />}</span>}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function CopyCommand({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const toast = useToast();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clearTimeout(timer.current);
    };
  }, []);
  const copy = () => {
    const write = typeof navigator !== "undefined" ? navigator.clipboard?.writeText : undefined;
    if (typeof write !== "function") {
      toast(t("web-main.copyFailed", { error: "Clipboard unavailable" }));
      return;
    }
    let pending: Promise<void>;
    try {
      pending = write.call(navigator.clipboard, text);
    } catch (e: unknown) {
      toast(t("web-main.copyFailed", { error: failure(e) }));
      return;
    }
    void Promise.resolve(pending).then(() => {
      if (!alive.current) return;
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        if (alive.current) setCopied(false);
      }, 1600);
    }, (e: unknown) => {
      if (alive.current) toast(t("web-main.copyFailed", { error: failure(e) }));
    });
  };
  return (
    <div className={partsCss.command}>
      <code>{text}</code>
      <IconButton label={copied ? t("common.copied") : t("common.copy")} icon={copied ? Check : Copy} onClick={copy} />
    </div>
  );
}

/**
 * A strip on a column's edge that drags its width. The width lives in a CSS
 * variable on the document (so every layout using it follows) and in
 * localStorage; a double click goes back to the default.
 */
/**
 * The width dragged for a column (`variable`, ResizeHandle), as it is kept: put on the root if it is not there yet (a
 * page just loaded), and answered in pixels; null with none kept. What lays the column out by its own reckoning asks
 * here first, so the styles and it go by the same width from the column's first frame.
 */
function keptWidth(variable: string, min: number, max: number, key = variable): number | null {
  let raw: string | null = null;
  try {
    raw = typeof localStorage === "undefined" ? null : localStorage.getItem(`stillfail.width.${key}`);
  } catch {
    return null;
  }
  if (raw === null || raw.trim() === "") return null;
  const saved = Number(raw);
  if (!Number.isFinite(saved) || saved <= 0) return null;
  const px = Math.min(max, Math.max(min, saved));
  // Only when it differs: set, even the same, the page's every element is styled anew (the variable is on the root
  // and inherited).
  if (document.documentElement.style.getPropertyValue(variable) !== `${px}px`) document.documentElement.style.setProperty(variable, `${px}px`);
  return px;
}

/**
 * A column's edge, as the sidebar's (Cue's rail handle): a short bar at its middle, shown as the
 * pointer is over the column and longer on the edge, and a hairline fading toward both ends on hover or while dragged
 * (that edge alone, not every edge of the page), with a tip that follows the pointer along it. Dragged, the column takes
 * the width; pressed without moving, `press` (a panel closing); else double-clicked, its own width again.
 */
/** Sets a column's width (null: its own again) and keeps it on this device (under `key`, one column's of several
 * drawn by the same variable), as keptWidth reads it. */
function setKeptWidth(variable: string, px: number | null, key = variable): void {
  const storage = `stillfail.width.${key}`;
  if (px === null) {
    document.documentElement.style.removeProperty(variable);
    try { if (typeof localStorage !== "undefined") localStorage.removeItem(storage); } catch { /* ignore storage errors */ }
  } else {
    document.documentElement.style.setProperty(variable, `${px}px`);
    try { if (typeof localStorage !== "undefined") localStorage.setItem(storage, String(px)); } catch { /* ignore storage errors */ }
  }
}

export function ResizeHandle({ variable, edge, min, max, label, press }: {
  variable: string; edge: "left" | "right"; min: number; max: number; label: string;
  /** What a press without moving does (a panel closing), said after the label. */
  press?: { label: string; run(): void };
}) {
  const set = (px: number | null) => setKeptWidth(variable, px);
  // Each time its column comes (a chat's side panel opening).
  useEffect(() => { keptWidth(variable, min, max); }, [variable, min, max]);
  const stopDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => { stopDrag.current?.(); }, []);
  const tip = usePointerTip();
  const [dragging, setDragging] = useState(false);
  const words = press ? `${label} · ${press.label}` : label;
  return (
    <>
      <div className={partsCss.resizeHandle} data-edge={edge} data-active={dragging || undefined} role="separator" aria-orientation="vertical" aria-label={words}
        {...tip.on}
        onDblClick={() => { if (!press) set(null); }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          const parent = e.currentTarget.parentElement;
          if (!parent) return;
          stopDrag.current?.();
          tip.hide();
          const column = parent.getBoundingClientRect();
          const handle = e.currentTarget;
          const pointerId = e.pointerId;
          const from = e.clientX;
          let moved = false;
          let done = false;
          try { handle.setPointerCapture?.(pointerId); } catch { /* ignore synthetic pointer capture errors */ }
          const move = (ev: PointerEvent) => {
            if (ev.pointerId !== pointerId) return;
            if (!moved && Math.abs(ev.clientX - from) < 3) return;
            if (!moved) { moved = true; setDragging(true); document.body.dataset.resizing = "true"; }
            const width = edge === "right" ? ev.clientX - column.left : column.right - ev.clientX;
            set(Math.round(Math.min(max, Math.max(min, width))));
          };
          const finish = (completed: boolean) => {
            if (done) return;
            done = true;
            if (stopDrag.current === abort) stopDrag.current = null;
            handle.removeEventListener("pointermove", move);
            handle.removeEventListener("pointerup", onUp);
            handle.removeEventListener("pointercancel", onCancel);
            handle.removeEventListener("lostpointercapture", onCancel);
            try {
              if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture?.(pointerId);
            } catch { /* ignore pointer release errors */ }
            delete document.body.dataset.resizing;
            setDragging(false);
            if (completed && !moved) press?.run();
          };
          const onUp = (ev: PointerEvent) => {
            if (ev.pointerId !== pointerId) return;
            finish(true);
          };
          const onCancel = (ev: PointerEvent) => {
            if (ev.pointerId !== pointerId) return;
            finish(false);
          };
          const abort = () => finish(false);
          stopDrag.current = abort;
          handle.addEventListener("pointermove", move);
          handle.addEventListener("pointerup", onUp);
          handle.addEventListener("pointercancel", onCancel);
          handle.addEventListener("lostpointercapture", onCancel);
          e.preventDefault();
        }} />
      {!dragging && tip.draw(words, edge === "right" ? "right" : "left")}
    </>
  );
}

/**
 * A tip that follows the pointer along a tall thin thing (an edge): shown a moment after the pointer comes, beside it,
 * its middle level with the pointer; `on` goes on the thing, `draw` where the tip is drawn.
 */
function usePointerTip(): { on: { onPointerEnter(e: ReactPointerEvent<HTMLElement>): void; onPointerMove(e: ReactPointerEvent<HTMLElement>): void; onPointerLeave(): void }; hide(): void; draw(words: ReactNode, side: "left" | "right"): ReactNode } {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latest = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const hide = () => { clearTimeout(timer.current); latest.current = null; setAt(null); };
  return {
    on: {
      onPointerEnter: (e) => {
        if (e.pointerType !== "mouse" || e.buttons !== 0) return;
        latest.current = { x: e.clientX, y: e.clientY };
        clearTimeout(timer.current);
        timer.current = setTimeout(() => { if (latest.current) setAt(latest.current); }, 300);
      },
      onPointerMove: (e) => {
        const where = { x: e.clientX, y: e.clientY };
        latest.current = where;
        if (at) setAt(where);
      },
      onPointerLeave: hide,
    },
    hide,
    draw: (words, side) => at && onPage(
      <div className={partsCss.edgeTip} style={{ transform: `translate3d(${side === "right" ? at.x + 14 : at.x - 14}px, ${at.y}px, 0)` }} data-edge={side} aria-hidden="true">
        <div className={partsCss.tooltip}>{words}</div>
      </div>,
    ),
  };
}

/** Put on the page itself (a column cuts what is in it). */
function onPage(node: ReactNode): ReactNode {
  return typeof document === "undefined" ? null : createPortal(node, document.body);
}
