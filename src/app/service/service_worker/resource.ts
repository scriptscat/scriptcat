import LoggerCore from "@App/app/logger/core";
import Logger from "@App/app/logger/logger";
import {
  getResourceByteSize,
  RESOURCE_CHUNK_BYTES,
  RESOURCE_LIST_PAGE_SIZE,
  type Resource,
  type ResourceChunk,
  type ResourceChunkRequest,
  type ResourceHash,
  type ResourceListItem,
  type ResourceListPage,
  type ResourceType,
} from "@App/app/repo/resource";
import { ResourceDAO } from "@App/app/repo/resource";
import type { Script, ScriptResourceByType } from "@App/app/repo/scripts";
import { type IMessageQueue } from "@Packages/message/message_queue";
import { type Group } from "@Packages/message/server";
import type { ResourceBackup } from "@App/pkg/backup/struct";
import { isText } from "@App/pkg/utils/istextorbinary";
import { base64ToBlob, blobToBase64, randNum, sleep } from "@App/pkg/utils/utils";
import { type TDeleteScript } from "../queue";
import { calculateHashFromArrayBuffer } from "@App/pkg/utils/crypto";
import { isBase64, parseUrlSRI, type TUrlSRIInfo } from "./utils";
import { stackAsyncTask } from "@App/pkg/utils/async_queue";
import { blobToUint8Array } from "@App/pkg/utils/datatype";
import { readRawContent } from "@App/pkg/utils/encoding";
import { Semaphore, withTimeoutNotify } from "@App/pkg/utils/concurrency-control";
import { parseResourceDeclaration } from "@App/pkg/utils/resource";

/**
 * 滑动窗口并发上限：同时"已启动、尚未归还槽位"的 fetch 数量。
 * 超过此数量的请求会排队等待槽位释放后再启动，
 * 避免瞬间大量请求冲击同一 server（被误判为 DDoS）。
 */
const MAX_ACTIVE_FETCHES = 5;

/** fetch 启动前的随机抖动范围(ms)，分散对同一 server 的请求时间 */
const FETCH_JITTER_MIN_MS = 100;
const FETCH_JITTER_MAX_MS = 150;

/**
 * 滑动窗口超时(ms)：
 * fetch 启动后若超过此时间仍无响应，提前归还并发槽位，
 * 允许队列中的下一个请求启动——但原 fetch 继续运行，
 * 响应回来后仍会被正常处理。
 *
 * 这是"槽位滑动"而非"取消请求"：
 *   - 慢响应不会阻塞后续请求的启动（需求 3）
 *   - 慢响应最终到达时仍会被处理（需求 4）
 *   - 同时活跃的 fetch 数受 MAX_ACTIVE_FETCHES 控制（需求 1 & 2）
 */
const FETCH_SLOT_SLIDE_TIMEOUT_MS = 800;

/** 资源缓存过期时间(ms)，24小时 */
const RESOURCE_CACHE_TTL_MS = 86_400_000;

const HASH_ALGORITHMS = ["md5", "sha1", "sha256", "sha384", "sha512"] as const;

/**
 * 滑动窗口并发控制器（Sliding Window Semaphore）。
 * 持有槽位 = "已启动 fetch 且尚未超时或完成"。
 * 超时后槽位提前归还，让下一个 fetch 可以启动，
 * 而超时的 fetch 本身继续跑直到响应或网络错误。
 */
const concurrentFetchSlots = new Semaphore(MAX_ACTIVE_FETCHES);

type DeclaredResource = { key: string; url: string; type: ResourceType };

export class ResourceService {
  logger: Logger;
  resourceDAO: ResourceDAO = new ResourceDAO();

  constructor(
    private group: Group,
    private mq: IMessageQueue
  ) {
    this.logger = LoggerCore.logger().with({ service: "resource" });
  }

