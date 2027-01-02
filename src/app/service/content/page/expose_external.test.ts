import { afterEach, describe, expect, it, vi } from "vitest";
import { RemotePeer } from "@Packages/message/remote_peer";
import { SyncChannel } from "@Packages/message/sync_channel";
import { hostValueConverter } from "../host_values";
import type { HostMethods, PageMethods } from "./page_contract";
import { pageValueConverter } from "./page_values";
import { exposeExternal } from "./expose_external";

const originalUrl = window.location.href;
const setPageUrl = (url: string) =>
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(url);

const pageExternal = () =>
  window.external as unknown as {
    Scriptcat?: App.ExternalScriptCat;
    Tampermonkey?: App.ExternalTampermonkey;
  };

const exposeThroughPageBridge = (scriptcat: App.ExternalScriptCat) => {
  const key = "external-exposure-test";
  const content = new RemotePeer<PageMethods>(new SyncChannel(key, "host"), {} as HostMethods, hostValueConverter);
  new RemotePeer<HostMethods>(new SyncChannel(key, "page"), { exposeExternal }, pageValueConverter);
  content.invoke("exposeExternal", [scriptcat]);
};

describe("页面端 window.external 暴露", () => {
  afterEach(() => {
    setPageUrl(originalUrl);
    Reflect.deleteProperty(window, "external");
  });

  it("远程 isInstalled 保留三参数回调契约并可往返调用", () => {
    setPageUrl("https://greasyfork.org/");
    Reflect.deleteProperty(window, "external");
    const response = { installed: true, version: "1.2.3" } as App.IsInstalledResponse;
    const isInstalled = vi.fn(
      (name: string, namespace: string, callback?: (result: App.IsInstalledResponse) => void) => {
        expect([name, namespace]).toEqual(["demo", "https://example.com/"]);
        callback?.(response);
      }
    );

    exposeThroughPageBridge({ isInstalled });

    const external = pageExternal();
    expect(external.Scriptcat?.isInstalled.length).toBe(3);
    expect(external.Tampermonkey?.isInstalled).toBe(external.Scriptcat?.isInstalled);
    const callback = vi.fn();
    Reflect.apply(external.Scriptcat!.isInstalled, external.Scriptcat, ["demo", "https://example.com/"]);
    Reflect.apply(external.Scriptcat!.isInstalled, external.Scriptcat, [
      "demo",
      "https://example.com/",
      callback,
      "extra",
    ]);

    expect(isInstalled).toHaveBeenCalledTimes(2);
    expect(isInstalled.mock.calls.map((args) => args.length)).toEqual([2, 4]);
    expect(callback).toHaveBeenCalledWith(response);
  });

  it("读取远程函数 length 失败时仍能暴露并调用回调", () => {
    setPageUrl("https://greasyfork.org/");
    Reflect.deleteProperty(window, "external");
    const callbackResult = { installed: true } as App.IsInstalledResponse;
    const target = (name: string, namespace: string, callback: (result: App.IsInstalledResponse) => void) => {
      expect([name, namespace]).toEqual(["demo", "ns"]);
      callback(callbackResult);
    };
    let lengthDescriptorRead = false;
    const isInstalled = new Proxy(target, {
      getOwnPropertyDescriptor(source, property) {
        if (property === "length") {
          lengthDescriptorRead = true;
          throw new Error("length descriptor is unavailable");
        }
        return Reflect.getOwnPropertyDescriptor(source, property);
      },
    });

    expect(() => exposeThroughPageBridge({ isInstalled })).not.toThrow();
    expect(lengthDescriptorRead).toBe(true);
    expect(pageExternal().Scriptcat!.isInstalled.length).toBe(0);
    const callback = vi.fn();
    pageExternal().Scriptcat!.isInstalled("demo", "ns", callback);

    expect(callback).toHaveBeenCalledWith(callbackResult);
  });

  it("与完整 Tampermonkey 共存时保留三参数回退回调", () => {
    setPageUrl("https://greasyfork.org/");
    const tmCallback = vi.fn();
    const tmIsInstalled = vi.fn((_name: string, _namespace: string, callback: (result: undefined) => void) => {
      callback(undefined);
    });
    window.external = {
      Tampermonkey: {
        isInstalled: tmIsInstalled,
        getVersion: tmCallback,
        openOptions() {},
      },
    } as unknown as External;
    const isInstalled = vi.fn(
      (_name: string, _namespace: string, callback: (result: App.IsInstalledResponse) => void) => {
        callback({ installed: true } as App.IsInstalledResponse);
      }
    );

    exposeExternal({ isInstalled });

    const installed = pageExternal().Tampermonkey?.isInstalled;
    expect(installed?.length).toBe(3);
    const callback = vi.fn();
    installed!("demo", "ns", callback);

    expect(tmIsInstalled).toHaveBeenCalledOnce();
    expect(isInstalled).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledWith({ installed: true });
  });
});
