import { AuthVerify } from "../auth";
import type FileSystem from "../filesystem";
import type { FileInfo, FileCreateOptions, FileReader, FileWriter } from "../filesystem";
import { joinPath } from "../utils";
import { createBaiduFileSystemError } from "./error";
import { BaiduFileReader, BaiduFileWriter } from "./rw";

export default class BaiduFileSystem implements FileSystem {
  accessToken?: string;

  path: string;

  constructor(path?: string, accessToken?: string) {
    this.path = path || "/apps";
    this.accessToken = accessToken;
  }

  async verify(): Promise<void> {
    const token = await AuthVerify("baidu");
    this.accessToken = token;
    return this.list().then();
  }

  async open(file: FileInfo): Promise<FileReader> {
    // 获取fsid
    return new BaiduFileReader(this, file);
  }

  async openDir(path: string): Promise<FileSystem> {
    return new BaiduFileSystem(joinPath(this.path, path), this.accessToken);
  }

  async create(path: string, _opts?: FileCreateOptions): Promise<FileWriter> {
    return new BaiduFileWriter(this, joinPath(this.path, path));
  }

  async createDir(dir: string, _opts?: FileCreateOptions): Promise<void> {
    dir = joinPath(this.path, dir);
    const urlencoded = new URLSearchParams();
    urlencoded.append("path", dir);
    urlencoded.append("size", "0");
    urlencoded.append("isdir", "1");
    urlencoded.append("rtype", "3");
    const myHeaders = new Headers();
    myHeaders.append("Content-Type", "application/x-www-form-urlencoded");
    const data = await this.request(
      `https://pan.baidu.com/rest/2.0/xpan/file?method=create&access_token=${this.accessToken}`,
      {
        method: "POST",
        headers: myHeaders,
        body: urlencoded,
        redirect: "follow",
      }
    );
    if (data.errno) {
      throw createBaiduFileSystemError(data);
    }
  }

  async createResponseError(response: Response) {
    // 失败响应可能没有 JSON body，容忍解析失败以保留 HTTP 状态分类
    const data = await response.json().catch(() => ({
      errmsg: response.statusText || `HTTP ${response.status}`,
    }));
    return createBaiduFileSystemError({ ...data, httpStatus: response.status });
  }

  async request(url: string, config?: RequestInit) {
    config = config || {};
    const headers = <Headers>config.headers || new Headers();
    config.headers = headers;
    // 对百度网盘请求显式禁用 cookie，避免依赖全局 DNR 规则造成并发竞态
    config.credentials = "omit";
    const parseResponse = async (response: Response) => {
      if (!response.ok) {
        throw await this.createResponseError(response);
      }
      // 2xx 非 JSON（如代理返回的 HTML 页）必须报错，否则 list 会被判空导致全量覆盖云端
      return response.json();
    };
    return fetch(url, config)
      .then(parseResponse)
      .then(async (data) => {
        if (data.errno === 111 || data.errno === -6) {
          const token = await AuthVerify("baidu", true);
          this.accessToken = token;
          url = url.replace(/access_token=[^&]+/, `access_token=${token}`);
          return fetch(url, config)
            .then(parseResponse)
            .then((data2) => {
              if (data2.errno === 111 || data2.errno === -6) {
                throw createBaiduFileSystemError(data2);
              }
              return data2;
            });
        }
        return data;
      });
  }

  delete(path: string): Promise<void> {
    const filelist = [joinPath(this.path, path)];
    const myHeaders = new Headers();
    myHeaders.append("Content-Type", "application/x-www-form-urlencoded");
    return this.request(
      `https://pan.baidu.com/rest/2.0/xpan/file?method=filemanager&access_token=${this.accessToken}&opera=delete`,
      {
        method: "POST",
        body: `async=0&filelist=${encodeURIComponent(JSON.stringify(filelist))}`,
        headers: myHeaders,
      }
    ).then((data) => {
      if (data.errno) {
        throw createBaiduFileSystemError(data);
      }
      return data;
    });
  }

  async list(): Promise<FileInfo[]> {
    const list: FileInfo[] = [];
    let start = 0;
    const limit = 200;
    // 防御性：限制最大分页轮询次数，避免在 API 异常返回时出现无限循环
    const MAX_ITERATIONS = 100;
    let iterations = 0;

    while (true) {
      if (iterations >= MAX_ITERATIONS) {
        throw new Error(
          "BaiduFileSystem.list: exceeded max pagination iterations, possible infinite loop from Baidu API response"
        );
      }
      iterations += 1;
      const data = await this.request(
        `https://pan.baidu.com/rest/2.0/xpan/file?method=list&dir=${encodeURIComponent(
          this.path
        )}&order=time&start=${start}&limit=${limit}&access_token=${this.accessToken}`
      );

      if (data.errno) {
        if (data.errno === -9) {
          break;
        }
        throw createBaiduFileSystemError(data);
      }

      if (!data.list || data.list.length === 0) {
        break;
      }

      data.list.forEach((val: any) => {
        list.push({
          fsid: val.fs_id,
          name: val.server_filename,
          path: this.path,
          size: val.size,
          digest: val.md5,
          createtime: val.server_ctime * 1000,
          updatetime: val.server_mtime * 1000,
        });
      });

      // 如果返回的数据少于limit，说明已经是最后一页
      if (data.list.length < limit) {
        break;
      }

      start += limit;
    }

    return list;
  }

  async getDirUrl(): Promise<string> {
    return `https://pan.baidu.com/disk/main#/index?category=all&path=${encodeURIComponent(this.path)}`;
  }
}
