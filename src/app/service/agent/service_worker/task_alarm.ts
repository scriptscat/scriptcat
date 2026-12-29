import type { AgentTaskRepo } from "@App/app/repo/agent_task";
import { stackAsyncTask } from "@App/pkg/utils/async_queue";

export const AGENT_TASK_ALARM = "agentTaskScheduler";

/** 创建调度闹钟，已存在时不动它：同名 create 会重置倒计时 */
export async function ensureAgentTaskAlarm(): Promise<void> {
  if (await chrome.alarms.get(AGENT_TASK_ALARM)) return;
  await chrome.alarms.create(AGENT_TASK_ALARM, { delayInMinutes: 1, periodInMinutes: 1 });
}

/**
 * 让每分钟的调度闹钟与「是否有启用的定时任务」保持一致。闹钟每次触发都会唤醒 SW 并重新加载存储缓存，
 * 没有任务时不应存在。写入任务后（不论成败，可能只写入了一部分）和 SW 启动时都要调用；失败时 reject。
 *
 * 不能用 EnableAgent 判断：屏蔽 Agent 的构建只隐藏界面，脚本仍可通过 CAT.agent.task 创建任务。
 */
export function syncAgentTaskAlarm(taskRepo: Pick<AgentTaskRepo, "listTasks">): Promise<void> {
  return stackAsyncTask("agent_task_alarm", async () => {
    const hasEnabledTask = (await taskRepo.listTasks()).some((task) => task.enabled);
    if (hasEnabledTask) await ensureAgentTaskAlarm();
    else await chrome.alarms.clear(AGENT_TASK_ALARM);
  });
}
