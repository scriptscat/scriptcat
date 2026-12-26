const PENDING_UPDATE_DIR = "update/codes";
const FILE_SUFFIX = ".json";

/** 检查更新时已下载、但用户尚未安装的新版代码 */
export interface PendingUpdateCode {
  uuid: string;
  /** 代码的下载地址 */
  url: string;
  /** 下载时检查地址返回的元数据（JSON 文本），含版本号；与下载地址一起判断这份代码是否仍对应当前的更新 */
  metadata: string;
  code: string;
}

interface IterableDirectoryHandle {
  entries(): AsyncIterableIterator<[string, FileSystemDirectoryHandle | FileSystemFileHandle]>;
}

async function getPendingUpdateDir(): Promise<FileSystemDirectoryHandle> {
  let dir = await navigator.storage.getDirectory();
  for (const part of PENDING_UPDATE_DIR.split("/")) {
    dir = await dir.getDirectoryHandle(part, { create: true });
  }
  return dir;
}

function filename(uuid: string): string {
  return `${encodeURIComponent(uuid)}${FILE_SUFFIX}`;
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError";
}

/**
 * 待更新代码专用 OPFS DAO：每个脚本只保留最近一份。
 * 不做内存缓存——代码可能有数 MB，且当轮检查结果已由 ScriptUpdateCheck.cacheFull 持有。
 */
export class PendingUpdateCodeDAO {
  public async get(uuid: string): Promise<PendingUpdateCode | undefined> {
    try {
      const dir = await getPendingUpdateDir();
      const handle = await dir.getFileHandle(filename(uuid));
      return JSON.parse(await (await handle.getFile()).text()) as PendingUpdateCode;
    } catch (error) {
      if (isNotFoundError(error)) return undefined;
      throw error;
    }
  }

  public async save(val: PendingUpdateCode): Promise<void> {
    const dir = await getPendingUpdateDir();
    const handle = await dir.getFileHandle(filename(val.uuid), { create: true });
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify(val));
    await writable.close();
  }

  public async uuids(): Promise<string[]> {
    const result: string[] = [];
    const dir = await getPendingUpdateDir();
    for await (const [name, handle] of (dir as unknown as IterableDirectoryHandle).entries()) {
      if (handle.kind !== "file" || !name.endsWith(FILE_SUFFIX)) continue;
      result.push(decodeURIComponent(name.slice(0, -FILE_SUFFIX.length)));
    }
    return result;
  }

  public async delete(uuid: string): Promise<void> {
    const dir = await getPendingUpdateDir();
    try {
      await dir.removeEntry(filename(uuid));
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }
  }
}
