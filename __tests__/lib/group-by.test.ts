// @vitest-environment node
/** lib/group-by — native passthrough plus the pre-ES2024 Map fallback shim. */
import { describe, it, expect, afterEach } from "vitest";
import { groupBy } from "@/lib/group-by";

afterEach(() => {
  // restore the native implementation if a test removed it
  if (typeof Object.groupBy !== "function" && nativeGroupBy) {
    Object.groupBy = nativeGroupBy;
  }
});
const nativeGroupBy = Object.groupBy;

describe("groupBy", () => {
  it("groups items by key (native path)", () => {
    const out = groupBy([1, 2, 3, 4], (n) => (n % 2 ? "odd" : "even"));
    expect(out).toEqual({ odd: [1, 3], even: [2, 4] });
  });

  it("falls back to the Map shim when Object.groupBy is missing", () => {
    // @ts-expect-error — deliberately deleting the native implementation
    Object.groupBy = undefined;
    const out = groupBy(
      [
        { k: "a", v: 1 },
        { k: "b", v: 2 },
        { k: "a", v: 3 },
      ],
      (x) => x.k
    );
    expect(out).toEqual({
      a: [
        { k: "a", v: 1 },
        { k: "a", v: 3 },
      ],
      b: [{ k: "b", v: 2 }],
    });
    expect(groupBy([], (x: number) => x)).toEqual({});
  });
});
