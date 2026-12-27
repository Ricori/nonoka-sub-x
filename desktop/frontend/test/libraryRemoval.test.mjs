import assert from "node:assert/strict";
import test from "node:test";
import { planRemoval, removalBlocked, runRemoval } from "../src/home/libraryRemoval.ts";

const local = (id, fingerprint = "") => ({ kind: "local", entry: { id, title: id, fingerprint } });
const cloud = (id, fingerprint = "", status = "completed") => ({ kind: "cloud", entry: { id, title: id, fingerprint, status } });
const none = new Set();

function host(overrides = {}) {
  const calls = [];
  return {
    calls,
    busy: () => false,
    removeMedia: async (id) => { calls.push(`media:${id}`); },
    deleteCloud: async (id) => { calls.push(`cloud:${id}`); },
    ...overrides,
  };
}

test("busy videos and cloud tasks cannot be picked", () => {
  assert.equal(removalBlocked(local("a"), () => false, none), "");
  assert.notEqual(removalBlocked(local("a"), (id) => id === "a", none), "");
  assert.equal(removalBlocked(cloud("c"), () => true, none), "");
  assert.notEqual(removalBlocked(cloud("c", "", "running"), () => false, none), "");
  assert.notEqual(removalBlocked(cloud("c"), () => false, new Set(["c"])), "");
});

test("cloud copies of local videos go only when asked for", async () => {
  const copies = [cloud("ca", "fa").entry, cloud("cb", "fb", "running").entry, cloud("other", "fx").entry, cloud("bare").entry];
  const plan = planRemoval([local("a", "fa"), local("b", "fb"), local("plain"), cloud("only", "fo")], copies);
  assert.deepEqual(plan.cloudCopies.map((entry) => entry.id), ["ca"]);

  const kept = host();
  await runRemoval(plan, false, kept);
  assert.deepEqual(kept.calls, ["cloud:only", "media:a", "media:b", "media:plain"]);

  const deleted = host();
  const outcome = await runRemoval(plan, true, deleted);
  assert.deepEqual(deleted.calls, ["cloud:only", "cloud:ca", "media:a", "media:b", "media:plain"]);
  assert.deepEqual(outcome.deletedCloud, ["only", "ca"]);
});

test("a refused cloud delete keeps the local video, and the rest still go", async () => {
  const plan = planRemoval([local("a", "fa"), local("b")], [cloud("ca", "fa").entry]);
  const refusing = host({ deleteCloud: async () => { throw new Error("offline"); } });
  const outcome = await runRemoval(plan, true, refusing);
  assert.deepEqual(outcome.removedMedia, ["b"]);
  assert.deepEqual(outcome.failed, [{ key: "local:a", title: "a", message: "offline" }]);
});

test("a video that started processing meanwhile is left alone, cloud copy included", async () => {
  const plan = planRemoval([local("a", "fa")], [cloud("ca", "fa").entry]);
  const working = host({ busy: () => true });
  const outcome = await runRemoval(plan, true, working);
  assert.deepEqual(working.calls, []);
  assert.equal(outcome.failed.length, 1);
});
