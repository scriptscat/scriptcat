import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { notify } from "@App/pages/components/ui/toast";
import { agentClient } from "@App/pages/store/features/script";
import { BookOpen, Bot, Server, ServerOff, TriangleAlert } from "lucide-react";
import { Button } from "@App/pages/components/ui/button";
import { StateScreen } from "@App/pages/components/ui/state-screen";
import { agentDocUrl } from "../components/agentDocs";
import type {
  AgentModelConfig,
  SkillSummary,
  ContentBlock,
  MessageContent,
  ChatMessage,
  ChatStreamEvent,
} from "@App/app/service/agent/core/types";
import { agentChatRepo } from "@App/app/repo/agent_chat";
import { getTextContent } from "@App/app/service/agent/core/content_utils";
import { UserMessageItem, AssistantMessageGroup } from "./MessageItem";
import ChatInput from "./ChatInput";
import { useMessages, useStreamingChat, useConversationTasks, deleteMessages, clearMessages } from "./hooks";
import AskUserBlock from "./AskUserBlock";
import TaskListBlock from "./TaskListBlock";
import type { SubAgentState } from "./types";
import {
  mergeToolResults,
  groupMessages,
  computeRegenerateAction,
  computeEditAction,
  computeUserRegenerateAction,
  findNextAssistantGroupIndex,
  type MessageGroup,
} from "./chat_utils";

function genId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

async function releasePendingAttachments(attachmentIds?: string[]): Promise<void> {
  await Promise.all((attachmentIds || []).map((id) => agentChatRepo.deleteAttachment(id).catch(() => {})));
}

function buildSubAgentContent(text: string, blocks: ContentBlock[]): MessageContent {
  if (blocks.length === 0) return text;
  return [...(text ? [{ type: "text" as const, text }] : []), ...blocks];
}

// 欢迎界面
function WelcomeScreen({ hasConversation }: { hasConversation: boolean }) {
  const { t } = useTranslation();
  return (
    <div data-testid="welcome-screen" className="flex flex-col items-center justify-center h-full py-20 select-none">
      <div className="size-16 rounded-2xl bg-primary/10 flex items-center justify-center mb-5 shadow-sm">
        <Bot className="size-8 text-primary" />
      </div>
      <h2 className="text-lg font-semibold text-foreground mb-2 mt-0">
        {hasConversation ? t("agent:chat_input_placeholder") : t("agent:chat_no_conversations")}
      </h2>
      <p className="text-sm text-muted-foreground mb-6 mt-0">
        {hasConversation ? t("agent:chat_welcome_hint") : t("agent:chat_welcome_start")}
      </p>
    </div>
  );
}

// 未配置模型：输入框此时是禁用的，故占据欢迎界面的位置解释原因并给出直达模型服务页的出口。
// 用 warning 而非 destructive —— 这是尚未完成配置，不是运行出错。
function NoModelGuide({ onConfigure }: { onConfigure: () => void }) {
  const { t } = useTranslation();
  return (
    <StateScreen
      data-testid="no-model-guide"
      icon={ServerOff}
      tone="warning"
      className="h-full"
      title={t("agent:chat_no_model_title")}
      description={t("agent:chat_no_model_desc")}
      action={
        <div className="flex flex-wrap items-center justify-center gap-2.5">
          <Button data-testid="no-model-guide-action" onClick={onConfigure}>
            <Server className="size-4" />
            {t("agent:chat_no_model_action")}
          </Button>
          <Button variant="outline" asChild>
            <a data-testid="no-model-guide-docs" href={agentDocUrl("provider")} target="_blank" rel="noreferrer">
              <BookOpen className="size-4" />
              {t("agent:chat_no_model_docs")}
            </a>
          </Button>
        </div>
      }
    />
  );
}

// 输入区上方的提示条：兜住「直接盯着输入框打字」的用户，与引导态共用同一个跳转
function NoModelBar({ onConfigure }: { onConfigure: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="px-4 pt-2 bg-background">
      <div
        data-testid="no-model-hint"
        className="max-w-3xl mx-auto flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning-bg px-3 py-2 text-warning-fg"
      >
        <TriangleAlert className="size-4 shrink-0" />
        <span className="flex-1 min-w-0 text-xs">{t("agent:chat_no_model")}</span>
        <Button data-testid="no-model-configure" size="sm" className="shrink-0 max-md:h-11" onClick={onConfigure}>
          {t("agent:chat_no_model_cta")}
        </Button>
      </div>
    </div>
  );
}

