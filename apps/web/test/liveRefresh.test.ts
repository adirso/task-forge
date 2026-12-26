import assert from "node:assert/strict";
import test from "node:test";
import { createLiveRefresh } from "../src/lib/liveRefresh.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Every load waits until the test answers it. */
function setup() {
  const applied: string[] = [];
  const loads: Array<{ resolve: (value: string) => void; reject: (error: Error) => void }> = [];
  const live = createLiveRefresh<string>(() => new Promise((resolve, reject) => { loads.push({ resolve, reject }); }), (value) => applied.push(value));
  return { applied, loads, live };
}

test("an older response cannot replace a newer one", async () => {
  const { applied, loads, live } = setup();
  void live.refresh(); void live.refresh();
  loads[1]!.resolve("new"); await settle();
  loads[0]!.resolve("old"); await settle();
  assert.deepEqual(applied, ["new"]);
});

test("a failed refresh changes nothing and the next one still applies", async () => {
  const { applied, loads, live } = setup();
  const failed = live.refresh();
  loads[0]!.reject(new Error("offline"));
  await failed;
  assert.deepEqual(applied, []);
  void live.refresh();
  loads[1]!.resolve("back"); await settle();
  assert.deepEqual(applied, ["back"]);
});

test("a failed newer refresh does not block an older one that succeeded", async () => {
  const { applied, loads, live } = setup();
  void live.refresh(); void live.refresh();
  loads[1]!.reject(new Error("offline")); await settle();
  loads[0]!.resolve("first"); await settle();
  assert.deepEqual(applied, ["first"]);
});

test("a response on its way is dropped once something changes here", async () => {
  const { applied, loads, live } = setup();
  void live.refresh();
  live.discard();
  loads[0]!.resolve("before the change"); await settle();
  assert.deepEqual(applied, []);
});

test("nothing loads or applies during a hold, and the last release catches up once", async () => {
  const { applied, loads, live } = setup();
  void live.refresh();
  const releaseDrag = live.hold();
  let saved!: () => void;
  const saving = live.during(() => new Promise<void>((resolve) => { saved = resolve; }));
  loads[0]!.resolve("before the drag");
  void live.refresh(); void live.refresh(); await settle();
  releaseDrag(); releaseDrag();
  assert.equal(loads.length, 1);
  saved(); await saving;
  assert.equal(loads.length, 2);
  loads[1]!.resolve("after the save"); await settle();
  assert.deepEqual(applied, ["after the save"]);
});

test("a hold that skipped nothing loads nothing, and a failed save still releases", async () => {
  const { loads, live } = setup();
  live.hold()();
  await assert.rejects(live.during(async () => { throw new Error("not saved"); }), /not saved/);
  assert.equal(loads.length, 0);
  void live.refresh();
  assert.equal(loads.length, 1);
});
