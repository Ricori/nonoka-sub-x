import assert from "node:assert/strict";
import { test } from "node:test";
import { addTo, draftOf, patchOf } from "../src/pages/adminUserDraft.ts";

const user = {
  id: "usr_1", email: "a@example.com", name: "甲", role: "user", status: "active", transcribeRemaining: 3, llmRemaining: 10,
  syncEnabled: true, syncMaxEntries: 100, syncMaxBytes: 104857600, syncUsedEntries: 0, syncUsedBytes: 0, running: 0, createdAt: "",
};
const change = (fields) => patchOf(user, { ...draftOf(user), ...fields });

test("saving a user sends only what was changed", () => {
  assert.deepEqual(change({}), { patch: {}, error: "" });
  assert.deepEqual(change({ transcribe: "8" }).patch, { transcribeRemaining: 8 });
  assert.deepEqual(change({ maxMegabytes: "200", admin: true }).patch, { syncMaxBytes: 209715200, role: "admin" });
  assert.deepEqual(change({ name: " 乙 ", syncEnabled: false }).patch, { name: "乙", syncEnabled: false });
});

test("unlimited LLM requests are -1, and come back as a number", () => {
  assert.deepEqual(change({ llmUnlimited: true }).patch, { llmRemaining: -1 });
  const unlimited = { ...user, llmRemaining: -1 };
  assert.deepEqual(patchOf(unlimited, draftOf(unlimited)).patch, {});
  assert.deepEqual(patchOf(unlimited, { ...draftOf(unlimited), llmUnlimited: false, llm: "50" }).patch, { llmRemaining: 50 });
});

test("a value that is not a whole number is refused", () => {
  for (const fields of [{ transcribe: "" }, { transcribe: "-1" }, { llm: "1.5" }, { maxEntries: "x" }, { maxEntries: "100001" }, { name: " " }]) {
    assert.notEqual(change(fields).error, "", JSON.stringify(fields));
  }
});

test("quick add counts from what is typed", () => {
  assert.equal(addTo("3", 5), "8");
  assert.equal(addTo("", 5), "5");
});
