import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (file: string) => readFileSync(resolve(file), "utf8");
const globalCss = read("src/styles/global.css");

test("page layers are ordered so a higher overlay is never covered by a lower surface", () => {
  const order = ["sidebar", "fab", "topbar", "dropdown", "nav-scrim", "nav-drawer", "notification-scrim", "notification-panel", "modal", "modal-nested", "toast", "search", "preview"];
  const layers = order.map((name) => Number(new RegExp(`--z-${name}: (\\d+);`).exec(globalCss)?.[1]));
  assert.equal(layers.some(Number.isNaN), false);
  assert.deepEqual(layers, [...new Set(layers)].sort((a, b) => a - b));
});

test("stylesheets take page-level layers from the shared scale", () => {
  const sheets = (readdirSync(resolve("src"), { recursive: true }) as string[]).filter((file) => file.endsWith(".css"));
  for (const file of sheets) {
    // Single digits only order children inside one component.
    for (const [, value] of read(`src/${file}`).matchAll(/z-index:\s*(\d+)/g)) assert.ok(Number(value) < 10, `${file}: z-index ${value}`);
  }
});

test("the page extends into the safe area that fixed bars and toasts account for", () => {
  assert.match(read("index.html"), /viewport-fit=cover/);
  const app = read("src/App.module.css");
  assert.match(app, /:global\(\.mobile-topbar\) \{[^}]*var\(--safe-top\)/);
  assert.match(app, /:global\(\.toast\) \{[^}]*var\(--safe-bottom\)/);
  assert.match(read("src/components/Sidebar/Sidebar.module.css"), /:global\(\.mobile-sidebar\) \{[^}]*var\(--safe-top\)[^}]*var\(--safe-bottom\)/);
});
