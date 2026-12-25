/**
 * 读取消息中的 blob URL。后台的 fetch 带有扩展的跨站权限与用户的 Cookie，而地址来自页面可以影响的环境，
 * 因此只接受 blob:，否则页面能借脚本上传的内容读取其他网站
 */
export const fetchBlobUrl = async (url: string): Promise<Blob> => {
  if (typeof url !== "string" || !url.startsWith("blob:")) throw new Error("Invalid blob URL");
  const res = await fetch(url);
  return await res.blob();
};
