import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { KvState, ReadOnlyKV, type KvLike } from "../src/state.ts";
import { NOW } from "./helpers.ts";

describe("ReadOnlyKV (dry run state)", () => {
  it("reads the real table, keeps writes in memory, never writes through", async () => {
    const real = new Map<string, string>([["alert#w1|state", JSON.stringify({ level: 2, sentLevel: 2, sentAt: NOW.toISOString() })]]);
    let realWrites = 0;
    const db: KvLike = {
      async get(pk, sk) {
        return real.get(`${pk}|${sk}`) ?? null;
      },
      async put() {
        realWrites++;
      },
    };
    const ro = new ReadOnlyKV(db);
    const s = new KvState(ro, () => NOW);
    assert.equal((await s.getAlert("w1"))?.level, 2); // read from the real table
    await s.putAlert("w1", { level: 3, sentLevel: 3, sentAt: NOW.toISOString() });
    await s.putFailures("openai", 1);
    assert.equal(realWrites, 0);
    assert.equal((await s.getAlert("w1"))?.level, 3); // sees its own write
    assert.equal(ro.writes.size, 2);
    assert.ok(ro.reads >= 1);
  });
});

describe("KvState", () => {
  it("names the item when stored data is not valid JSON", async () => {
    const db: KvLike = { get: async () => "{not json", put: async () => {} };
    await assert.rejects(new KvState(db, () => NOW).getAlert("openai#key#k1"), /alert#openai#key#k1\/state.*not valid JSON/);
  });
});