  public async getResource(
    uuid: string,
    url: string,
    type: ResourceType,
    forceUpdate = false
  ): Promise<Resource | undefined> {
    const u = parseUrlSRI(url);
    const oldResource = await this.getResourceModel(u);

    if (forceUpdate) {
      const updated = await this.updateResource(uuid, u, type, oldResource);
      return updated?.contentType ? updated : undefined;
    }

    if (!oldResource) {
      return undefined;
    }

    // 读取过但失败的资源加载也会被放在缓存，避免执行期重复加载资源。
    if (!oldResource.contentType) {
      return undefined;
    }

    const shouldUpdate =
      u.url.startsWith("file:///") ||
      !oldResource.updatetime ||
      oldResource.updatetime <= Date.now() - RESOURCE_CACHE_TTL_MS;

    if (shouldUpdate) {
      const updated = await this.updateResource(uuid, u, type, oldResource);
      return updated?.contentType ? updated : undefined;
    }

    // TTL 命中：内容无需重新下载，但仍要登记当前脚本对该资源的引用。
    if (!oldResource.link[uuid]) {
      const updated = await this.linkScript(u.url, uuid);
      if (updated) {
        return updated;
      }
    }

    return oldResource;
  }

  public async getScriptResourceValueByType(script: Script): Promise<ScriptResourceByType> {
    const [require, require_css, resource] = await this.getResourceByTypes(script, [
      "require",
      "require-css",
      "resource",
    ]);
    return {
      require,
      "require-css": require_css,
      resource,
    } as ScriptResourceByType;
  }

  /** 按 metadata 的书写顺序列出脚本声明的资源 */
  private getDeclaredResources({ metadata }: Script, type: ResourceType): DeclaredResource[] {
    const declared: DeclaredResource[] = [];
    for (const value of metadata[type] ?? []) {
      // require / require-css 使用 url 作为 key；@resource xxx https://... 使用声明的名称
      const { name, url } = type === "resource" ? (parseResourceDeclaration(value) ?? {}) : { name: value, url: value };
      if (name && url) declared.push({ key: name, url, type });
    }
    return declared;
  }

  /**
   * 取得声明的资源，没有记录时下载。read 决定已有记录的读取方式。
   * 下载失败写入的空占位记录(contentType === "")仅用于避免重复下载，不作为有效资源返回(#1902)。
   */
  private async loadDeclaredResource(
    uuid: string,
    { url, type }: DeclaredResource,
    read: (u: TUrlSRIInfo) => Promise<Resource | undefined>
  ): Promise<Resource | undefined> {
    const u = parseUrlSRI(url);
    let resource = await read(u);
    // file:// 每次都重新读取，以反映本地文件的修改
    if (!resource || url.startsWith("file:///")) {
      resource = await this.updateResource(uuid, u, type, resource);
    }
    return resource?.contentType ? resource : undefined;
  }

  public getResourceByTypes(script: Script, types: ResourceType[]): Promise<Record<string, Resource>[]> {
    const promises = types.map(async (type) => {
      const declared = this.getDeclaredResources(script, type);
      const settled = await Promise.allSettled(
        declared.map((item) => this.loadDeclaredResource(script.uuid, item, (u) => this.getResourceModel(u)))
      );
      // 全部完成后再按声明顺序写入，结果不受各资源完成先后的影响
      const ret: Record<string, Resource> = {};
      settled.forEach((result, i) => {
        if (result.status === "fulfilled" && result.value) ret[declared[i].key] = result.value;
      });
      return ret;
    });
    return Promise.all(promises);
  }