export default function ChatArea({
  conversationId,
  conversationGeneration,
  models,
  modelsLoaded,
  selectedModelId,
  onModelChange,
  onConversationTitleChange,
  skills,
  selectedSkills,
  onSkillsChange,
  enableTools,
  onEnableToolsChange,
  runningIds,
  backgroundEnabled,
  onBackgroundEnabledChange,
}: {
  conversationId: string;
  // 当前会话的 generation：随每次 activeConv 变化传入，用于让下面的持久化操作在服务端做
  // 乐观并发校验，避免一个过期的 Options 标签页作用于同 ID 被删除重建后的新会话
  conversationGeneration?: string;
  models: AgentModelConfig[];
  modelsLoaded?: boolean;
  selectedModelId: string;
  onModelChange: (id: string) => void;
  onConversationTitleChange?: () => void;
  skills?: SkillSummary[];
  selectedSkills?: "auto" | string[];
  onSkillsChange?: (skills: "auto" | string[]) => void;
  enableTools?: boolean;
  onEnableToolsChange?: (enabled: boolean) => void;
  runningIds?: Set<string>;
  backgroundEnabled?: boolean;
  onBackgroundEnabledChange?: (enabled: boolean) => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { messages, setMessages, loadMessages } = useMessages(conversationId);
  const {
    isStreaming,
    setIsStreaming,
    sendMessage,
    stopGeneration,
    askUserPending,
    respondToAskUser,
    attachToConversation,
  } = useStreamingChat();
  const { tasks, setTasks, handleTaskUpdate, loadTasks } = useConversationTasks(conversationId, conversationGeneration);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const streamingMsgRef = useRef<ChatMessage | null>(null);
  const sendStartTimeRef = useRef<number>(0);
  const firstTokenRecordedRef = useRef<boolean>(false);
  const firstTokenMsRef = useRef<number | undefined>(undefined);

  const pendingMessageRef = useRef<{
    content: MessageContent;
    messageId: string;
    ownedAttachmentIds?: string[];
  } | null>(null);
  const [pendingMessageId, setPendingMessageId] = useState<string | null>(null);

  // 切换会话时丢弃上个会话残留的排队消息（渲染期比较上一个会话 id，避免在 effect 中同步 setState）
  const [pendingConversationId, setPendingConversationId] = useState(conversationId);
  if (pendingConversationId !== conversationId) {
    setPendingConversationId(conversationId);
    setPendingMessageId(null);
  }

  // 会话切换或组件卸载时，尚未提交的排队附件仍是临时租约，必须回收。
  useEffect(() => {
    return () => {
      const pending = pendingMessageRef.current;
      pendingMessageRef.current = null;
      if (pending) void releasePendingAttachments(pending.ownedAttachmentIds);
    };
  }, [conversationId]);

  const scrollToBottom = useCallback(() => {
    messagesEndRef.current?.scrollIntoView?.({ behavior: "smooth" });
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [messages, scrollToBottom]);

  const pendingBlocksRef = useRef<ContentBlock[]>([]);
  const subAgentsRef = useRef<Map<string, SubAgentState>>(new Map());
  const retryTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // 下面三个值在流式回调里用 ref 累积（避免闭包过期），但渲染期也要读取。
  // 渲染期直接读 ref.current 违反 react-hooks/refs，故额外维护 state 镜像：
  // 在每个写入 ref 的位置同步 setState，渲染期改读 state。写入点本就伴随 setMessages，
  // 故 setState 会与之批处理，重渲染时机与原先一致。
  const [streamingMsgId, setStreamingMsgId] = useState<string | null>(null);
  const [streamStartTime, setStreamStartTime] = useState<number>(0);
  const [subAgents, setSubAgents] = useState<Map<string, SubAgentState>>(new Map());

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current) {
      clearInterval(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  // 创建流式事件回调
  const createStreamCallback = () => {
    pendingBlocksRef.current = [];
    subAgentsRef.current = new Map();
    setSubAgents(new Map());
    clearRetryTimer();
    return (event: ChatStreamEvent) => {
      if (event.type === "task_update") {
        handleTaskUpdate(event);
        return;
      }
      if (event.type === "compact_done") {
        void loadMessages();
        return;
      }

      const msg = streamingMsgRef.current;
      if (!msg) return;

      // 子代理事件：扁平化路由
      if ("subAgent" in event && event.subAgent) {
        const { agentId, description, subAgentType, toolCallId } = event.subAgent;
        let sa = subAgentsRef.current.get(agentId);
        if (!sa) {
          sa = {
            agentId,
            description,
            subAgentType,
            toolCallId,
            completedMessages: [],
            currentContent: "",
            currentBlocks: [],
            currentThinking: "",
            currentToolCalls: [],
            isRunning: true,
          };
          subAgentsRef.current.set(agentId, sa);
        }
        switch (event.type) {
          case "content_delta":
            sa.currentContent += event.delta;
            break;
          case "content_block_complete":
            sa.currentBlocks ||= [];
            sa.currentBlocks.push(event.block);
            break;
          case "thinking_delta":
            sa.currentThinking += event.delta;
            break;
          case "tool_call_start":
            sa.currentToolCalls.push({ ...event.toolCall, status: "running" });
            break;
          case "tool_call_delta": {
            if (!sa.currentToolCalls.length) break;
            let tc = event.id ? sa.currentToolCalls.find((x) => x.id === event.id) : undefined;
            if (!tc && event.index !== undefined) tc = sa.currentToolCalls[event.index];
            if (!tc) {
              for (let i = sa.currentToolCalls.length - 1; i >= 0; i--) {
                if (sa.currentToolCalls[i].status === "running") {
                  tc = sa.currentToolCalls[i];
                  break;
                }
              }
            }
            if (tc) tc.arguments += event.delta;
            break;
          }
          case "tool_call_complete": {
            const tc = sa.currentToolCalls.find((x) => x.id === event.id);
            if (tc) {
              tc.status = event.status || "completed";
              tc.result = event.result;
              tc.attachments = event.attachments;
            }
            break;
          }
          case "system_warning":
            // 生成数据丢失等警告（如子代理内图片保存失败）需随当前轮次一起归档，
            // 否则子代理气泡下刷新页面就丢失了这条提示——与父级消息 warning 字段同样的语义
            sa.currentWarning = sa.currentWarning ? `${sa.currentWarning}\n${event.message}` : event.message;
            break;
          case "new_message":
            if (
              sa.currentContent ||
              sa.currentBlocks?.length ||
              sa.currentThinking ||
              sa.currentWarning ||
              sa.currentToolCalls.length > 0
            ) {
              sa.completedMessages.push({
                content: buildSubAgentContent(sa.currentContent, sa.currentBlocks || []),
                thinking: sa.currentThinking || undefined,
                warning: sa.currentWarning,
                toolCalls: [...sa.currentToolCalls],
              });
            }
            sa.currentContent = "";
            sa.currentBlocks = [];
            sa.currentThinking = "";
            sa.currentWarning = undefined;
            sa.currentToolCalls = [];
            break;
          case "retry":
            sa.retryInfo = { attempt: event.attempt, maxRetries: event.maxRetries, error: event.error };
            break;
          case "done":
          case "error":
            if (event.usage) {
              if (!sa.usage) sa.usage = { inputTokens: 0, outputTokens: 0 };
              sa.usage.inputTokens += event.usage.inputTokens;
              sa.usage.outputTokens += event.usage.outputTokens;
              sa.usage.cacheCreationInputTokens =
                (sa.usage.cacheCreationInputTokens || 0) + (event.usage.cacheCreationInputTokens || 0);
              sa.usage.cacheReadInputTokens =
                (sa.usage.cacheReadInputTokens || 0) + (event.usage.cacheReadInputTokens || 0);
            }
            sa.retryInfo = undefined;
            if (
              sa.currentContent ||
              sa.currentBlocks?.length ||
              sa.currentThinking ||
              sa.currentWarning ||
              sa.currentToolCalls.length > 0
            ) {
              sa.completedMessages.push({
                content: buildSubAgentContent(sa.currentContent, sa.currentBlocks || []),
                thinking: sa.currentThinking || undefined,
                warning: sa.currentWarning,
                toolCalls: [...sa.currentToolCalls],
              });
              sa.currentContent = "";
              sa.currentBlocks = [];
              sa.currentThinking = "";
              sa.currentWarning = undefined;
              sa.currentToolCalls = [];
            }
            sa.isRunning = false;
            break;
        }
        setMessages((prev) => {
          const updated = [...prev];
          const idx = updated.findIndex((m) => m.id === msg.id);
          if (idx >= 0) updated[idx] = { ...msg };
          return updated;
        });
        setSubAgents(new Map(subAgentsRef.current));
        return;
      }

      switch (event.type) {
        case "content_delta":
          if (!firstTokenRecordedRef.current) {
            firstTokenRecordedRef.current = true;
            firstTokenMsRef.current = Date.now() - sendStartTimeRef.current;
          }
          if (msg.error) {
            clearRetryTimer();
            msg.error = undefined;
          }
          if (typeof msg.content === "string") {
            msg.content += event.delta;
          }
          break;
        case "thinking_delta":
          if (!msg.thinking) msg.thinking = { content: "" };
          msg.thinking.content += event.delta;
          break;
        case "tool_call_start":
          if (msg.error) {
            clearRetryTimer();
            msg.error = undefined;
          }
          if (!msg.toolCalls) msg.toolCalls = [];
          msg.toolCalls.push({ ...event.toolCall, status: "running" });
          break;
        case "tool_call_delta": {
          if (!msg.toolCalls?.length) break;
          let tc = event.id ? msg.toolCalls.find((x) => x.id === event.id) : undefined;
          if (!tc && event.index !== undefined) tc = msg.toolCalls[event.index];
          if (!tc) {
            for (let i = msg.toolCalls.length - 1; i >= 0; i--) {
              if (msg.toolCalls[i].status === "running") {
                tc = msg.toolCalls[i];
                break;
              }
            }
          }
          if (tc) tc.arguments += event.delta;
          break;
        }
        case "tool_call_complete": {
          const tc = msg.toolCalls?.find((x) => x.id === event.id);
          if (tc) {
            tc.status = event.status || "completed";
            tc.result = event.result;
            tc.attachments = event.attachments;
          }
          break;
        }
        case "ask_user":
          break;
        case "content_block_start":
          break;
        case "content_block_complete":
          pendingBlocksRef.current.push(event.block);
          break;
        case "new_message": {
          if (pendingBlocksRef.current.length > 0) {
            const textContent = typeof msg.content === "string" ? msg.content : "";
            const blocks: ContentBlock[] = [];
            if (textContent) blocks.push({ type: "text", text: textContent });
            blocks.push(...pendingBlocksRef.current);
            msg.content = blocks;
            pendingBlocksRef.current = [];
          }

          const newMsg: ChatMessage = {
            id: genId(),
            conversationId,
            role: "assistant",
            content: "",
            modelId: selectedModelId,
            createtime: Date.now(),
          };
          streamingMsgRef.current = newMsg;
          setStreamingMsgId(newMsg.id);
          setMessages((prev) => [...prev, newMsg]);
          return;
        }
        case "sync":
          if (event.streamingMessage) {
            msg.content = event.streamingMessage.content;
            if (event.streamingMessage.thinking) {
              msg.thinking = { content: event.streamingMessage.thinking };
            }
            if (event.streamingMessage.toolCalls.length > 0) {
              msg.toolCalls = event.streamingMessage.toolCalls;
            }
          }
          if (event.tasks.length > 0) {
            setTasks(event.tasks);
          }
          break;
        case "retry": {
          clearRetryTimer();
          const retryDeadline = Date.now() + event.delayMs;
          const updateRetryMsg = () => {
            const remaining = Math.max(0, Math.ceil((retryDeadline - Date.now()) / 1000));
            msg.error = `${event.error}\n${t("agent:chat_retrying", { attempt: event.attempt, max: event.maxRetries })} (${remaining}s)`;
            setMessages((prev) => {
              const updated = [...prev];
              const idx = updated.findIndex((m) => m.id === msg.id);
              if (idx >= 0) updated[idx] = { ...msg };
              return updated;
            });
            if (remaining <= 0) clearRetryTimer();
          };
          updateRetryMsg();
          retryTimerRef.current = setInterval(updateRetryMsg, 1000);
          break;
        }
        case "system_warning":
          msg.warning = event.message;
          break;
        case "error":
          msg.error = event.message;
          msg.errorCode = event.errorCode;
          if (event.usage) msg.usage = event.usage;
          if (event.durationMs != null) msg.durationMs = event.durationMs;
          break;
        case "done":
          if (event.usage) msg.usage = event.usage;
          if (event.durationMs != null) msg.durationMs = event.durationMs;
          if (firstTokenMsRef.current != null) msg.firstTokenMs = firstTokenMsRef.current;
          if (pendingBlocksRef.current.length > 0) {
            const textContent = typeof msg.content === "string" ? msg.content : "";
            const blocks: ContentBlock[] = [];
            if (textContent) blocks.push({ type: "text", text: textContent });
            blocks.push(...pendingBlocksRef.current);
            msg.content = blocks;
            pendingBlocksRef.current = [];
          }
          break;
      }

      setMessages((prev) => {
        const updated = [...prev];
        const idx = updated.findIndex((m) => m.id === msg.id);
        if (idx >= 0) {
          updated[idx] = { ...msg };
        }
        return updated;
      });
    };
  };

  const processPendingMessage = async () => {
    const pending = pendingMessageRef.current;
    if (!pending) return;
    pendingMessageRef.current = null;
    setPendingMessageId(null);
    try {
      const freshMsgs = await agentChatRepo.getMessages(conversationId);
      startStreamingRef.current(freshMsgs, pending.content, undefined, pending.ownedAttachmentIds);
    } catch {
      await releasePendingAttachments(pending.ownedAttachmentIds);
      setMessages((prev) => prev.filter((message) => message.id !== pending.messageId));
    }
  };

  const createDoneCallback = () => {
    return () => {
      void (async () => {
        clearRetryTimer();
        streamingMsgRef.current = null;
        setStreamingMsgId(null);
        if (pendingMessageRef.current) {
          onConversationTitleChange?.();
          await processPendingMessage();
        } else {
          await loadMessages();
          onConversationTitleChange?.();
        }
      })();
    };
  };

  const startStreaming = (
    baseMessages: ChatMessage[],
    content: MessageContent,
    skipUserMessage?: boolean,
    ownedAttachmentIds?: string[]
  ) => {
    sendStartTimeRef.current = Date.now();
    setStreamStartTime(sendStartTimeRef.current);
    firstTokenRecordedRef.current = false;
    firstTokenMsRef.current = undefined;

    const newMessages = [...baseMessages];
    if (!skipUserMessage) {
      newMessages.push({
        id: genId(),
        conversationId,
        role: "user",
        content,
        ownedAttachmentIds,
        createtime: Date.now(),
      });
    }

    const assistantMsg: ChatMessage = {
      id: genId(),
      conversationId,
      role: "assistant",
      content: "",
      modelId: selectedModelId,
      createtime: Date.now(),
    };
    streamingMsgRef.current = assistantMsg;
    setStreamingMsgId(assistantMsg.id);
    newMessages.push(assistantMsg);

    setMessages(newMessages);
    void sendMessage(
      conversationId,
      content,
      createStreamCallback(),
      createDoneCallback(),
      selectedModelId,
      skipUserMessage,
      enableTools,
      { background: backgroundEnabled, ownedAttachmentIds, generation: conversationGeneration }
    );
  };

  const startStreamingRef = useRef(startStreaming);
  useEffect(() => {
    startStreamingRef.current = startStreaming;
  });

  // 自动附加到后台运行中的会话
  useEffect(() => {
    if (!conversationId || isStreaming) return;
    if (!runningIds?.has(conversationId)) return;

    const assistantMsg: ChatMessage = {
      id: genId(),
      conversationId,
      role: "assistant",
      content: "",
      modelId: selectedModelId,
      createtime: Date.now(),
    };
    streamingMsgRef.current = assistantMsg;
    setIsStreaming(true);

    void loadMessages().then(() => {
      // assistantMsg 在此处才进入 messages 被渲染，故 streamingMsgId 镜像也在此同步设置
      setStreamingMsgId(assistantMsg.id);
      setMessages((prev) => [...prev, assistantMsg]);
      void attachToConversation(conversationId, createStreamCallback(), createDoneCallback(), conversationGeneration);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, runningIds]);

  const handleSend = async (content: MessageContent, files?: Map<string, File>) => {
    if (!conversationId || !selectedModelId) return;

    // /new：清空对话上下文及任务
    if (typeof content === "string" && content.trim() === "/new") {
      if (isStreaming) return;
      await clearMessages(conversationId, conversationGeneration);
      setMessages([]);
      void loadTasks();
      return;
    }

    // /compact：压缩对话历史
    if (typeof content === "string" && content.trim().startsWith("/compact")) {
      if (isStreaming) return;
      const instruction = content.trim().slice("/compact".length).trim();
      void sendMessage(
        conversationId,
        "",
        (event) => {
          if (event.type === "compact_done") {
            void loadMessages();
          } else if (event.type === "error") {
            // 部分失败（如历史过大）不会写入会话，只重新载入消息看不到原因
            if (event.errorCode !== "cancelled") notify.error(event.message);
            void loadMessages();
          }
        },
        () => {},
        selectedModelId,
        undefined,
        undefined,
        { compact: true, compactInstruction: instruction || undefined, generation: conversationGeneration }
      );
      return;
    }

    // 保存附件到 OPFS
    if (files && files.size > 0) {
      const savedIds: string[] = [];
      try {
        for (const [id, file] of files) {
          await agentChatRepo.saveAttachment(id, file);
          savedIds.push(id);
        }
      } catch (error) {
        await releasePendingAttachments(savedIds);
        throw error;
      }
    }
    const ownedAttachmentIds = files && files.size > 0 ? [...files.keys()] : undefined;

    // LLM 运行中：排队
    if (isStreaming) {
      const msgId = genId();
      pendingMessageRef.current = { content, messageId: msgId, ownedAttachmentIds };
      setPendingMessageId(msgId);
      setMessages((prev) => [
        ...prev,
        {
          id: msgId,
          conversationId,
          role: "user" as const,
          content,
          ownedAttachmentIds,
          createtime: Date.now(),
        },
      ]);
      return;
    }

    startStreaming(messages, content, undefined, ownedAttachmentIds);
  };

  const handleCopy = useCallback(
    (groupMsgs: ChatMessage[]) => {
      const text = groupMsgs
        .map((m) => getTextContent(m.content))
        .filter(Boolean)
        .join("\n\n");
      void navigator.clipboard.writeText(text).then(() => {
        notify.success(t("agent:chat_copy_success"));
      });
    },
    [t]
  );

  const clearTasks = useCallback(async () => {
    const snapshot = await agentChatRepo.getTaskSnapshot(conversationId, conversationGeneration);
    await agentChatRepo.saveTasks(conversationId, [], undefined, snapshot.generation, snapshot.revision);
    setTasks([]);
  }, [conversationGeneration, conversationId, setTasks]);

  const handleRegenerate = useCallback(
    async (groups: MessageGroup[], groupIndex: number) => {
      if (isStreaming) return;
      const action = computeRegenerateAction(groups, groupIndex, messages);
      if (!action) return;
      await clearTasks();
      let historyDeleted = false;
      try {
        await deleteMessages(conversationId, action.idsToDelete, action.ownedAttachmentIds, conversationGeneration);
        historyDeleted = true;
        setMessages(action.remainingMessages);
        startStreamingRef.current(action.remainingMessages, action.userContent, undefined, action.ownedAttachmentIds);
      } catch (error) {
        if (historyDeleted) await releasePendingAttachments(action.ownedAttachmentIds);
        throw error;
      }
    },
    [conversationId, conversationGeneration, isStreaming, messages, setMessages, clearTasks]
  );

  const handleRegenerateUserMessage = useCallback(
    async (messageId: string) => {
      if (isStreaming) return;
      const action = computeUserRegenerateAction(messageId, messages);
      if (!action) return;
      if (action.idsToDelete.length > 0) {
        await deleteMessages(conversationId, action.idsToDelete, undefined, conversationGeneration);
      }
      await clearTasks();
      setMessages(action.remainingMessages);
      startStreamingRef.current(action.remainingMessages, action.userContent, action.skipUserMessage);
    },
    [conversationId, conversationGeneration, isStreaming, messages, setMessages, clearTasks]
  );

  const handleDeleteRound = useCallback(
    async (groups: MessageGroup[], groupIndex: number) => {
      if (isStreaming) return;
      const group = groups[groupIndex];
      if (group.type !== "assistant") return;

      const idsToDelete: string[] = group.messages.map((m) => m.id);
      for (let i = groupIndex - 1; i >= 0; i--) {
        if (groups[i].type === "user") {
          idsToDelete.push((groups[i] as { type: "user"; message: ChatMessage }).message.id);
          break;
        }
      }

      const allToolCallIds = group.messages.flatMap((m) => m.toolCalls?.map((tc) => tc.id) || []);
      const originalToolMsgIds = messages
        .filter((m) => m.role === "tool" && m.toolCallId && allToolCallIds.includes(m.toolCallId))
        .map((m) => m.id);
      idsToDelete.push(...originalToolMsgIds);

      await clearTasks();
      await deleteMessages(conversationId, idsToDelete, undefined, conversationGeneration);
      void loadMessages();
    },
    [conversationId, conversationGeneration, isStreaming, messages, loadMessages, clearTasks]
  );

  const handleEditMessage = useCallback(
    async (messageId: string, content: MessageContent, files?: Map<string, File>) => {
      if (isStreaming) return;
      const action = computeEditAction(messageId, messages);
      if (!action) return;
      const referencedAttachmentIds = new Set(
        Array.isArray(content) ? content.flatMap((block) => (block.type === "text" ? [] : [block.attachmentId])) : []
      );
      const preservedAttachmentIds = action.ownedAttachmentIds.filter((id) => referencedAttachmentIds.has(id));
      await clearTasks();
      const savedIds: string[] = [];
      let historyDeleted = false;
      try {
        if (files && files.size > 0) {
          for (const [id, file] of files) {
            await agentChatRepo.saveAttachment(id, file);
            savedIds.push(id);
          }
        }
        await deleteMessages(conversationId, action.idsToDelete, preservedAttachmentIds, conversationGeneration);
        historyDeleted = true;
        setMessages(action.remainingMessages);
        startStreamingRef.current(action.remainingMessages, content, undefined, [
          ...preservedAttachmentIds,
          ...savedIds,
        ]);
      } catch (error) {
        await releasePendingAttachments([...savedIds, ...(historyDeleted ? preservedAttachmentIds : [])]);
        throw error;
      }
    },
    [conversationId, conversationGeneration, isStreaming, messages, setMessages, clearTasks]
  );

  const handleStop = useCallback(async () => {
    clearRetryTimer();
    stopGeneration();
    // 只做纯 UI 侧的乐观更新（清掉"正在流式"标记、把仍显示 running 的 toolCall 标灰）；
    // 不在这里处理排队消息或重新加载历史——那必须等真正的终态事件到达、取消记录落库完成后，
    // 由 onDone（createDoneCallback，见 stopGeneration 里保留连接直到终态事件到达）统一处理，
    // 否则排队消息可能在旧会话仍占用中时被拒绝、且从未持久化就丢失
    streamingMsgRef.current = null;
    setStreamingMsgId(null);
    setMessages((prev) => {
      const needsUpdate = prev.some((m) => m.toolCalls?.some((tc) => tc.status === "running"));
      if (!needsUpdate) return prev;
      return prev.map((m) => {
        if (!m.toolCalls?.some((tc) => tc.status === "running")) return m;
        return {
          ...m,
          toolCalls: m.toolCalls!.map((tc) => (tc.status === "running" ? { ...tc, status: "error" as const } : tc)),
        };
      });
    });
  }, [clearRetryTimer, stopGeneration, setMessages]);

  const handleCancelPending = useCallback(() => {
    const pending = pendingMessageRef.current;
    if (!pending) return;
    const msgId = pending.messageId;
    pendingMessageRef.current = null;
    setPendingMessageId(null);
    setMessages((prev) => prev.filter((m) => m.id !== msgId));
    void releasePendingAttachments(pending.ownedAttachmentIds);
  }, [setMessages]);

  // 兜底：连接断开但 done 回调未触发时，处理排队消息
  const prevStreamingRef = useRef(false);
  useEffect(() => {
    if (prevStreamingRef.current && !isStreaming && pendingMessageRef.current) {
      void processPendingMessage();
    }
    prevStreamingRef.current = isStreaming;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isStreaming]);

  const goToProvider = useCallback(() => navigate("/agent/provider"), [navigate]);

  const noModel = modelsLoaded === true && models.length === 0;
  const showWelcome = !conversationId || (messages.length === 0 && !isStreaming);
  const mergedMessages = mergeToolResults(messages, !isStreaming && !runningIds?.has(conversationId));
  const messageGroups = groupMessages(mergedMessages);

  return (
    <div className="flex flex-col flex-1 min-w-0 h-full bg-background">
      {/* 消息列表 */}
      <div className="flex-1 overflow-y-auto px-4">
        <div className="max-w-3xl mx-auto">
          {showWelcome ? (
            noModel ? (
              <NoModelGuide onConfigure={goToProvider} />
            ) : (
              <WelcomeScreen hasConversation={!!conversationId} />
            )
          ) : (
            messageGroups.map((group, groupIndex) =>
              group.type === "user" ? (
                <UserMessageItem
                  key={group.message.id}
                  message={group.message}
                  isStreaming={isStreaming}
                  onEdit={(content, files) => handleEditMessage(group.message.id, content, files)}
                  onRegenerate={
                    findNextAssistantGroupIndex(messageGroups, groupIndex) != null ||
                    groupIndex === messageGroups.length - 1
                      ? () => handleRegenerateUserMessage(group.message.id)
                      : undefined
                  }
                  onCancel={pendingMessageId === group.message.id ? handleCancelPending : undefined}
                />
              ) : (
                <AssistantMessageGroup
                  key={group.messages[0].id}
                  messages={group.messages}
                  streamingId={isStreaming ? (streamingMsgId ?? undefined) : undefined}
                  isStreaming={isStreaming}
                  streamStartTime={streamStartTime || undefined}
                  subAgents={subAgents.size > 0 ? subAgents : undefined}
                  onCopy={() => handleCopy(group.messages)}
                  onRegenerate={() => handleRegenerate(messageGroups, groupIndex)}
                  onDelete={() => handleDeleteRound(messageGroups, groupIndex)}
                />
              )
            )
          )}
          {askUserPending && (
            <AskUserBlock
              key={askUserPending.id}
              id={askUserPending.id}
              question={askUserPending.question}
              options={askUserPending.options}
              optionValues={askUserPending.optionValues}
              multiple={askUserPending.multiple}
              allowCustom={askUserPending.allowCustom}
              onRespond={respondToAskUser}
            />
          )}
          {tasks.length > 0 && <TaskListBlock tasks={tasks} />}
          <div ref={messagesEndRef} />
        </div>
      </div>

      {noModel && <NoModelBar onConfigure={goToProvider} />}

      {/* 输入区域 */}
      <ChatInput
        models={models}
        selectedModelId={selectedModelId}
        onModelChange={onModelChange}
        onSend={handleSend}
        onStop={handleStop}
        isStreaming={isStreaming}
        disabled={noModel || !conversationId}
        skills={skills}
        selectedSkills={selectedSkills}
        onSkillsChange={onSkillsChange}
        enableTools={enableTools}
        onEnableToolsChange={onEnableToolsChange}
        backgroundEnabled={backgroundEnabled}
        onBackgroundEnabledChange={onBackgroundEnabledChange}
        hasPendingMessage={pendingMessageId !== null}
        onOptimizePrompt={(prompt, modelId, requestId) => agentClient.optimizePrompt({ requestId, prompt, modelId })}
        onCancelOptimizePrompt={(requestId) => agentClient.cancelPromptOptimization(requestId)}
      />
    </div>
  );
}
