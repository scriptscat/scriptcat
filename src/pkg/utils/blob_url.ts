import { isFirefox } from "./utils";

/** 随消息交给后台的 Blob：blob 地址，或 Blob 本身 */
export type BlobRef = string | Blob;

/**
 * Chrome 的扩展消息只能携带 JSON，因此传地址；Firefox 的后台不能读取网页的 blob 地址，但消息可以直接携带 Blob
 */
export const toBlobRef = (blob: Blob): BlobRef => (isFirefox() ? blob : URL.createObjectURL(blob));

export const readBlobRef = async (ref: BlobRef): Promise<Blob> => (ref instanceof Blob ? ref : fetchBlobUrl(ref));

/**
 * 读取消息中的 blob URL。后台的 fetch 带有扩展的跨站权限与用户的 Cookie，而地址来自页面可以影响的环境，
 * 因此只接受 blob:，否则页面能借脚本上传的内容读取其他网站
 */
export const fetchBlobUrl = async (url: string): Promise<Blob> => {
  if (typeof url !== "string" || !url.startsWith("blob:")) throw new Error("Invalid blob URL");
  const res = await fetch(url);
  return await res.blob();
};