  // 只需要等待Promise返回，不理会返回值（失败也可以）
  updateResourceByTypes(script: Script, types: ResourceType[]): Promise<any> {
    const uuid = script.uuid;
    const metadata = script.metadata;
    const promises = types.map((type) => {
      const promises = metadata[type]?.map(async (value) => {
        let url = "";
        if (type === "resource") {
          url = parseResourceDeclaration(value)?.url || "";
        } else {
          url = value;
        }
        if (url) {
          // 检查资源是否存在,如果不存在则重新加载
          // 如果有旧资源，而没有新资讯，则继续使用旧资源
          // 只需要等待Promise返回，不理会返回值（失败也可以）
          const u = parseUrlSRI(url);
          const oldResources = await this.getResourceModel(u);
          // 非空值 url 且 url 不是本地档案 -> 检查最后更新时间 (空资源除外)
          if (u.url && !u.url.startsWith("file:///") && oldResources?.contentType) {
            const updateTime = oldResources.updatetime;
            // 资源最后更新是24小时内则不更新
            // 这里是假设 resources 都是 static. 使用者应该加 ?d=xxxx 之类的方式提示SC要更新资源
            if (updateTime && updateTime > Date.now() - RESOURCE_CACHE_TTL_MS) {
              // TTL 命中：内容无需重新下载，但仍要登记当前脚本对该资源的引用，
              // 否则多个脚本复用同一 URL 时，删除其中一个脚本会把仍被其它脚本使用的资源一并删除。
              // 只更新 link 字段：oldResources 可能因 SRI 校验失败被改写过 content，不能整份写回。
              if (!oldResources.link[uuid]) {
                await this.linkScript(u.url, uuid);
              }
              return;
            }
          }
          // 旧资源或没有资源记录或本地档案，尝试更新
          await this.updateResource(uuid, u, type, oldResources);
        }
      });
      if (promises?.length) return Promise.allSettled(promises);
    });
    return Promise.all(promises);
  }

  // link 是多个脚本共用的读-改-写字段，资源又不缓存、每次读写都是异步的，
  // 所有修改都要在同一把锁里基于存储中的最新值进行，否则会互相覆盖
  private withResourceLock<T>(task: () => Promise<T>): Promise<T> {
    return stackAsyncTask("resource_lock", task);
  }

  private linkScript(url: string, uuid: string) {
    return this.withResourceLock(async () => {
      const current = await this.resourceDAO.get(url);
      return current ? this.resourceDAO.update(url, { link: { ...current.link, [uuid]: true } }) : false;
    });
  }

  // 文本资源的 base64 是 content 的副本，保存它会让存储和内存占用翻倍以上，读取方都能改用 content。
  // 只在 content 能逐字节还原原文件时去掉：二进制文件（content 为空）和非 UTF-8 文本仍保留 base64。
  // 资源按 URL 共用，不能依据 @require / @resource 决定，否则结果取决于哪个脚本先下载
  private async dropRedundantBase64(resource: Resource) {
    if (!resource.content || !resource.base64) return;
    const encoded = await blobToBase64(new Blob([resource.content]));
    const payload = (dataUri: string) => dataUri.slice(dataUri.indexOf(",") + 1);
    if (payload(encoded) === payload(resource.base64)) {
      resource.base64 = "";
    }
  }

  /** 返回存储中的记录：没有写回时是原有的那份，updatetime 等与之后读到的一致 */
  private async saveAndLink(resource: Resource, uuid: string) {
    await this.dropRedundantBase64(resource);
    return this.withResourceLock(async () => {
      const current = await this.resourceDAO.get(resource.url);
      resource.link = { ...current?.link, [uuid]: true };
      if (current && this.isLocalFileUnchanged(uuid, current, resource)) return current;
      return this.resourceDAO.save(resource);
    });
  }

  // file:// 每次载入页面都会重新读取，存储中已是同样内容时不必写回整份资源。
  // 只能与锁内读到的最新记录比较：读取文件期间记录可能已被改写或删除。
  // 远程资源仍要写入：updatetime 决定何时再次下载
  private isLocalFileUnchanged(uuid: string, stored: Resource, fetched: Resource) {
    return (
      fetched.url.startsWith("file:///") &&
      !!fetched.hash.sha512 &&
      // sha512 相同只说明内容相同；旧记录可能缺少其它算法的校验值，SRI 会用到
      HASH_ALGORITHMS.every(
        (name) =>
          stored.hash[name] === fetched.hash[name] && stored.hash.integrity?.[name] === fetched.hash.integrity?.[name]
      ) &&
      stored.type === fetched.type &&
      stored.contentType === fetched.contentType &&
      stored.content === fetched.content &&
      stored.base64 === fetched.base64 &&
      !!stored.link[uuid]
    );
  }

