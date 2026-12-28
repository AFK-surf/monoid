import assert from "node:assert/strict";
import test from "node:test";
import { backendSearchRenamed, bootText, browserOf, chineseFor, guideFor, hasGraphics, hasSupportedGraphics, hasWebgl2, hasWebgl2Api, hasWebgpu, langFor, splitBold, wantsWebgpu, type Lang } from "../web/src/app/gpu.ts";

const LANGS: Lang[] = ["zh", "zh-TW", "en", "ja", "ko"];
/** The word each language's Retry button says (common.json's, web-login.json's), which every way ends on. */
const RETRY: Record<Lang, string> = { zh: "重试", "zh-TW": "重試", en: "Retry", ja: "再試行", ko: "다시 시도" };

/** A canvas as the probe sees one: what it was asked, and whether its context was let go. */
function canvas(gives: boolean) {
  const asked: string[] = [];
  let lost = 0;
  const c = {
    asked,
    lost: () => lost,
    getContext(kind: "webgl2") {
      asked.push(kind);
      return gives ? { getExtension: (name: string) => (name === "WEBGL_lose_context" ? { loseContext: () => { lost++; } } : null) } : null;
    },
  };
  return c;
}

test("the probe asks a canvas of its own, never the app's, and lets its context go", () => {
  const app = canvas(true);
  const made: ReturnType<typeof canvas>[] = [];
  const ok = hasWebgl2(() => {
    const c = canvas(true);
    made.push(c);
    return c;
  });
  assert.equal(ok, true);
  assert.equal(made.length, 1);
  assert.deepEqual(made[0]!.asked, ["webgl2"]);
  assert.equal(made[0]!.lost(), 1);
  // the app's canvas is asked nothing: Invar's host asks it first, with its own attributes (host.js setupGL)
  assert.deepEqual(app.asked, []);
});

test("hasWebgl2Api checks WebGL2RenderingContext without creating a canvas or GL context", () => {
  assert.equal(hasWebgl2Api({ WebGL2RenderingContext: function WebGL2RenderingContext() {} }), true);
  assert.equal(hasWebgl2Api({}), false);
  assert.equal(hasWebgl2Api(null), false);
  assert.equal(hasWebgl2Api({ get WebGL2RenderingContext(): never { throw new Error("blocked"); } }), false);
});

test("no WebGL 2, or a canvas that throws, is no WebGL 2", () => {
  assert.equal(hasWebgl2(() => canvas(false)), false);
  assert.equal(hasWebgl2(() => { throw new Error("no canvas"); }), false);
});

test("hasWebgpu checks navigator.gpu.requestAdapter synchronously without invoking it, and hasGraphics accepts WebGL 2 or WebGPU", () => {
  let adapterRequested = 0;
  const navWithGpu = { gpu: { requestAdapter: () => { adapterRequested++; return Promise.resolve(null); } } };
  assert.equal(hasWebgpu(navWithGpu), true);
  assert.equal(adapterRequested, 0, "hasWebgpu must not invoke requestAdapter during boot probe");
  assert.equal(hasWebgpu({ gpu: {} }), false);
  assert.equal(hasWebgpu({ gpu: null }), false);
  assert.equal(hasWebgpu({}), false);
  assert.equal(hasWebgpu(null), false);
  assert.equal(hasWebgpu({ get gpu(): never { throw new Error("blocked"); } }), false);

  assert.equal(hasGraphics(() => canvas(true), null), true);
  assert.equal(hasGraphics(() => canvas(false), navWithGpu), true);
  assert.equal(hasGraphics(() => canvas(false), {}), false);
  assert.equal(adapterRequested, 0);
});

