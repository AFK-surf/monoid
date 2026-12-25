// still.fail's page (web/src/app/core.ts) runs the app as a classic script beside the host's (`/mbui/app.js`): this
// one boots the pure-Pion build beside it (stillfail_web.mjs), named by the same build as this script's address.
(() => {
  const here = document.currentScript && document.currentScript.src ? document.currentScript.src : location.href;
  const cleanParams = new URLSearchParams(new URL(here).search);
  cleanParams.delete("r");
  const cleanSearch = cleanParams.toString() ? "?" + cleanParams.toString() : "";
  const at = new URL("stillfail_web.mjs" + cleanSearch, here);
  const wasmParams = new URLSearchParams(cleanParams);
  if (typeof globalThis.__mbWasmHash === "string" && /^[0-9a-f]{64}$/.test(globalThis.__mbWasmHash) && !wasmParams.has("h")) {
    wasmParams.set("h", globalThis.__mbWasmHash);
  }
  const wasmSearch = wasmParams.toString() ? "?" + wasmParams.toString() : "";
  const beforeRun = typeof globalThis.__mbBeforeRun === "function" ? globalThis.__mbBeforeRun : undefined;
  const delays = [0, 1000, 2500, 5000];
  const waitOnline = () => {
    if (typeof navigator === "undefined" || navigator.onLine !== false || typeof addEventListener !== "function") {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        removeEventListener("online", finish);
        resolve();
      };
      const timer = setTimeout(finish, 15_000);
      addEventListener("online", finish, { once: true });
    });
  };
  const importWithRetry = async () => {
    let lastError;
    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (attempt > 0) {
        await waitOnline();
        if (delays[attempt] > 0) await new Promise((r) => setTimeout(r, delays[attempt]));
      }
      const target = attempt === 0 ? at.href : `${at.href}${at.href.includes("?") ? "&" : "?"}r=${attempt}`;
      try {
        return await import(target);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  };
  const booted = importWithRetry().then((m) =>
    m.bootStillfail({
      wasmUrl: new URL("stillfail_web.wasm" + wasmSearch, here),
      wordsUrl: (lang) => new URL(`words-${lang}.txt${at.search}`, here).href,
      pdfWorkerUrl: new URL("pdf_worker.mjs" + at.search, here),
      pdfWasmUrl: new URL("pdf-worker.wasm" + at.search, here),
      beforeRun,
    }),
  );
  if (typeof globalThis.__mbappBoot === "function") {
    globalThis.__mbappBoot(booted);
  } else {
    booted.catch((e) => console.error("still.fail (Pion):", e));
  }
})();
