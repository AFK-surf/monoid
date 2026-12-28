// The extension's one setting: where still.fail is (a dev cloud while working on it; the app's by default).
const ORIGIN = "https://app.still.fail";
const said = document.getElementById("said");
const field = document.getElementById("origin");

for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = chrome.i18n.getMessage(el.dataset.i18n);

// A storage reply belongs to the edit that started it. Even an empty field can be a newer edit.
const hint = said.textContent;
let revision = 0;
field.addEventListener("input", () => {
  revision++;
  delete said.dataset.error;
  if (said.textContent !== hint) said.textContent = hint;
});
chrome.storage.sync.get({ origin: ORIGIN }).then(({ origin }) => {
  if (revision === 0) field.value = origin;
});

// Only another valid submission supersedes a save. Typing alone supersedes its feedback.
let latestSave = 0;
let writing = Promise.resolve();
document.getElementById("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const saving = ++revision;
  const typed = field.value.trim() || ORIGIN;
  let origin, pattern;
  try {
    const url = new URL(typed);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("not a web address");
    origin = url.origin;
    pattern = `${url.protocol}//${url.hostname}/*`;
  } catch {
    said.dataset.error = "";
    said.textContent = chrome.i18n.getMessage("optionsInvalid");
    return;
  }
  latestSave = saving;
  // Another still.fail: leave asked for to reach its tabs (to open a chat picked there in place), while the click is
  // still one (before anything is waited on). Not given, a chat picked opens in a new tab instead.
  const allowed = origin === ORIGIN ? Promise.resolve(true) : chrome.permissions.request({ origins: [pattern] }).catch(() => false);
  await allowed;
  // Finish any write already started, even if it failed, then skip saves overtaken while waiting.
  await writing.catch(() => {});
  if (latestSave !== saving) return;
  writing = chrome.storage.sync.set({ origin });
  await writing;
  if (revision !== saving) return;
  field.value = origin;
  delete said.dataset.error;
  said.textContent = chrome.i18n.getMessage("optionsSaved");
});