test("wantsWebgpu and hasSupportedGraphics match host.js backend selection and short-circuit on WebGL 2", () => {
  assert.equal(wantsWebgpu(""), false);
  assert.equal(wantsWebgpu("?INVAR_WEB_BACKEND=webgl2"), false);
  assert.equal(wantsWebgpu("?INVAR_WEB_BACKEND=auto"), false);
  assert.equal(wantsWebgpu("?INVAR_WEB_BACKEND=webgpu"), true);
  assert.equal(wantsWebgpu("?foo=1&INVAR_WEB_BACKEND=%20WebGPU%20"), true);
  // the old name is not read here: the entry brings it to the new one first (backendSearchRenamed), as Invar's host,
  // which no longer reads it, must see it
  assert.equal(wantsWebgpu("?MBUI_WEB_BACKEND=webgpu"), false);
  assert.equal(wantsWebgpu(backendSearchRenamed("?MBUI_WEB_BACKEND=webgpu")!), true);

  let gpuChecks = 0;
  const checkGpu = () => { gpuChecks++; return true; };

  // WebGL 2 present: short-circuits without touching WebGPU
  assert.equal(hasSupportedGraphics("?INVAR_WEB_BACKEND=webgpu", () => true, checkGpu), true);
  assert.equal(gpuChecks, 0);

  // WebGL 2 absent, default / webgl2: rejects without touching WebGPU
  assert.equal(hasSupportedGraphics("", () => false, checkGpu), false);
  assert.equal(hasSupportedGraphics("?INVAR_WEB_BACKEND=webgl2", () => false, checkGpu), false);
  assert.equal(gpuChecks, 0);

  // WebGL 2 absent, explicit webgpu: checks WebGPU
  assert.equal(hasSupportedGraphics("?INVAR_WEB_BACKEND=webgpu", () => false, checkGpu), true);
  assert.equal(gpuChecks, 1);
  assert.equal(hasSupportedGraphics("?INVAR_WEB_BACKEND=webgpu", () => false, () => false), false);

  // the three ways a WebGPU-only browser may be asked: the new name, the old one, and both disagreeing
  assert.equal(hasSupportedGraphics("?INVAR_WEB_BACKEND=webgpu", () => false, () => true), true);
  assert.equal(hasSupportedGraphics(backendSearchRenamed("?MBUI_WEB_BACKEND=webgpu")!, () => false, () => true), true);
  assert.equal(
    hasSupportedGraphics(backendSearchRenamed("?INVAR_WEB_BACKEND=webgl2&MBUI_WEB_BACKEND=webgpu")!, () => false, () => true),
    false,
  );
});

test("backendSearchRenamed brings an old link's backend to the new name, the new one deciding where given (even empty)", () => {
  assert.equal(backendSearchRenamed(""), null);
  assert.equal(backendSearchRenamed("?INVAR_WEB_BACKEND=webgpu"), null);
  assert.equal(backendSearchRenamed("?foo=1"), null);
  assert.equal(backendSearchRenamed("?MBUI_WEB_BACKEND=webgpu"), "?INVAR_WEB_BACKEND=webgpu");
  assert.equal(backendSearchRenamed("?a=1&MBUI_WEB_BACKEND=WebGPU&b=2"), "?a=1&b=2&INVAR_WEB_BACKEND=WebGPU");
  assert.equal(backendSearchRenamed("?INVAR_WEB_BACKEND=webgl2&MBUI_WEB_BACKEND=webgpu"), "?INVAR_WEB_BACKEND=webgl2");
  assert.equal(backendSearchRenamed("?MBUI_WEB_BACKEND=webgpu&INVAR_WEB_BACKEND="), "?INVAR_WEB_BACKEND=");
  assert.equal(backendSearchRenamed("?MBUI_WEB_BACKEND="), "?INVAR_WEB_BACKEND=");
});

const UA = {
  chrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  edge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0",
  opera: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 OPR/120.0.0.0",
  firefox: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:145.0) Gecko/20100101 Firefox/145.0",
  safari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15",
  android: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36",
  iosChrome: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/142.0 Mobile/15E148 Safari/604.1",
};

