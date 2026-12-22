export default class Extension {
  inIncognitoContext = false;

  // 默认未允许在隐身模式运行（与新安装的扩展一致）；需要已允许场景的测试自行 spyOn 覆写。
  isAllowedIncognitoAccess(): Promise<boolean> {
    return Promise.resolve(false);
  }

  // 默认已授权访问 file://；需要未授权场景的测试自行 spyOn 覆写。
  isAllowedFileSchemeAccess(): Promise<boolean> {
    return Promise.resolve(true);
  }
}
