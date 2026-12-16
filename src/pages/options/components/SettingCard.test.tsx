import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { SettingCard } from "./SettingCard";

afterEach(cleanup);

describe("设置卡片原语", () => {
  it("SettingCard 渲染标题/描述并用 register 挂 ref", () => {
    const reg = vi.fn(() => vi.fn());
    render(
      <SettingCard id="sync" title="同步" description="云端同步" register={reg}>
        <div>{"inner"}</div>
      </SettingCard>
    );
    expect(screen.getByText("同步")).toBeInTheDocument();
    expect(screen.getByText("云端同步")).toBeInTheDocument();
    expect(screen.getByText("inner")).toBeInTheDocument();
    expect(screen.getByText("inner").closest('[data-slot="surface"]')).toBeInTheDocument();
    expect(reg).toHaveBeenCalledWith("sync");
  });
});