  async updateResource(uuid: string, u: TUrlSRIInfo, type: ResourceType, oldResources: Resource | undefined) {
    let result: Resource;
    let resource: Resource | undefined;
    try {
      resource = await this.createResourceByUrlFetch(u, type);
    } catch (e) {
      this.logger.error("fetch resource error", { url: u.url }, Logger.E(e));
    }
    try {
      if (resource) {
        if (!oldResources || !oldResources.contentType) {
          // 资源不存在,保存
          result = resource;
          const saved = await this.saveAndLink(result, uuid).catch(console.warn);
          if (saved) result = saved;
          this.logger.info("reload new resource success", { url: u.url });
        } else {
          result = {
            ...oldResources,
            base64: resource.base64,
            content: resource.content,
            contentType: resource.contentType,
            hash: resource.hash,
            updatetime: resource.updatetime,
          };
          const saved = await this.saveAndLink(result, uuid).catch(console.warn);
          if (saved) result = saved;
          this.logger.info("reload resource success", { url: u.url });
        }
        return result;
      } else {
        // 如果有旧资源，则使用旧资源
        if (oldResources) return oldResources;
        // 资源错误时（且没有旧资源）保存一个空纪录以防止再度尝试加载
        // 保存自身出错的话忽略
        const now = Date.now();
        result = {
          url: u.url,
          content: "",
          contentType: "",
          hash: {
            md5: "",
            sha1: "",
            sha256: "",
            sha384: "",
            sha512: "",
          },
          base64: "",
          link: { [uuid]: true },
          type,
          createtime: now,
          updatetime: now,
        };
        await this.saveAndLink(result, uuid).catch(console.warn);
        return result; // 下载失败还是回传一下 result
      }
    } catch (e) {
      this.logger.error("Unexpected error in updateResource", { url: u.url }, Logger.E(e));
    }
  }

  async getResourceModel(u: TUrlSRIInfo) {
    const resource = await this.resourceDAO.get(u.url);
    if (resource) {
      // 校验hash
      const hash = u.hash;
      if (hash) {
        let flag = true;
        for (const key of Object.keys(hash)) {
          if (isBase64(hash[key])) {
            // 对比base64编码的hash
            const integrity = resource.hash.integrity as Partial<Record<string, string>>;
            if (integrity && integrity[key] !== hash[key]) {
              flag = false;
              break;
            }
          } else {
            // 对比普通的hash
            if (key in resource.hash) {
              if (resource.hash[key as keyof ResourceHash] !== hash[key].toLowerCase()) {
                flag = false;
                break;
              }
            }
          }
        }
        if (!flag) {
          resource.content = `console.warn("ScriptCat: couldn't load resource from URL ${u.originalUrl} due to a SRI error ");`;
        }
      }
      return resource;
    }
    return undefined;
  }