test("each browser is told its own way to turn acceleration on", () => {
  assert.deepEqual(browserOf(UA.chrome), { kind: "chromium", name: "Chrome", scheme: "chrome" });
  assert.deepEqual(browserOf(UA.chrome, true), { kind: "chromium", name: "Brave", scheme: "brave" });
  assert.deepEqual(browserOf(UA.edge), { kind: "chromium", name: "Edge", scheme: "edge" });
  assert.deepEqual(browserOf(UA.opera), { kind: "chromium", name: "Opera", scheme: "opera" });
  assert.deepEqual(browserOf(UA.firefox), { kind: "firefox" });
  assert.deepEqual(browserOf(UA.safari), { kind: "safari" });
  // a phone's Chromium has no settings page for it
  assert.deepEqual(browserOf(UA.android), { kind: "other" });
  assert.deepEqual(browserOf(UA.iosChrome), { kind: "other" });

  for (const lang of [...LANGS, true, false] as const) {
    assert.equal(guideFor(browserOf(UA.edge), lang).steps[0]!.address, "edge://settings/system");
    assert.equal(guideFor(browserOf(UA.chrome, true), lang).steps[0]!.address, "brave://settings/system");
    assert.equal(guideFor(browserOf(UA.firefox), lang).steps[0]!.address, "about:preferences#general");
    const retry = RETRY[lang === true ? "zh" : lang === false ? "en" : lang];
    for (const ua of Object.values(UA)) {
      const g = guideFor(browserOf(ua), lang);
      assert.equal(g.steps.length, 3, ua);
      assert.equal(g.retry, retry, ua);
      // every way ends with what to press here once it is done: never a dead end
      assert.ok(JSON.stringify(g.steps.at(-1)).includes(retry), `${lang} ${ua}`);
      assert.ok(g.lead.includes(retry), `${lang} ${ua}`);
      // every word is the catalog's: no key said in place of one, no `{name}` or `[[` left unfilled
      assert.doesNotMatch(JSON.stringify(g), /web-boot\.|\{\w+\}|\[\[|\]\]/, `${lang} ${ua}`);
      // the words people read never name an app by device (the MoonBit app's AGENTS.md, the terms)
      assert.doesNotMatch(JSON.stringify(g), /电脑版|手机版|桌面端|移动端|触屏设备/, ua);
    }
  }
});

test("the guide says each language's own words, names the host's product, and draws settings stronger", () => {
  const edge = browserOf(UA.edge);
  assert.equal(guideFor(edge, "en").title, "Turn on hardware acceleration");
  assert.equal(guideFor(edge, "zh").title, "打开浏览器的硬件加速");
  assert.equal(guideFor(edge, "zh-TW").title, "開啟瀏覽器的硬體加速");
  assert.equal(guideFor(edge, "ja").title, "ハードウェアアクセラレーションをオンにする");
  assert.equal(guideFor(edge, "ko").title, "하드웨어 가속 켜기");
  // (true and false: Chinese and English, as the guide was asked before it spoke five)
  assert.deepEqual(guideFor(edge, true), guideFor(edge, "zh"));
  assert.deepEqual(guideFor(edge, false), guideFor(edge, "en"));

  for (const lang of LANGS) {
    assert.ok(guideFor(edge, lang).lead.startsWith("still.fail"), lang);
    const g = guideFor(edge, lang, "monoid");
    assert.ok(g.lead.startsWith("monoid"), lang);
    assert.ok(!JSON.stringify(g).includes("still.fail"), lang);
    // Edge's setting, by its name in that language, drawn stronger
    assert.deepEqual(g.steps[1]!.words.filter((w) => typeof w !== "string"), [{ b: lang === "zh" || lang === "zh-TW" || lang === "ja" ? `「${bootText(lang, "web-boot.gpu.setting.edge")}」` : bootText(lang, "web-boot.gpu.setting.edge") }], lang);
    assert.ok(g.note.some((w) => typeof w !== "string" && w.b === "edge://gpu"), lang);
  }
  assert.deepEqual(guideFor(edge, "en").steps[1]!.words, ["Turn on ", { b: "Use graphics acceleration when available" }, "."]);
  assert.deepEqual(guideFor(browserOf(UA.firefox), "zh").steps[1]!.words, ["在", { b: "「性能」" }, "里取消勾选", { b: "「使用推荐的性能设置」" }, "，再勾选", { b: "「自动启用硬件加速」" }, "。"]);

  // A browser's name is spaced from CJK words, "this browser" in CJK words is not.
  assert.ok(guideFor(edge, "zh").lead.includes("Edge 现在没有开启"));
  assert.ok(guideFor(browserOf(UA.android), "zh").lead.includes("。这个浏览器现在没有开启"));
  assert.ok(guideFor(browserOf(UA.android), "zh-TW").lead.includes("。這個瀏覽器目前沒有開啟"));
  assert.ok(guideFor(browserOf(UA.android), "ja").lead.includes("このブラウザでは"));
  assert.ok(guideFor(browserOf(UA.firefox), "ja").lead.includes("Firefox では"));
  assert.ok(guideFor(browserOf(UA.android), "ko").lead.includes("이 브라우저에서"));
  assert.ok(guideFor(browserOf(UA.android), "en").lead.includes("WebGL 2. This browser has"));
});

