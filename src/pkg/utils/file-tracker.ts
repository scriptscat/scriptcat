export const startFileTrack = (
  handle: FileSystemFileHandle,
  onCode: (code: string) => void,
  onFileError: (error: unknown) => void
): (() => void) => {
  let active = true;
  let lastModified: number | undefined;
  const stop = () => {
    if (!active) return;
    active = false;
    observer.disconnect();
  };
  const fail = (error: unknown) => {
    if (!active) return;
    stop();
    onFileError(error);
  };

  const observer = new FileSystemObserver(async (records: FileSystemChangeRecord[]) => {
    try {
      for (const { type } of records) {
        if (!active) return;
        const file = await handle.getFile();
        if (!active) return;
        if (file.lastModified <= 0 || file.size === 0) continue;
        if (type === "errored") await observer.observe(handle);
        if (!active || lastModified === file.lastModified) continue;
        lastModified = file.lastModified;
        const code = await file.text();
        if (active && code) onCode(code);
      }
    } catch (error) {
      fail(error);
    }
  });
  void observer.observe(handle).catch(fail);
  return stop;
};
