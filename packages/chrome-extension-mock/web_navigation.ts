const createEvent = () => ({ addListener() {}, removeListener() {} });

export default class WebNavigation {
  onBeforeNavigate = createEvent();

  onErrorOccurred = createEvent();

  // 默认无框架资料；需要框架的测试自行 spyOn 覆写返回值。
  getAllFrames(
    _details: chrome.webNavigation.GetAllFrameDetails
  ): Promise<chrome.webNavigation.GetAllFrameResultDetails[] | null> {
    return Promise.resolve([]);
  }

  getFrame(_details: chrome.webNavigation.GetFrameDetails): Promise<chrome.webNavigation.GetFrameResultDetails | null> {
    return Promise.resolve(null);
  }
}
