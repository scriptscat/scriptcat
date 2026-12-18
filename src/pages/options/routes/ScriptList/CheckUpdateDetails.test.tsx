import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { useLocation } from "react-router-dom";
import { t } from "@App/locales/locales";
import { initTestLanguage } from "@Tests/initTestLanguage";
import { renderWithCheckUpdate } from "@Tests/checkUpdateHarness";
import type { ScriptLoading } from "@App/pages/store/features/script";

const { requestCheckUpdate } = vi.hoisted(() => ({ requestCheckUpdate: vi.fn() }));
vi.mock("@App/pages/store/features/script", async () => {
  const { createScriptStoreMock } = await import("@Tests/mocks/pageStores.ts");
  return createScriptStoreMock({ scriptClient: { requestCheckUpdate } });
});

const { notify } = vi.hoisted(() => ({
  notify: { error: vi.fn(), success: vi.fn(), info: vi.fn(), loading: vi.fn() },
}));
vi.mock("@App/pages/components/ui/toast", () => ({ notify }));

import { useCheckUpdate } from "./checkUpdate";

beforeAll(() => initTestLanguage("zh-CN"));
beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

const makeScript = (uuid: string): ScriptLoading =>
  ({ uuid, name: `脚本${uuid}`, metadata: {}, checkUpdateUrl: `https://e.test/${uuid}.meta.js` }) as ScriptLoading;

const network = { status: "failed", reason: { kind: "network", message: "Failed to fetch" } };
const notFound = { status: "failed", reason: { kind: "http", status: 404, message: "fetch script info failed" } };
const html = { status: "failed", reason: { kind: "html", message: "url is html" } };
const unknown = { status: "failed", reason: { kind: "unknown", message: "boom" } };

// 详情框的数据来自本页的检查结果：先按给定结果把脚本检查一遍，再打开详情
function Driver({ uuids }: { uuids: string[] }) {
  const { store, openDetails } = useCheckUpdate();
  const location = useLocation();
  return (
    <>
      <button type="button" onClick={() => uuids.forEach((uuid) => void store.check(uuid))}>
        {"check"}
      </button>
      <button type="button" onClick={() => openDetails()}>
        {"open"}
      </button>
      <span data-testid="path">{location.pathname}</span>
    </>
  );
}

const setup = async (results: Record<string, unknown>) => {
  const uuids = Object.keys(results);
  requestCheckUpdate.mockImplementation((uuid: string) => Promise.resolve(results[uuid]));
  renderWithCheckUpdate(<Driver uuids={uuids} />, { scripts: uuids.map(makeScript) });
  await act(async () => fireEvent.click(screen.getByText("check")));
  fireEvent.click(screen.getByText("open"));
  return screen.findByRole("dialog");
};

const groupTitles = (dialog: HTMLElement) =>
  within(dialog)
    .getAllByRole("heading", { level: 3 })
    .map((el) => el.firstChild?.textContent);

describe("检查更新失败详情", () => {
  it("按原因分组：先网络、再 404、再网页，每组给出处理建议和数量", async () => {
    const dialog = await setup({ a: html, b: notFound, c: network, d: network });

    expect(groupTitles(dialog)).toEqual([
      t("script:update_check.reason.network.title"),
      t("script:update_check.reason.http_404.title"),
      t("script:update_check.reason.html.title"),
    ]);
    expect(dialog).toHaveTextContent(t("script:update_check.reason.html.hint"));
    expect(within(dialog).getByText("4")).toBeInTheDocument();
  });

  it("未分类的失败直接展示原始错误信息，其余展示检查地址", async () => {
    const dialog = await setup({ a: unknown, b: notFound });

    expect(dialog).toHaveTextContent("boom");
    expect(dialog).toHaveTextContent("https://e.test/b.meta.js");
    const rowB = dialog.querySelector('[data-uuid="b"]') as HTMLElement;
    expect(within(rowB).getByRole("link", { name: t("script:update_check.open_url") })).toHaveAttribute(
      "target",
      "_blank"
    );
  });

  it("一组恰好 5 个时全部展示，超过 5 个时只先展示 4 个并可展开收起", async () => {
    const five = await setup(Object.fromEntries(["a", "b", "c", "d", "e"].map((u) => [u, network])));
    expect(within(five).getAllByLabelText(t("script:update_check.retry"))).toHaveLength(5);
    expect(within(five).queryByText(t("script:update_check.expand", { count: 1 }))).toBeNull();
    cleanup();

    const six = await setup(Object.fromEntries(["a", "b", "c", "d", "e", "f"].map((u) => [u, network])));
    expect(within(six).getAllByLabelText(t("script:update_check.retry"))).toHaveLength(4);
    fireEvent.click(within(six).getByText(t("script:update_check.expand", { count: 2 })));
    expect(within(six).getAllByLabelText(t("script:update_check.retry"))).toHaveLength(6);
    fireEvent.click(within(six).getByText(t("script:update_check.collapse")));
    expect(within(six).getAllByLabelText(t("script:update_check.retry"))).toHaveLength(4);
  });

  it("可整组重试的原因提供「重试 N 个」，需要逐个处理的原因不提供", async () => {
    const dialog = await setup({ a: network, b: network, c: notFound, d: notFound });

    expect(within(dialog).getAllByText(t("script:update_check.retry_group", { count: 2 }))).toHaveLength(1);

    requestCheckUpdate.mockClear();
    requestCheckUpdate.mockReturnValue(new Promise(() => {}));
    fireEvent.click(within(dialog).getByText(t("script:update_check.retry_group", { count: 2 })));
    expect(requestCheckUpdate.mock.calls.map(([uuid]) => uuid)).toEqual(["a", "b"]);
    // 重试中的脚本仍留在原分组里，并标出「重试中」
    expect(within(dialog).getAllByText(t("script:update_check.retrying"))).toHaveLength(2);
  });

  it("重试成功的脚本从详情移除；最后一个也解决后自动关闭并提示", async () => {
    const dialog = await setup({ a: network, b: notFound });

    requestCheckUpdate.mockResolvedValue({ status: "latest" });
    const rowA = dialog.querySelector('[data-uuid="a"]') as HTMLElement;
    await act(async () => fireEvent.click(within(rowA).getByLabelText(t("script:update_check.retry"))));
    expect(dialog.querySelector('[data-uuid="a"]')).toBeNull();
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await act(async () => fireEvent.click(screen.getByText(t("script:update_check.retry_all"))));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(notify.success).toHaveBeenCalledWith(t("script:update_check.all_resolved"));
  });

  it("编辑脚本进入编辑器并关闭详情", async () => {
    const dialog = await setup({ a: notFound });

    fireEvent.click(within(dialog).getByLabelText(t("script:update_check.edit_script")));

    expect(screen.getByTestId("path")).toHaveTextContent("/script/editor/a");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
