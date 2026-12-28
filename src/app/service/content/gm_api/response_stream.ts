/** responseType 为 stream 时交给脚本的流。脚本停止读取后，写入不再有作用，也不报错 */
export type ResponseStream = {
  stream: ReadableStream<Uint8Array<ArrayBufferLike>>;
  send(action: "enqueue" | "close" | "error", value?: unknown): void;
};

const createDirectStream = (): ResponseStream => {
  let controller: ReadableStreamDefaultController | undefined;
  const stream = new ReadableStream<Uint8Array<ArrayBufferLike>>({
    start(ctrl) {
      controller = ctrl;
    },
    cancel() {
      controller = undefined;
    },
  });
  return { stream, send: (action, value) => controller?.[action](value) };
};

/**
 * 用于 Firefox 的 content.js。那里的流属于 window 的环境，不接受本环境的选项对象；由本环境直接写入时，脚本等待中的
 * read() 会报权限错误。因此每块数据放进 Blob，由浏览器自己搬到流里
 */
const createPipedStream = (): ResponseStream => {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const actions = {
    enqueue: (value: unknown) => new Blob([value as BlobPart]).stream().pipeTo(writable, { preventClose: true }),
    close: () => writable.close(),
    error: (value: unknown) => writable.abort(value),
  };
  let last = Promise.resolve();
  return {
    stream: readable,
    send(action, value) {
      // 脚本停止读取后，搬运失败，其后的写入都会跳过
      last = last.then(() => actions[action](value));
      last.catch(() => {});
    },
  };
};

/** 供运行在本环境的脚本使用；页面脚本的流由页面自己创建 */
export const createResponseStream = (): ResponseStream =>
  typeof cloneInto === "function" ? createPipedStream() : createDirectStream();
