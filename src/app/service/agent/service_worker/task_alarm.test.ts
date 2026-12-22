import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initTestEnv } from "@Tests/utils";
import { AgentTaskRepo } from "@App/app/repo/agent_task";
import type { AgentTask, AgentTaskApiRequest } from "@App/app/service/agent/core/types";
import { AgentTaskService } from "./task_service";
import { AGENT_TASK_ALARM, syncAgentTaskAlarm } from "./task_alarm";

initTestEnv();

describe("Agent 定时任务闹钟", () => {
  const repo = new AgentTaskRepo();
  const alarms = new Map<string, chrome.alarms.AlarmCreateInfo>();
  const create = vi.fn(async (name: string, info: chrome.alarms.AlarmCreateInfo) => void alarms.set(name, info));
  let original: PropertyDescriptor | undefined;

  const newTask = (enabled: boolean) =>
    ({ name: "t", crontab: "0 9 * * *", mode: "internal", prompt: "", enabled, notify: false }) as unknown as AgentTask;

  const createService = () => {
    const any = {} as any;
    return new AgentTaskService(any, any, any, any, any, repo, { clearRuns: vi.fn() } as any, any);
  };

  beforeEach(async () => {
    await chrome.storage.local.clear();
    alarms.clear();
    create.mockClear();
    original = Object.getOwnPropertyDescriptor(chrome, "alarms");
    Object.defineProperty(chrome, "alarms", {
      configurable: true,
      value: {
        create,
        get: async (name: string) => alarms.get(name),
        clear: async (name: string) => alarms.delete(name),
      },
    });
  });

  afterEach(() => {
    if (original) Object.defineProperty(chrome, "alarms", original);
    else Reflect.deleteProperty(chrome, "alarms");
  });

  it("没有启用的任务时清除旧版本留下的闹钟", async () => {
    alarms.set(AGENT_TASK_ALARM, { periodInMinutes: 1 });
    await repo.importTask({ ...newTask(false), id: "off" });
    await syncAgentTaskAlarm(repo);
    expect(alarms.has(AGENT_TASK_ALARM)).toBe(false);
  });

  it("有启用的任务时创建闹钟，已存在则不重置倒计时", async () => {
    await repo.importTask({ ...newTask(true), id: "on" });
    await syncAgentTaskAlarm(repo);
    await syncAgentTaskAlarm(repo);
    expect(alarms.get(AGENT_TASK_ALARM)).toEqual({ delayInMinutes: 1, periodInMinutes: 1 });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("创建、停用、重新启用任务后闹钟随之变化", async () => {
    const service = createService();
    const has = () => alarms.has(AGENT_TASK_ALARM);
    const created = (await service.handleAgentTask({
      action: "create",
      task: newTask(true),
    } as unknown as AgentTaskApiRequest)) as AgentTask;
    expect(has()).toBe(true);

    const setEnabled = async (task: AgentTask, enabled: boolean) =>
      (await service.handleAgentTask({
        action: "enable",
        id: task.id,
        enabled,
        generation: task.generation,
        revision: task.revision,
      } as AgentTaskApiRequest)) as AgentTask;
    const disabled = await setEnabled(created, false);
    expect(has()).toBe(false);
    await setEnabled(disabled, true);
    expect(has()).toBe(true);
  });
});
