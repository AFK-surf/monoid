// Read before the first paint (a classic script: the page's policy runs no inline one), so a console chosen dark
// (org_bridge.mjs keeps `org.dark`) never starts on the light ground.
try {
  if (localStorage.getItem("org.dark") === "true") document.documentElement.classList.add("dark");
} catch {}
