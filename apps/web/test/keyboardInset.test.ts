import assert from "node:assert/strict";
import test from "node:test";
import { hiddenEdges } from "../src/lib/useKeyboardInset";

test("no space is hidden without a keyboard", () => {
  assert.deepEqual(hiddenEdges(812, { height: 812, offsetTop: 0, scale: 1 }), { top: 0, bottom: 0 });
  assert.deepEqual(hiddenEdges(780, { height: 812, offsetTop: 0, scale: 1 }), { top: 0, bottom: 0 });
});

test("the keyboard hides the bottom, and the top once the page is panned", () => {
  assert.deepEqual(hiddenEdges(812, { height: 460, offsetTop: 0, scale: 1 }), { top: 0, bottom: 352 });
  assert.deepEqual(hiddenEdges(812, { height: 460, offsetTop: 120, scale: 1 }), { top: 120, bottom: 232 });
});

test("pinch zoom is not mistaken for a keyboard", () => {
  assert.deepEqual(hiddenEdges(812, { height: 406, offsetTop: 100, scale: 2 }), { top: 0, bottom: 0 });
});
