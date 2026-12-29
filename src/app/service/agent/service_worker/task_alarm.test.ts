import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initTestEnv } from "@Tests/utils";
import { AgentTaskRepo, AgentTaskRunRepo } from "@App/app/repo/agent_task";
import type { AgentTask, AgentTaskApiRequest } from "@App/app/service/agent/core/types";
import { SynchronizeService } from "@App/app/service/service_worker/synchronize";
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
    create.mockReset();
    create.mockImplementation(async (name, info) => void alarms.set(name, info));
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
    vi.restoreAllMocks();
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

  it("闹钟无法创建时，创建与启用任务都报错且不写入", async () => {
    await repo.importTask({ ...newTask(false), id: "off" });
    const off = (await repo.getTask("off"))!;
    create.mockRejectedValue(new Error("alarm limit reached"));
    const service = createService();

    await expect(
      service.handleAgentTask({ action: "create", task: newTask(true) } as unknown as AgentTaskApiRequest)
    ).rejects.toThrow("alarm limit reached");
    await expect(
      service.handleAgentTask({
        action: "enable",
        id: off.id,
        enabled: true,
        generation: off.generation,
        revision: off.revision,
      } as AgentTaskApiRequest)
    ).rejects.toThrow("alarm limit reached");

    expect(await repo.listTasks()).toEqual([off]);
  });

  it("任务写入失败时，不留下为它提前创建的闹钟", async () => {
    vi.spyOn(repo, "createTask").mockRejectedValue(new Error("write failed"));

    await expect(
      createService().handleAgentTask({ action: "create", task: newTask(true) } as unknown as AgentTaskApiRequest)
    ).rejects.toThrow("write failed");

    expect(create).toHaveBeenCalledTimes(1);
    expect(alarms.has(AGENT_TASK_ALARM)).toBe(false);
  });

  it("删除最后一个任务时清理运行记录失败，闹钟仍会清除", async () => {
    await repo.importTask({ ...newTask(true), id: "last" });
    await syncAgentTaskAlarm(repo);
    vi.spyOn(AgentTaskRunRepo.prototype, "clearRuns").mockRejectedValue(new Error("opfs failed"));

    await expect(
      createService().handleAgentTask({ action: "delete", id: "last" } as AgentTaskApiRequest)
    ).rejects.toThrow("opfs failed");

    expect(await repo.listTasks()).toEqual([]);
    expect(alarms.has(AGENT_TASK_ALARM)).toBe(false);
  });

  it("还原备份时部分内容写入失败，已还原的启用任务仍有闹钟，并报告失败", async () => {
    const importTask = AgentTaskRepo.prototype.importTask;
    vi.spyOn(AgentTaskRepo.prototype, "importTask").mockImplementation(async function (this: AgentTaskRepo, task) {
      if (task.id === "broken") throw new Error("quota exceeded");
      // 晚于失败的那一项完成
      await new Promise((resolve) => setTimeout(resolve, 0));
      return importTask.call(this, task);
    });
    const any = {} as any;
    const synchronize = new SynchronizeService(any, any, any, any, any, any, any, { scriptCodeDAO: {} } as any);

    await expect(
      synchronize.restoreConfigBundle({
        version: 1,
        systemConfig: {},
        agent: {
          models: [],
          mcp: [],
          tasks: [
            { ...newTask(true), id: "broken" },
            { ...newTask(true), id: "ok" },
          ],
          defaultModelId: "",
          summaryModelId: "",
        },
      })
    ).rejects.toThrow("quota exceeded");

    expect((await repo.listTasks()).map(({ id }) => id)).toEqual(["ok"]);
    expect(alarms.has(AGENT_TASK_ALARM)).toBe(true);
  });
});