test("the load's words under the mark, each language's, naming the host's product", () => {
  assert.equal(bootText("en", "web-boot.boot.failed", { product: "monoid" }), "monoid did not finish loading. Check the connection and load it again.");
  assert.equal(bootText("zh", "web-boot.boot.failed", { product: "still.fail" }), "still.fail 没有加载完成，检查网络后重新加载。");
  const reload: Record<Lang, string> = { zh: "重新加载", "zh-TW": "重新載入", en: "Reload", ja: "再読み込み", ko: "다시 불러오기" };
  for (const lang of LANGS) {
    assert.equal(bootText(lang, "web-boot.boot.reload"), reload[lang]);
    assert.ok(bootText(lang, "web-boot.boot.failed", { product: "monoid" }).startsWith("monoid"), lang);
    assert.ok(bootText(lang, "web-boot.boot.slow").length > 0, lang);
  }
});

test("[[…]] is drawn stronger where each language puts it", () => {
  assert.deepEqual(splitBold("Turn on [[X]]."), ["Turn on ", { b: "X" }, "."]);
  assert.deepEqual(splitBold("[[「性能」]]里[[「A」]]"), [{ b: "「性能」" }, "里", { b: "「A」" }]);
  assert.deepEqual(splitBold("plain"), ["plain"]);
});

test("the page speaks the language the app was set to here, else the browser's", () => {
  assert.equal(chineseFor("en-US", null), false);
  assert.equal(chineseFor("zh-CN", null), true);
  assert.equal(chineseFor("en-US", JSON.stringify({ language: "zh" })), true);
  assert.equal(chineseFor("zh-CN", JSON.stringify({ language: "en" })), false);
  assert.equal(chineseFor("zh-TW", "not json"), true);
  assert.equal(chineseFor("en-GB", JSON.stringify({ language: "system" })), false);
  assert.equal(chineseFor("", null), false);

  assert.equal(langFor("en-US", null), "en");
  assert.equal(langFor("", null), "en");
  assert.equal(langFor("fr-FR", null), "en");
  assert.equal(langFor("zh-CN", null), "zh");
  assert.equal(langFor("zh-Hans-HK", null), "zh");
  assert.equal(langFor("zh-TW", null), "zh-TW");
  assert.equal(langFor("zh-HK", null), "zh-TW");
  assert.equal(langFor("zh-Hant", null), "zh-TW");
  assert.equal(langFor("ja-JP", null), "ja");
  assert.equal(langFor("ko-KR", null), "ko");
  for (const lang of LANGS) assert.equal(langFor("en-US", JSON.stringify({ language: lang })), lang);
  assert.equal(langFor("en-US", JSON.stringify({ lang: "ja" })), "ja");
  assert.equal(langFor("en-US", JSON.stringify({ language: "zh-Hant" })), "zh-TW");
  assert.equal(langFor("ko-KR", JSON.stringify({ language: "system" })), "ko");
  assert.equal(langFor("ja", JSON.stringify({ language: "fr" })), "ja");
  assert.equal(langFor("zh-TW", "not json"), "zh-TW");
});
