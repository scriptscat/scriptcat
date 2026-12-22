import { describe, it, expect } from "vitest";
import { spotlightBox } from "./geometry";

describe("聚光灯几何", () => {
  it("spotlightBox 应在目标四周加 padding", () => {
    const box = spotlightBox({ left: 100, top: 50, width: 200, height: 40 }, 6);
    expect(box).toEqual({ x: 94, y: 44, width: 212, height: 52 });
  });
});
