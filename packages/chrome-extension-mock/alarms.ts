export default class Alarms {
  private readonly alarms = new Map<string, chrome.alarms.Alarm>();

  private readonly listeners = new Set<(alarm: chrome.alarms.Alarm) => void>();

  onAlarm = {
    addListener: (callback: (alarm: chrome.alarms.Alarm) => void) => {
      this.listeners.add(callback);
    },
    removeListener: (callback: (alarm: chrome.alarms.Alarm) => void) => {
      this.listeners.delete(callback);
    },
  };

  async create(name: string, info: chrome.alarms.AlarmCreateInfo) {
    this.alarms.set(name, { name, scheduledTime: info.when ?? Date.now(), periodInMinutes: info.periodInMinutes });
  }

  async clear(name: string) {
    return this.alarms.delete(name);
  }

  async getAll() {
    return [...this.alarms.values()];
  }

  /** 触发已到期的 alarm */
  mockFireDue() {
    for (const alarm of [...this.alarms.values()]) {
      if (alarm.scheduledTime > Date.now()) continue;
      this.alarms.delete(alarm.name);
      for (const listener of this.listeners) listener(alarm);
    }
  }

  /** Service Worker 被终止：监听随之消失，alarm 由浏览器保留 */
  mockWorkerStopped() {
    this.listeners.clear();
  }

  reset() {
    this.alarms.clear();
    this.listeners.clear();
  }
}
