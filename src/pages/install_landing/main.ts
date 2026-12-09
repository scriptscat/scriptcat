import { leaveInstallLanding } from "./leave";

leaveInstallLanding();
// 前进、后退时从往返缓存恢复不会重新执行脚本，同样要离开
window.addEventListener("pageshow", (event) => {
  if (event.persisted) leaveInstallLanding();
});
