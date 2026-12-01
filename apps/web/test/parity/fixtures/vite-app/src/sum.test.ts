import { describe, it, expect, vi, beforeEach } from "vitest";
import { sum, slow } from "./sum.ts";

describe("sum", () => {
  let calls = 0;
  beforeEach(() => {
    calls++;
  });
  it("adds numbers", () => {
    expect(sum(1, 2, 3)).toBe(6);
  });
  it("is zero for nothing", () => {
    expect(sum()).toBe(0);
    expect(calls).toBeGreaterThan(0);
  });
  it("is wrong on purpose", () => {
    expect(sum(2, 2)).toBe(5);
  });
});

describe("helpers", () => {
  it("vi.fn records calls", () => {
    const f = vi.fn((x: number) => x * 2);
    expect(f(3)).toBe(6);
    expect(f).toHaveBeenCalledWith(3);
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("awaits promises", async () => {
    await expect(slow(5)).resolves.toBe("done");
  });
  it("matches objects", () => {
    expect({ a: 1, b: [1, 2] }).toEqual({ a: 1, b: [1, 2] });
    expect(() => JSON.parse("{")).toThrow();
  });
  it.skip("is skipped", () => {
    expect(1).toBe(2);
  });
});
