import { createJSZip } from "@App/pkg/utils/jszip-x";
import BackupExport from "./export";
import { parseBackupZipFile } from "./utils";
import type { BackupData } from "./struct";
import { describe, expect, it } from "vitest";
import ZipFileSystem from "@Packages/filesystem/zip/zip";

const ts0 = Date.now() - 5000;
describe.concurrent("backup", () => {
  it.concurrent("empty", async () => {
    const zipFile = createJSZip();
    const fs = new ZipFileSystem(zipFile);
    await new BackupExport(fs).export({
      script: [],
      subscribe: [],
    });
    const resp = await parseBackupZipFile(zipFile);
    expect(resp).toEqual({
      script: [],
      subscribe: [],
    });
  });

  it.concurrent("export and import script - basic", async () => {
    const zipFile = createJSZip();
    const fs = new ZipFileSystem(zipFile);
    const data: BackupData = {
      script: [
        {
          code: `// ==UserScript==
          // @name         New Userscript
          // @namespace    https://bbs.tampermonkey.net.cn/
          // @version      0.1.0
          // @description  try to take over the world!
          // @author       You
          // @match        {{match}}
          // ==/UserScript==
          
          console.log('hello world')`,
          options: {
            options: {},
            meta: {
              name: "test",
              modified: 1,
              file_url: "",
            },
            settings: {
              enabled: true,
              position: 1,
            },
          },
          resources: [
            {
              meta: { name: "test1", mimetype: "text/plain" },
              base64: "data:text/plain;base64,aGVsbG8gd29ybGQ=",
              source: "hello world",
            },
          ],
          requires: [
            {
              meta: { name: "test2", mimetype: "text/plain" },
              base64: "data:text/plain;base64,aGVsbG8gd29ybGQ=",
              source: "hello world",
            },
          ],
          requiresCss: [
            {
              meta: { name: "test3", mimetype: "application/javascript" },
              base64: "data:application/javascript;base64,aGVsbG8gd29ybGQ=",
              source: "hello world",
            },
          ],
          storage: {
            ts: ts0 + 1,
            data: {
              num: 1,
              str: "data",
              bool: false,
            },
          },
          lastModificationDate: expect.any(Number),
        },
      ],
      subscribe: [
        {
          source: `// ==UserSubscribe==
          // @name         New Usersubscribe
          // @namespace    https://bbs.tampermonkey.net.cn/
          // @version      0.1.0
          // @description  try to take over the world!
          // @author       You
          // ==/UserSubscribe==
          
          console.log('hello world')`,
          options: {
            meta: {
              name: "test",
              modified: 1,
              url: "",
            },
          },
          lastModificationDate: expect.any(Number),
        },
      ],
    } as unknown as BackupData;
    await new BackupExport(fs).export(data);
    expect(data.script[0].storage.data.num).toEqual("n1");
    expect(data.script[0].storage.data.str).toEqual("sdata");
    expect(data.script[0].storage.data.bool).toEqual("bfalse");
    const resp = await parseBackupZipFile(zipFile);
    data.script[0].storage.data.num = 1;
    data.script[0].storage.data.str = "data";
    data.script[0].storage.data.bool = false;
    expect(resp).toEqual(data);
  });

  it.concurrent("export and import script - 2 scripts", async () => {
    const zipFile = createJSZip();
    const fs = new ZipFileSystem(zipFile);
    const data: BackupData = {
      script: [
        {
          code: `// ==UserScript==
          // @name         New Userscript 1
          // @version      1
          // ==/UserScript==
          
          console.log('hello world')`,
          options: {
            options: {},
            meta: {
              name: "test01", // 不能重复
              modified: 1,
              file_url: "",
            },
            settings: {
              enabled: true,
              position: 1,
            },
          },
          resources: [
            {
              meta: { name: "test1", mimetype: "text/plain" },
              base64: "data:text/plain;base64,aGVsbG8gd29ybGQ=",
              source: "hello world",
            },
          ],
          requires: [
            {
              meta: { name: "test2", mimetype: "text/plain" },
              base64: "data:text/plain;base64,aGVsbG8gd29ybGQ=",
              source: "hello world",
            },
          ],
          requiresCss: [
            {
              meta: { name: "test3", mimetype: "application/javascript" },
              base64: "data:application/javascript;base64,aGVsbG8gd29ybGQ=",
              source: "hello world",
            },
          ],
          storage: {
            ts: ts0 + 3,
            data: {
              num: 1,
              str: "data",
              bool: false,
            },
          },
          lastModificationDate: expect.any(Number),
        },
        {
          code: `// ==UserScript==
          // @name         New Userscript 2
          // @version      1
          // ==/UserScript==
          
          console.log('hello world')`,
          options: {
            options: {},
            meta: {
              name: "test02", // 不能重复
              modified: 1,
              file_url: "",
            },
            settings: {
              enabled: true,
              position: 1,
            },
          },
          resources: [
            {
              meta: { name: "test1", mimetype: "text/plain" },
              base64: "data:text/plain;base64,aGVsbG8gd29ybGQ=",
              source: "hello world",
            },
          ],
          requires: [
            {
              meta: { name: "test2", mimetype: "text/plain" },
              base64: "data:text/plain;base64,aGVsbG8gd29ybGQ=",
              source: "hello world",
            },
          ],
          requiresCss: [
            {
              meta: { name: "test3", mimetype: "application/javascript" },
              base64: "data:application/javascript;base64,aGVsbG8gd29ybGQ=",
              source: "hello world",
            },
          ],
          storage: {
            ts: ts0 + 4,
            data: {},
          },
          lastModificationDate: expect.any(Number),
        },
      ],
      subscribe: [],
    } as unknown as BackupData;
    await new BackupExport(fs).export(data);
    expect(data.script[0].storage.data.num).toEqual("n1");
    expect(data.script[0].storage.data.str).toEqual("sdata");
    expect(data.script[0].storage.data.bool).toEqual("bfalse");
    const resp = await parseBackupZipFile(zipFile);
    data.script[0].storage.data.num = 1;
    data.script[0].storage.data.str = "data";
    data.script[0].storage.data.bool = false;
    expect(resp).toEqual(data);
  });

  // 50 项批量压缩为同步 CPU 工作，与其他用例并发会在同一 worker 内排队放大耗时，故顺序执行。
  it.sequential("export and import script - 30 scripts + 20 subscribes", async () => {
    const zipFile = createJSZip();
    const fs = new ZipFileSystem(zipFile);
    const data: BackupData = {
      script: Array.from({ length: 30 }, (v, i) => {
        return {
          code: `// ==UserScript==
          // @name         New Userscript ${i}
          // @version      1
          // ==/UserScript==
          
          console.log('hello world')`,
          options: {
            options: {},
            meta: {
              name: `test_${i}`, // 不能重复
              modified: 1,
              file_url: "",
            },
            settings: {
              enabled: true,
              position: 1,
            },
          },
          resources: [
            {
              meta: { name: "test1", mimetype: "text/plain" },
              base64: "data:text/plain;base64,aGVsbG8gd29ybGQ=",
              source: "hello world",
            },
          ],
          requires: [
            {
              meta: { name: "test2", mimetype: "text/plain" },
              base64: "data:text/plain;base64,aGVsbG8gd29ybGQ=",
              source: "hello world",
            },
          ],
          requiresCss: [
            {
              meta: { name: "test3", mimetype: "application/javascript" },
              base64: "data:application/javascript;base64,aGVsbG8gd29ybGQ=",
              source: "hello world",
            },
          ],
          storage: {
            ts: ts0 + 5,
            data: {},
          },
          lastModificationDate: expect.any(Number),
        };
      }),
      subscribe: Array.from({ length: 20 }, (v, i) => {
        return {
          source: `// ==UserSubscribe==
          // @name         New Usersubscribe
          // @namespace    https://bbs.tampermonkey.net.cn/
          // @version      0.1.0
          // @description  try to take over the world!
          // @author       You
          // ==/UserSubscribe==
          
          console.log('hello world')`,
          options: {
            meta: {
              name: `test_${i}`, // 不能重复
              modified: 1,
              url: "",
            },
          },
          lastModificationDate: expect.any(Number),
        };
      }),
    } as unknown as BackupData;
    await new BackupExport(fs).export(data);
    const resp = await parseBackupZipFile(zipFile);
    expect(resp).toEqual(data);
  });

  it.concurrent("导出的 options 携带 selfMeta 并可原样解析", async () => {
    const zipFile = createJSZip();
    const fs = new ZipFileSystem(zipFile);
    await new BackupExport(fs).export({
      script: [
        {
          code: "// ==UserScript==\n// @name t\n// @match https://a.com/*\n// ==/UserScript==\n",
          options: {
            options: {} as never,
            settings: { enabled: true, position: 1 },
            meta: { name: "t", uuid: "", sc_uuid: "", modified: 1, file_url: "" },
            selfMeta: { exclude: ["https://a.com/x"] },
          },
          storage: { data: {}, ts: 0 },
          requires: [],
          requiresCss: [],
          resources: [],
        },
      ],
      subscribe: [],
    });
    const resp = await parseBackupZipFile(zipFile);
    expect(resp.script[0].options?.selfMeta).toEqual({ exclude: ["https://a.com/x"] });
  });

  it.concurrent("导出携带 config bundle 并可原样解析回来", async () => {
    const zipFile = createJSZip();
    const fs = new ZipFileSystem(zipFile);
    const config = {
      version: 1,
      systemConfig: { language: "zh-CN" },
      agent: {
        models: [
          {
            id: "m1",
            name: "gpt",
            provider: "openai" as const,
            apiBaseUrl: "",
            apiKey: "",
            model: "gpt-4o",
          },
        ],
        mcp: [],
        tasks: [],
        defaultModelId: "m1",
        summaryModelId: "",
      },
    };
    await new BackupExport(fs).export({ script: [], subscribe: [], config });
    const resp = await parseBackupZipFile(zipFile);
    expect(resp.config).toEqual(config);
  });

  it.concurrent("导出时跳过既无 source 又无 base64 的空资源，同时保留有效与 0 字节资源 (#1902)", async () => {
    const zipFile = createJSZip();
    const fs = new ZipFileSystem(zipFile);
    await new BackupExport(fs).export({
      script: [
        {
          code: "// ==UserScript==\n// @name empty-res\n// @match https://a.com/*\n// ==/UserScript==\n",
          options: {
            options: {} as never,
            settings: { enabled: true, position: 1 },
            meta: { name: "empty-res", uuid: "u-empty", sc_uuid: "u-empty", modified: 1, file_url: "" },
          },
          storage: { data: {}, ts: 0 },
          requires: [
            {
              meta: { name: "m3u8_detector.user.js", url: "file:///D:/m3u8_detector.user.js", ts: 1, mimetype: "" },
              source: undefined,
              base64: "",
            },
            {
              meta: { name: "ok.js", url: "https://example.com/ok.js", ts: 1, mimetype: "application/javascript" },
              source: "console.log('ok')",
              base64: "data:application/javascript;base64,Y29uc29sZS5sb2coJ29rJyk=",
            },
          ],
          requiresCss: [],
          resources: [
            {
              meta: { name: "empty.txt", url: "https://example.com/empty.txt", ts: 1, mimetype: "text/plain" },
              source: undefined,
              base64: "data:text/plain;base64,",
            },
          ],
        },
      ],
      subscribe: [],
    });

    const resp = await parseBackupZipFile(zipFile);
    expect(resp.script[0].requires).toHaveLength(1);
    expect(resp.script[0].requires[0].meta.name).toBe("ok.js");
    expect(resp.script[0].requires[0].source).toBe("console.log('ok')");
    expect(resp.script[0].resources).toHaveLength(1);
    expect(resp.script[0].resources[0].meta.name).toBe("empty.txt");
    expect(resp.script[0].resources[0].base64).toBe("data:text/plain;base64,");
  });
});
