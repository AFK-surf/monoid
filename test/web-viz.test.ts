import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const components = readFileSync(new URL("../web/src/viz/components.js", import.meta.url), "utf8");

// Run the registered chart with just the nodes it writes, without a browser or layout.
function chart(type: string, data: object) {
  class Node {
    tag = "";
    attrs: Record<string, string> = {};
    style = { cssText: "" };
    children: (Node | string)[] = [];
    setAttribute(k: string, v: string) { this.attrs[k] = v; }
    getAttribute(k: string) { return this.attrs[k] ?? null; }
    hasAttribute(k: string) { return Object.hasOwn(this.attrs, k); }
    append(child: Node | string) { this.children.push(child); }
    replaceChildren(...children: Node[]) { this.children = children; }
    all(tag: string): Node[] {
      return this.children.flatMap(child => typeof child === "string" ? [] : child.tag === tag ? [child] : child.all(tag));
    }
  }
  const createElement = (tag: string) => Object.assign(new Node(), { tag });
  const elements = new Map<string, new () => Node & { draw(): void }>();
  runInNewContext(components, {
    Node, HTMLElement: Node, window: {}, addEventListener() {}, ResizeObserver: class { observe() {} },
    customElements: { get: elements.get.bind(elements), define: elements.set.bind(elements) },
    document: { createElement, createElementNS: (_: string, tag: string) => createElement(tag), createTextNode: String, getElementById: () => null },
  });
  const Chart = elements.get("viz-chart")!;
  const el = new Chart();
  el.attrs = { type, unit: " ms", data: JSON.stringify(data) };
  el.draw();
  return el;
}

test("a stacked bar keeps gains above zero and losses below it even when they cancel", () => {
  const stack = (values: number[]) => {
    const bar = chart("bar", {
      labels: ["Mon"], series: values.map(value => ({ values: [value] })),
    });
    bar.setAttribute("stacked", "");
    bar.draw();
    return bar;
  };
  const bar = stack([6, -4, 4, -6]);
  const ticks = bar.all("text").map(t => t.children[0]);
  for (const v of [-10, 0, 10]) assert.ok(ticks.includes(`${v.toLocaleString()} ms`));

  // Swap the first gain and loss. Neither should move the other.
  const paths = bar.all("path").map(p => p.attrs.d);
  assert.equal(paths.length, 4);
  const swapped = stack([-4, 6, 4, -6]).all("path").map(p => p.attrs.d);
  assert.deepEqual(swapped, [paths[1], paths[0], paths[2], paths[3]]);
});

test("an all-zero donut shows the real total and no slices", () => {
  const el = chart("donut", { labels: ["Read", "Write"], values: [0, 0] });
  const zero = (0).toLocaleString() + " ms";
  assert.deepEqual(el.all("text")[0]?.children, [zero]);
  assert.equal(el.all("path").length, 0);
  assert.deepEqual(el.all("b").map(n => n.children[0]), [zero, zero]);
});

test("zero pie slices keep their legend colors without taking pointer hits", () => {
  const el = chart("pie", { items: [{ label: "Idle", value: 0 }, { label: "Read", value: 7 }, { label: "Write", value: 0 }] });
  const paths = el.all("path");
  assert.deepEqual(paths.map(n => n.attrs["data-tooltip"]), [`Read: ${(7).toLocaleString()} ms (${(100).toLocaleString()}%)`]);
  assert.equal(paths[0]?.attrs.fill, "var(--viz-series-2)");
  assert.deepEqual(el.all("i").map(n => n.style.cssText), [1, 2, 3].map(i => `background:var(--viz-series-${i})`));
});
