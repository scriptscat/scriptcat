/**
 * 脚本链接被就地改到落地页、安装页另在新标签页打开之后，落地页自己离开：
 * 有可退的网页就退回，没有（专为这个链接新开的标签页）就关掉。
 *
 * 由页面按 history.length 判断，而不是后台调 tabs.goBack 看是否报错：没有可退的网页时，
 * Chrome 的 goBack 会报错，Firefox 却静默返回，后台据此无法区分。
 */
export function leaveInstallLanding() {
  if (history.length > 1) {
    history.back();
    return;
  }
  chrome.tabs
    .getCurrent()
    .then((tab) => (tab?.id === undefined ? undefined : chrome.tabs.remove(tab.id)))
    .catch((e) => console.error("close install landing tab failed", e));
}
