import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const { get, set } = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock("@App/pages/store/global", async () => {
  const { createGlobalStoreMock } = await import("@Tests/mocks/pageStores.ts");
  return createGlobalStoreMock({ systemConfig: { get, set } });
});

import { initTestLanguage } from "@Tests/initTestLanguage";
import { makeSponsor, makeSponsorData } from "@Tests/mocks/sponsors";
import { SidebarSponsor } from "./SidebarSponsor";

beforeAll(() => initTestLanguage("zh-CN"));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  get.mockReset();
  set.mockReset();
});

const config = (values: Record<string, unknown>) => get.mockImplementation((key: string) => values[key]);
const threeSponsors = makeSponsorData({ large: [makeSponsor("Alpha"), makeSponsor("Beta"), makeSponsor("Gamma")] });

describe("侧栏赞助位", () => {
  it("随机取一家，带赞助标记，在新标签页打开原地址", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    config({ sponsors: threeSponsors, show_sponsor: true });
    render(<SidebarSponsor />);
    const link = await screen.findByRole("link", { name: /Beta/ });
    expect(link).toHaveAttribute("href", "https://beta.example/");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(link).toHaveTextContent("赞助");
    expect(screen.queryByText("Alpha")).not.toBeInTheDocument();
  });

  it("点隐藏后写入设置并立即消失", async () => {
    config({ sponsors: threeSponsors, show_sponsor: true });
    render(<SidebarSponsor />);
    fireEvent.click(await screen.findByRole("button", { name: "隐藏赞助商" }));
    expect(set).toHaveBeenCalledWith("show_sponsor", false);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it.each([
    ["没有赞助数据", { sponsors: undefined, show_sponsor: true }],
    ["用户已隐藏", { sponsors: threeSponsors, show_sponsor: false }],
    ["只有银牌", { sponsors: makeSponsorData({ medium: [makeSponsor("Alpha")] }), show_sponsor: true }],
  ])("%s 时不渲染任何内容", async (_, values) => {
    config(values);
    const { container } = render(<SidebarSponsor />);
    await Promise.resolve();
    expect(container).toBeEmptyDOMElement();
  });
});