  calculateHash(blob: Blob): Promise<ResourceHash> {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.readAsArrayBuffer(blob);
      reader.onloadend = function () {
        if (!reader.result) {
          resolve({
            md5: "",
            sha1: "",
            sha256: "",
            sha384: "",
            sha512: "",
          });
        } else {
          resolve(calculateHashFromArrayBuffer(<ArrayBuffer>reader.result));
        }
      };
    });
  }

  async createResourceByUrlFetch(u: TUrlSRIInfo, type: ResourceType): Promise<Resource> {
    const url = u.url; // 无 URI Integrity Hash

    // 随机抖动：分散对同一 server 的请求启动时间，降低被限速的概率
    await sleep(randNum(FETCH_JITTER_MIN_MS, FETCH_JITTER_MAX_MS));

    // 等待并发槽位（滑动窗口入口）
    await concurrentFetchSlots.acquire();

    // releaseSlotOnce 保证槽位只归还一次，无论经由 timeout 路径还是正常完成路径
    let slotReleased = false;
    const releaseSlotOnce = () => {
      if (!slotReleased) {
        slotReleased = true;
        concurrentFetchSlots.release();
      }
    };

    // 滑动窗口语义：
    //   - fetch 超时 (timeouted=true)  → 提前归还槽位，下一个请求可以启动
    //   - fetch 完成/失败 (settled=true)  → 归还槽位（若 timeout 已归还则为 no-op）
    // 原 fetch 在超时后仍继续运行，响应到达时照常处理（不会被取消）
    const { result, err } = await withTimeoutNotify(
      fetch(url),
      FETCH_SLOT_SLIDE_TIMEOUT_MS,
      ({ settled, timeouted }) => {
        if (timeouted || settled) {
          releaseSlotOnce();
        }
      }
    );

    if (err) {
      throw new Error(`resource fetch failed: ${err.message || err}`);
    }

    const resp = result! as Response;

    if (resp.status !== 200) {
      throw new Error(`resource response status not 200: ${resp.status}`);
    }
    const data = await resp.blob();
    const now = Date.now();
    const [hash, uint8Array, base64] = await Promise.all([
      this.calculateHash(data),
      blobToUint8Array(data),
      blobToBase64(data),
    ]);
    const contentType = resp.headers.get("content-type");
    const resource: Resource = {
      url: u.url,
      content: "",
      contentType: (contentType || "application/octet-stream").split(";")[0], // 保证下载成功时必定有 contentType
      hash: hash,
      base64: "",
      link: {},
      type,
      createtime: now,
      updatetime: now,
    };
    if (isText(uint8Array)) {
      if (type === "require" || type === "require-css") {
        resource.content = await readRawContent(data, contentType); // @require和@require-css 是会转换成代码运行的，可以进行解码
      } else {
        resource.content = await data.text(); // @resource 应该要保留原汁原味
      }
    }
    resource.base64 = base64 || "";
    return resource;
  }

  async deleteResource(url: string) {
    return this.withResourceLock(async () => {
      const res = await this.resourceDAO.get(url);
      if (!res) {
        throw new Error("resource not found");
      }
      return this.resourceDAO.delete(url);
    });
  }

  async importResource(uuid: string, data: ResourceBackup, type: ResourceType) {
    // 导入资源：文本资源用 source，二进制资源(如图片/字体)只有 base64(dataURI)
    if (!data.source && !data.base64) {
      return undefined;
    }
    const { url } = data.meta;
    // 下载失败时会存一条 contentType 为空的占位记录(见 updateResource)，它不是有效资源，必须用备份内容替换(#1150)
    const existing = await this.resourceDAO.get(url);
    let backup = existing?.contentType ? undefined : await this.createResourceByBackup(data, type);
    return this.withResourceLock(async () => {
      // 等待期间其它脚本可能已更新或删除同一 URL 的资源，以锁内读到的记录为准
      const current = await this.resourceDAO.get(url);
      const link = { ...current?.link, [uuid]: true };
      if (current?.contentType) {
        const updatetime = Math.max(current.updatetime ?? 0, Date.now());
        return this.resourceDAO.save({ ...current, link, updatetime });
      }
      backup ??= await this.createResourceByBackup(data, type);
      // 必须是无则创建的保存，而非 update(键不存在时返回 false 不落库)——否则备份中的新资源永不入库(#1150)
      return this.resourceDAO.save({ ...backup, link });
    });
  }

  private async createResourceByBackup(data: ResourceBackup, type: ResourceType): Promise<Resource> {
    const now = Date.now();
    const time = data.meta.ts ? Math.min(data.meta.ts, now) : now;
    const blob = data.source ? new Blob([data.source]) : base64ToBlob(data.base64);
    const [hash, base64] = await Promise.all([this.calculateHash(blob), blobToBase64(blob)]);
    const resource: Resource = {
      url: data.meta.url,
      content: data.source || "",
      contentType: data.meta.mimetype || "",
      hash,
      base64,
      link: {},
      type,
      createtime: time,
      updatetime: time,
    };
    await this.dropRedundantBase64(resource);
    return resource;
  }

  async getScriptResourcePage(script: Script, offset = 0, limit = RESOURCE_LIST_PAGE_SIZE): Promise<ResourceListPage> {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("resource list offset must be a non-negative integer");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > RESOURCE_LIST_PAGE_SIZE) {
      throw new Error(`resource list limit must be between 1 and ${RESOURCE_LIST_PAGE_SIZE}`);
    }

    // 按声明分页，只读取本页的资源。同名时与执行时的合并规则一致，以后面的声明为准
    const declared = new Map<string, DeclaredResource>();
    for (const type of ["require", "require-css", "resource"] as const) {
      for (const item of this.getDeclaredResources(script, type)) declared.set(item.key, item);
    }
    const page = [...declared.values()].slice(offset, offset + limit);
    const settled = await Promise.allSettled(
      page.map(async ({ key, url, type }): Promise<ResourceListItem | undefined> => {
        // 直接读存储里的记录：getResourceModel 在完整性校验失败时会把 content 换成警告代码，大小与分块下载的不一致
        const resource = await this.loadDeclaredResource(script.uuid, { key, url, type }, (u) =>
          this.resourceDAO.get(u.url)
        );
        if (!resource) return undefined;
        // 类型取自声明：记录由使用同一 URL 的脚本共用，其中的类型可能来自别的脚本
        return {
          key,
          url: resource.url,
          type,
          contentType: resource.contentType,
          byteSize: getResourceByteSize(resource),
        };
      })
    );
    const items = settled.flatMap((result) => (result.status === "fulfilled" && result.value ? [result.value] : []));
    const end = offset + page.length;
    return { items, offset, limit, total: declared.size, nextOffset: end < declared.size ? end : undefined };
  }

  async getResourceChunk(params: ResourceChunkRequest): Promise<ResourceChunk> {
    const { uuid, url, offset, length } = params;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("resource chunk offset must be a non-negative integer");
    }
    if (!Number.isSafeInteger(length) || length < 1 || length > RESOURCE_CHUNK_BYTES) {
      throw new Error(`resource chunk length must be between 1 and ${RESOURCE_CHUNK_BYTES}`);
    }

    const resource = await this.resourceDAO.get(url);
    if (!resource || !resource.link[uuid]) {
      throw new Error("resource not found");
    }

    if (resource.base64) {
      const total = getResourceByteSize(resource);
      const chunkLength = Math.min(length, Math.max(0, total - offset));
      if (chunkLength === 0) {
        return { url, offset, length: 0, total, base64: "" };
      }

      const comma = resource.base64.indexOf(",");
      const prefixLength = comma === -1 ? 0 : comma + 1;
      const alignedOffset = Math.floor(offset / 3) * 3;
      const encodedStart = prefixLength + (alignedOffset / 3) * 4;
      const encodedEnd = Math.min(prefixLength + Math.ceil((offset + chunkLength) / 3) * 4, resource.base64.length);
      const bytes = atob(resource.base64.slice(encodedStart, encodedEnd));
      return {
        url,
        offset,
        length: chunkLength,
        total,
        base64: btoa(bytes.slice(offset - alignedOffset, offset - alignedOffset + chunkLength)),
      };
    }

    const source = new Blob([resource.content], { type: resource.contentType });
    const total = source.size;
    const chunk = source.slice(offset, Math.min(offset + length, total), resource.contentType);
    const dataUri = await blobToBase64(chunk);
    const comma = dataUri.indexOf(",");
    return {
      url,
      offset,
      length: chunk.size,
      total,
      base64: comma === -1 ? dataUri : dataUri.slice(comma + 1),
    };
  }

  requestGetScriptResources(params: { script: Script; offset?: number; limit?: number }): Promise<ResourceListPage> {
    return this.getScriptResourcePage(params.script, params.offset, params.limit);
  }

  init() {
    this.group.on("getScriptResources", this.requestGetScriptResources.bind(this));
    this.group.on("getResourceChunk", this.getResourceChunk.bind(this));
    this.group.on("deleteResource", this.deleteResource.bind(this));

    // 删除相关资源
    this.mq.subscribe<TDeleteScript[]>("deleteScripts", (data) => {
      return this.withResourceLock(async () => {
        const uuids = data.map(({ uuid }) => uuid);
        // 资源不缓存，find 会读出全部资源，批量删除时只扫描一次
        const resources = await this.resourceDAO.find((_key, value) => uuids.some((uuid) => value.link[uuid]));
        await Promise.all(
          resources.map(({ url, link }) => {
            const rest = Object.fromEntries(Object.entries(link).filter(([uuid]) => !uuids.includes(uuid)));
            // 如果没有关联脚本了,删除资源
            return Object.keys(rest).length > 0
              ? this.resourceDAO.update(url, { link: rest })
              : this.resourceDAO.delete(url);
          })
        );
      });
    });
  }
}
