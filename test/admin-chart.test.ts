import "./admin-words.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import preact from "@preact/preset-vite";
import { vanillaExtractPlugin } from "@vanilla-extract/vite-plugin";
import { isValidElement, toChildArray, type ComponentChildren, type VNode } from "preact";
import { createServer } from "vite";
import { adminPlugins } from "../web/admin-build.ts";
import { clientMetrics } from "../web/src/admin/views/admin-client-metrics.ts";
import { uiAlias } from "../web/ui/alias.ts";

function* elements(node: ComponentChildren): Generator<VNode<{ className?: string }>> {
  for (const child of toChildArray(node)) {
    if (!isValidElement(child)) continue;
    yield child;
    yield* elements(child.props.children);
  }
}

test("the admin latency chart gives each line a distinct matching legend key across gaps", async (t) => {
  const server = await createServer({
    configFile: false, logLevel: "silent", root: fileURLToPath(new URL("../web/", import.meta.url)),
    plugins: [preact({ prefreshEnabled: false }), vanillaExtractPlugin(), ...adminPlugins()], resolve: { alias: [uiAlias] },
    server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(() => server.close());
  const { LoadChart } = await server.ssrLoadModule("/src/admin/relays.tsx");
  const { legend } = await server.ssrLoadModule("/src/admin/console.css.ts");
  const series = { first_page: [100, null, null], chat_open: [null, 50, null], interaction: [null, null, 100] };
  const view = clientMetrics({ day: { empty: false, series } }, "day", 0);
  const chart = view.local.charts.find((c) => c.id === "uiP95")!;
  const nodes = [...elements(LoadChart({ chart, ticks: [] }))];
  const lines = nodes.filter((e) => e.type === "g").map((e) => e.props.className);
  const keys = nodes.filter((e) => e.props.className?.split(" ").includes(legend));
  assert.equal(new Set(lines.filter(Boolean)).size, 3);
  assert.deepEqual(keys.map((e) => e.props.children), chart.series.map((s) => s.label));
  assert.deepEqual(keys.map((e) => e.props.className!.split(" ").find((name) => name !== legend)), lines);
});
