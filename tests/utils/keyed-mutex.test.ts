import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { KeyedMutex } from "../../src/utils/keyed-mutex.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("KeyedMutex", () => {
  it("runs tasks with the same key one at a time, in arrival order", async () => {
    const mutex = new KeyedMutex();
    const events: string[] = [];
    const task = (name: string) => async () => {
      events.push(`${name} start`);
      await tick();
      await tick();
      events.push(`${name} end`);
      return name;
    };
    const results = await Promise.all([mutex.run("doctor-1", task("a")), mutex.run("doctor-1", task("b")), mutex.run("doctor-1", task("c"))]);
    assert.deepEqual(results, ["a", "b", "c"]);
    assert.deepEqual(events, ["a start", "a end", "b start", "b end", "c start", "c end"]);
  });

  it("does not make different keys wait for each other", async () => {
    const mutex = new KeyedMutex();
    const events: string[] = [];
    const task = (name: string) => async () => {
      events.push(`${name} start`);
      await tick();
      events.push(`${name} end`);
    };
    await Promise.all([mutex.run("doctor-1", task("a")), mutex.run("doctor-2", task("b"))]);
    assert.deepEqual(events, ["a start", "b start", "a end", "b end"]);
  });

  it("releases the lock when a task fails, and forgets idle keys", async () => {
    const mutex = new KeyedMutex();
    await assert.rejects(mutex.run("k", async () => Promise.reject(new Error("boom"))), /boom/);
    assert.equal(await mutex.run("k", async () => "next"), "next");
    assert.equal(mutex.activeKeys, 0);
  });

  it("a check-then-write with an await inside stays atomic per key (no lost update)", async () => {
    const mutex = new KeyedMutex();
    let counter = 0;
    await Promise.all(
      Array.from({ length: 50 }, () =>
        mutex.run("counter", async () => {
          const read = counter;
          await tick();
          counter = read + 1;
        }),
      ),
    );
    assert.equal(counter, 50);
  });
});
