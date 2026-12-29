import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { render, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { initTestLanguage } from "@Tests/initTestLanguage";
import type { ChatMessage, AgentModelConfig, ChatStreamEvent, MessageContent } from "@App/app/service/agent/core/types";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("react-router-dom", () => ({ useNavigate: () => navigate }));

// 通过模块级状态控制被 mock 的 hooks 返回值，从而单独验证 ChatArea 的组合渲染逻辑。
const hookState = vi.hoisted(() => ({
  messages: [] as ChatMessage[],
  isStreaming: false,
  tasks: [] as unknown[],
  askUserPending: null as unknown,
}));

const repoMock = vi.hoisted(() => ({
  saveAttachment: vi.fn().mockResolvedValue(1),
  deleteAttachment: vi.fn().mockResolvedValue(undefined),
  getAttachment: vi.fn().mockResolvedValue(null),
  getMessages: vi.fn().mockResolvedValue([]),
  getTaskSnapshot: vi.fn().mockResolvedValue({ generation: "test-generation", revision: 0, tasks: [] }),
  saveTasks: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@App/app/repo/agent_chat", () => ({ agentChatRepo: repoMock }));

const chatMock = vi.hoisted(() => ({ sendMessage: vi.fn(), loadMessages: vi.fn() }));
const notifyMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("@App/pages/components/ui/toast", () => ({ notify: notifyMock }));

vi.mock("./hooks", () => ({
  useMessages: () => ({
    messages: hookState.messages,
    setMessages: (update: ChatMessage[] | ((messages: ChatMessage[]) => ChatMessage[])) => {
      hookState.messages = typeof update === "function" ? update(hookState.messages) : update;
    },
    loadMessages: chatMock.loadMessages,
  }),
  useStreamingChat: () => ({
    isStreaming: hookState.isStreaming,
    setIsStreaming: vi.fn(),
    sendMessage: chatMock.sendMessage,
    stopGeneration: vi.fn(),
    askUserPending: hookState.askUserPending,
    respondToAskUser: vi.fn(),
    attachToConversation: vi.fn(),
  }),
  useConversationTasks: () => ({
    tasks: hookState.tasks,
    setTasks: vi.fn(),
    handleTaskUpdate: vi.fn(),
    loadTasks: vi.fn(),
  }),
  deleteMessages: vi.fn(() => Promise.resolve()),
  clearMessages: vi.fn(() => Promise.resolve()),
}));

vi.mock("./ChatInput", () => ({
  default: ({ onSend }: { onSend: (content: MessageContent, files?: Map<string, File>) => Promise<void> }) => (
    <>
      <button type="button" data-testid="send-compact" onClick={() => void onSend("/compact")}>
        {"compact"}
      </button>
      <button
        type="button"
        data-testid="queue-file"
        onClick={() => {
          const file = new File(["image"], "queued.png", { type: "image/png" });
          void onSend(
            [
              { type: "text", text: "queued upload" },
              { type: "image", attachmentId: "queued.png", mimeType: "image/png", name: "queued.png" },
            ],
            new Map([["queued.png", file]])
          );
        }}
      >
        {"queue file"}
      </button>
    </>
  ),
}));

vi.mock("./MessageToolbar", () => ({
  default: ({ onDelete }: { onDelete: () => void }) => (
    <button type="button" data-testid="toolbar-delete-direct" onClick={onDelete}>
      {"delete round"}
    </button>
  ),
}));

import ChatArea from "./ChatArea";

const model: AgentModelConfig = {
  id: "gpt-4o",
  name: "gpt-4o",
  provider: "openai",
  apiBaseUrl: "",
  apiKey: "",
  model: "gpt-4o",
};

const baseProps = {
  conversationId: "c1",
  models: [model],
  modelsLoaded: true,
  selectedModelId: "gpt-4o",
  onModelChange: vi.fn(),
};

beforeAll(() => initTestLanguage("zh-CN"));

beforeEach(() => {
  vi.clearAllMocks();
  hookState.messages = [];
  hookState.isStreaming = false;
  hookState.tasks = [];
  hookState.askUserPending = null;
  navigate.mockClear();
});
afterEach(() => cleanup());

const msg = (over: Partial<ChatMessage> & Pick<ChatMessage, "role" | "content">): ChatMessage => ({
  id: Math.random().toString(36).slice(2),
  conversationId: "c1",
  createtime: 1,
  ...over,
});

describe("聊天主区域 ChatArea", () => {
  it("无会话时展示欢迎界面", () => {
    render(<ChatArea {...baseProps} conversationId="" />);
    expect(screen.getByTestId("welcome-screen")).toBeInTheDocument();
  });

  it("有消息时渲染用户与助手消息组", () => {
    hookState.messages = [msg({ role: "user", content: "问题" }), msg({ role: "assistant", content: "答案" })];
    render(<ChatArea {...baseProps} />);
    expect(screen.getByText("问题")).toBeInTheDocument();
    expect(screen.getByText("答案")).toBeInTheDocument();
    expect(screen.queryByTestId("welcome-screen")).toBeNull();
  });

  it("有可用模型时不展示未配置模型的引导与提示条", () => {
    render(<ChatArea {...baseProps} />);
    expect(screen.getByTestId("welcome-screen")).toBeInTheDocument();
    expect(screen.queryByTestId("no-model-guide")).toBeNull();
    expect(screen.queryByTestId("no-model-hint")).toBeNull();
  });

  describe("模型已加载但无可用模型", () => {
    const noModelProps = { ...baseProps, models: [] };

    it("用引导态替换欢迎界面", () => {
      render(<ChatArea {...noModelProps} />);
      expect(screen.getByTestId("no-model-guide")).toBeInTheDocument();
      expect(screen.queryByTestId("welcome-screen")).toBeNull();
    });

    it("引导态主按钮跳转到模型服务页", () => {
      render(<ChatArea {...noModelProps} />);
      fireEvent.click(screen.getByTestId("no-model-guide-action"));
      expect(navigate).toHaveBeenCalledWith("/agent/provider");
    });

    it("输入区上方的提示条可点击跳转到模型服务页", () => {
      render(<ChatArea {...noModelProps} />);
      expect(screen.getByTestId("no-model-hint")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("no-model-configure"));
      expect(navigate).toHaveBeenCalledWith("/agent/provider");
    });
  });

  describe("手动 /compact 结束后的反馈", () => {
    const emitAfterCompact = (event: ChatStreamEvent) => {
      render(<ChatArea {...baseProps} />);
      fireEvent.click(screen.getByTestId("send-compact"));
      const onEvent = chatMock.sendMessage.mock.calls[0][2] as (event: ChatStreamEvent) => void;
      chatMock.loadMessages.mockClear();
      onEvent(event);
    };

    it("压缩失败时应立即提示原因并载入已保存的错误消息", () => {
      emitAfterCompact({ type: "error", message: "Compact summary was cut off" });
      expect(notifyMock.error).toHaveBeenCalledWith("Compact summary was cut off");
      expect(chatMock.loadMessages).toHaveBeenCalledTimes(1);
    });

    it("用户主动停止压缩时不应弹出错误提示", () => {
      emitAfterCompact({ type: "error", message: "Conversation cancelled", errorCode: "cancelled" });
      expect(notifyMock.error).not.toHaveBeenCalled();
    });

    it("压缩成功时应载入摘要且不提示错误", () => {
      emitAfterCompact({ type: "compact_done", summary: "摘要", originalCount: 2 });
      expect(chatMock.loadMessages).toHaveBeenCalledTimes(1);
      expect(notifyMock.error).not.toHaveBeenCalled();
    });
  });

  it("取消排队消息时应删除尚未被持久化消息接管的附件", async () => {
    hookState.isStreaming = true;
    render(<ChatArea {...baseProps} />);

    fireEvent.click(screen.getByTestId("queue-file"));
    await waitFor(() => expect(repoMock.saveAttachment).toHaveBeenCalledWith("queued.png", expect.any(File)));
    fireEvent.click(await screen.findByTestId("cancel-pending-message"));

    await waitFor(() => expect(repoMock.deleteAttachment).toHaveBeenCalledWith("queued.png"));
  });

  it("切换会话时应删除上个会话尚未提交的排队附件", async () => {
    hookState.isStreaming = true;
    const { rerender } = render(<ChatArea {...baseProps} />);
    fireEvent.click(screen.getByTestId("queue-file"));
    await waitFor(() => expect(repoMock.saveAttachment).toHaveBeenCalledWith("queued.png", expect.any(File)));

    rerender(<ChatArea {...baseProps} conversationId="c2" />);

    await waitFor(() => expect(repoMock.deleteAttachment).toHaveBeenCalledWith("queued.png"));
  });

  it("排队结束后的历史读取失败时应回收尚未交接的附件", async () => {
    hookState.isStreaming = true;
    repoMock.getMessages.mockRejectedValueOnce(new Error("read failed"));
    const { rerender } = render(<ChatArea {...baseProps} />);
    fireEvent.click(screen.getByTestId("queue-file"));
    await waitFor(() => expect(repoMock.saveAttachment).toHaveBeenCalledWith("queued.png", expect.any(File)));

    hookState.isStreaming = false;
    rerender(<ChatArea {...baseProps} />);

    await waitFor(() => expect(repoMock.deleteAttachment).toHaveBeenCalledWith("queued.png"));
  });

  it("删除消息轮次时应同时清空已失去历史依据的会话任务", async () => {
    hookState.messages = [msg({ role: "user", content: "问题" }), msg({ role: "assistant", content: "答案" })];
    render(<ChatArea {...baseProps} />);

    fireEvent.click(screen.getByTestId("toolbar-delete-direct"));

    await waitFor(() => expect(repoMock.saveTasks).toHaveBeenCalledWith("c1", [], undefined, "test-generation", 0));
  });

  it("新的 ask_user 请求应重置上一个请求的已提交状态", () => {
    hookState.askUserPending = { id: "question-1", question: "旧问题", options: ["旧答案"] };
    const { rerender } = render(<ChatArea {...baseProps} />);

    fireEvent.click(screen.getByTestId("ask-option-旧答案"));
    expect(screen.queryByTestId("ask-input")).toBeNull();

    hookState.askUserPending = { id: "question-2", question: "新问题" };
    rerender(<ChatArea {...baseProps} />);

    expect(screen.getByText("新问题")).toBeInTheDocument();
    expect(screen.getByTestId("ask-input")).toBeInTheDocument();
  });
});
