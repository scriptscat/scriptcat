import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@Packages/message/types";
import { RemotePeer } from "@Packages/message/remote_peer";
import { SyncChannel } from "@Packages/message/sync_channel";
import type { TScriptInfo } from "@App/app/repo/scripts";
import { pageValueConverter } from "./page/page_values";
import type { HostMethods, PageMethods } from "./page/page_contract";
import { PageHost } from "./page_host";
import { PageLauncher } from "./page_launcher";
import { initEnvInfo } from "./script_executor";

let counter = 0;

/** 由用例扮演持有 MAIN 密钥的一方 */
const connect = (onReady: ConstructorParameters<typeof PageHost>[3]) => {
  const key = `page-host-test-${++counter}`;
  const host = new PageHost(key, {} as Message, { ...initEnvInfo, sandboxMode: "raw" }, onReady);
  const register = vi.spyOn(host.executor, "register").mockImplementation(() => {});
  const peer = new RemotePeer<HostMethods>(new SyncChannel(key, "page"), {} as PageMethods, pageValueConverter);
  return { register, peer };
};

describe("PageHost 只受理已可靠启动的页面运行时", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("启动时的环境不可信时，登记脚本与调用 GM 函数都被拒绝", () => {
    const { register, peer } = connect(() => false);

    expect(() => peer.invoke("ready", [])).toThrow("not started");
    expect(() => peer.invoke("register", ["flag", {} as TScriptInfo])).toThrow("not started");
    expect(() => peer.invoke("callApi", ["uuid", "GM_getValue", []])).toThrow("not started");
    expect(register).not.toHaveBeenCalled();
  });

  it("可靠启动后受理，此后重复的就绪请求不改变结果", () => {
    const onReady = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const { register, peer } = connect(onReady);

    peer.invoke("ready", []);
    peer.invoke("ready", []);
    peer.invoke("register", ["flag", undefined]);

    expect(register).toHaveBeenCalledOnce();
  });

  it("PageLauncher 未处于同步启动窗口时，拒绝就绪请求", () => {
    const launcher = new PageLauncher("", "");

    expect(launcher.confirmReady({ open() {}, close() {} })).toBe(false);
  });
});
