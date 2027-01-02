const handleRecords = new Set<[FileSystemFileHandle, FTInfo, FileSystemObserverInstance]>();

export type FTInfo = {
  uuid: string;
  fileName: string;
  setCode(code: string, hideInfo?: boolean): void;
  lastModified?: number;
  onFileError(): void;
};

const getHandleRecord = async (root: FileSystemFileHandle, observer: FileSystemObserverInstance) => {
  for (const entry of handleRecords) {
    const [fileHandle, , fileObserver] = entry;
    if (fileObserver !== observer) continue;
    try {
      const isSame = await root.isSameEntry(fileHandle);
      if (isSame && handleRecords.has(entry)) {
        return entry;
      }
    } catch (e) {
      // 捕捉非预期错误
      console.warn(e);
    }
  }
  return null;
};

const callback = async (records: FileSystemChangeRecord[], observer: FileSystemObserverInstance) => {
  try {
    for (const record of records) {
      const { root, type } = record;
      if (!(root instanceof FileSystemFileHandle)) continue;
      // 只要 FileSystemObserver 侦测到档案改变，就试一下找记录和读档
      const entry = await getHandleRecord(root, observer);
      // 如没有记录则忽略
      if (!entry || !handleRecords.has(entry)) continue;
      const [, ftInfo] = entry;
      let file: File | null = null;
      try {
        const fRead = await root.getFile();
        if (fRead && fRead.lastModified > 0 && fRead.size > 0) {
          // 有档案内容读取权限，排除空档案
          file = fRead;
        }
      } catch (e) {
        // 档案改名或删掉时，或会被此捕捉（预期报错）
        console.warn(e);
        if (!handleRecords.has(entry)) continue;
        void unmountFileTrack(root, ftInfo);
        ftInfo.onFileError();
      }
      // 如读档失败则忽略
      if (!file || !handleRecords.has(entry)) continue;
      // 如成功读档但显示为失败，则重新 observe
      if (type === "errored") {
        observer.observe(root);
      }
      // 以 lastModified 判断避免重复更新
      if (ftInfo.lastModified === file.lastModified) continue;
      ftInfo.lastModified = file.lastModified;
      const code = await file.text();
      if (handleRecords.has(entry) && code && typeof code === "string") {
        ftInfo.setCode(code, false);
      }
    }
  } catch (e) {
    // 捕捉非预期错误
    console.warn(e);
  }
};

export const startFileTrack = (fileHandle: FileSystemFileHandle, ftInfo: FTInfo) => {
  const fileObserver = new FileSystemObserver(callback);
  handleRecords.add([fileHandle, ftInfo, fileObserver]);
  fileObserver.observe(fileHandle);
};

export const unmountFileTrack = async (fileHandle: FileSystemFileHandle, watch?: FTInfo) => {
  try {
    for (const entry of handleRecords) {
      const [fileHandleEntry, ftInfo, fileObserver] = entry;
      // 有会话记录时同步解除指定监听，避免旧回调在等待 isSameEntry 时继续执行。
      if ((watch ? ftInfo === watch : await fileHandle.isSameEntry(fileHandleEntry)) && handleRecords.has(entry)) {
        handleRecords.delete(entry);
        fileObserver.disconnect();
        return true;
      }
    }
  } catch (e) {
    // 捕捉非预期错误
    console.warn(e);
  }
  return false;
};
