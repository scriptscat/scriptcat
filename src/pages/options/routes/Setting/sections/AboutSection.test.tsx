import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { ExtVersion } from "@App/app/const";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@App/pages/store/global", async () => {
  const { createGlobalStoreMock } = await import("@Tests/mocks/pageStores.ts");
  return createGlobalStoreMock({ systemConfig: { get } });
});

import { initTestLanguage } from "@Tests/initTestLanguage";
import { makeSponsor, makeSponsorData } from "@Tests/mocks/sponsors";
import { AboutSection } from "./AboutSection";

beforeAll(() => initTestLanguage("zh-CN"));

afterEach(() => {
  cleanup();
  get.mockReset();
});

const renderAbout = (values: Record<string, unknown>) => {
  get.mockImplementation((key: string) => values[key]);
  return render(<AboutSection register={() => () => {}} />);
};

describe("设置 › 关于", () => {
  it("没有赞助数据时不出现赞助商小节，仍保留「成为赞助商」入口", async () => {
    renderAbout({ check_update: { version: ExtVersion } });
    expect(await screen.findByText("已是最新版本")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /赞助商/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "成为赞助商" })).toBeInTheDocument();
  });

  it("有新版本时链接到该版本的发布页", async () => {
    renderAbout({ check_update: { version: "999.0.0" } });
    expect(await screen.findByRole("link", { name: /v999\.0\.0/ })).toHaveAttribute(
      "href",
      "https://github.com/scriptscat/scriptcat/releases/tag/v999.0.0"
    );
  });

  it("按级别展示；铜牌只显示名称，不显示介绍", async () => {
    renderAbout({
      sponsors: makeSponsorData({
        large: [makeSponsor("Alpha")],
        medium: [makeSponsor("Beta")],
        small: [makeSponsor("Gamma")],
      }),
    });
    const tier = async (name: string) =>
      within((await screen.findByRole("heading", { name })).closest<HTMLElement>("section")!);
    expect((await tier("large tier")).getByText("Alpha tagline")).toBeInTheDocument();
    expect((await tier("medium tier")).getByText("Beta tagline")).toBeInTheDocument();
    expect((await tier("small tier")).getByText("Gamma")).toBeInTheDocument();
    expect(screen.queryByText("Gamma tagline")).not.toBeInTheDocument();
  });
});
