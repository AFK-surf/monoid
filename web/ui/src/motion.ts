// Motion reduced, or not, on the page's root (`data-reduced-motion`), which the styles read (styles/still.ts STILL).

let stopSystem: (() => void) | null = null;

/**
 * The page's motion reduced, or not, as `choice` says (a device's setting: `reduce`, `full`, or none to follow the
 * system's), from now on: again as the system's changes, and whenever what it returns is called (the setting changed).
 * Each page calls it before its first render; one with no setting of its own follows the system.
 */
export function followMotion(choice: () => string | undefined = () => undefined): () => void {
  stopSystem?.();
  stopSystem = null;
  const system = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
  const apply = () => {
    if (typeof document === "undefined" || !document.documentElement) return;
    const chosen = choice();
    document.documentElement.toggleAttribute("data-reduced-motion", chosen === "reduce" || (chosen !== "full" && Boolean(system?.matches)));
  };
  apply();
  if (system) {
    if (typeof system.addEventListener === "function") {
      system.addEventListener("change", apply);
      stopSystem = () => system.removeEventListener("change", apply);
    } else if (typeof system.addListener === "function") {
      system.addListener(apply);
      stopSystem = () => system.removeListener(apply);
    }
  }
  return apply;
}
