import { describe, expect, it } from "vitest";
import { memoryDrive } from "../lib/drive.ts";
import { once } from "../lib/once.ts";

describe("once", () => {
  it("acts for the first caller and gives later ones what it recorded", async () => {
    const store = memoryDrive();
    let acted = 0;
    const act = async () => ({ ts: String(++acted) });
    expect(await once(store, "news", act)).toEqual({ first: true, result: { ts: "1" } });
    expect(await once(store, "news", act)).toEqual({ first: false, result: { ts: "1" } });
    expect(await once(store, " news ", act)).toEqual({ first: false, result: { ts: "1" } });
    expect(acted).toBe(1);
  });

  it("lets only one of two callers at the same time act", async () => {
    const store = memoryDrive();
    let acted = 0;
    const act = async () => {
      acted++;
      return "posted";
    };
    const results = await Promise.all([once(store, "race", act), once(store, "race", act)]);
    expect(acted).toBe(1);
    expect(results.map((result) => result.first).sort()).toEqual([false, true]);
  });

  it("releases the key when acting fails", async () => {
    const store = memoryDrive();
    await expect(
      once(store, "flaky", async () => {
        throw new Error("slack down");
      }),
    ).rejects.toThrow(/slack down/);
    expect(await once(store, "flaky", async () => "ok")).toEqual({ first: true, result: "ok" });
  });

  it("keeps keys apart", async () => {
    const store = memoryDrive();
    await once(store, "a", async () => 1);
    expect(await once(store, "b", async () => 2)).toEqual({ first: true, result: 2 });
  });
});
