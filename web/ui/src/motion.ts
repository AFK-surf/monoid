// Motion reduced, or not, on the page's root (`data-reduced-motion`), which the styles read (styles/still.ts STILL).

/**
 * The page's motion reduced, or not, as `choice` says (a device's setting: `reduce`, `full`, or none to follow the
 * system's), from now on: again as the system's changes, and whenever what it returns is called (the setting changed).
 * Each page calls it before its first render; one with no setting of its own follows the system.
 */
export function followMotion(choice: () => string | undefined = () => undefined): () => void {
  const system = matchMedia("(prefers-reduced-motion: reduce)");
  const apply = () => {
    const chosen = choice();
    document.documentElement.toggleAttribute("data-reduced-motion", chosen === "reduce" || (chosen !== "full" && system.matches));
  };
  apply();
  system.addEventListener("change", apply);
  return apply;
}
