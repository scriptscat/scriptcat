const OFFSCREEN_DOCUMENT_PATH = "src/offscreen.html";

async function hasDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [offscreenUrl],
  });
  return existingContexts.length > 0;
}

async function createDocumentIfMissing() {
  if (typeof chrome.offscreen?.createDocument !== "function") {
    // Firefox 不支持 offscreen document。
    console.error("Your browser does not support chrome.offscreen.createDocument");
    return;
  }
  if (!(await hasDocument())) {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_DOCUMENT_PATH,
      reasons: [
        chrome.offscreen.Reason.BLOBS,
        chrome.offscreen.Reason.CLIPBOARD,
        chrome.offscreen.Reason.DOM_SCRAPING,
        chrome.offscreen.Reason.LOCAL_STORAGE,
      ],
      justification: "offscreen page",
    });
  }
}

let creating: Promise<void> | undefined;

// hasDocument() 与 createDocument() 之间有异步间隔，并发调用必须共用同一次创建；
// 结束后（无论成败）清空，使失败或 document 被关闭后仍能重新创建
export function setupOffscreenDocument(): Promise<void> {
  creating ??= createDocumentIfMissing().finally(() => {
    creating = undefined;
  });
  return creating;
}
