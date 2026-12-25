import { initTestEnv } from "@Tests/utils";
import {
  ExternalAccessConnect,
  bytesToHex,
  computeHandshakeHmac,
  constantTimeEqualHex,
  decryptLongTermKey,
  derivePairingKeys,
  hexToBytes,
  normalizePairingCode,
  randomNonceHex,
  utf8Bytes,
  type ExternalAccessConnectParam,
} from "./external-access-connect";
import { vi, describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { MockMessage } from "@Packages/message/mock_message";
import { Server } from "@Packages/message/server";
import EventEmitter from "@Packages/message/event_emitter";
import { createCipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { CRYPTO, LIMITS } from "../service_worker/external_access/generated/protocol.generated";
import { ExternalAccessConnectClient } from "./client";

initTestEnv();

// sctl Go Crypto.ScriptCat{Ext,Daemon}HMAC 生成的固定互操作向量。
const vector = {
  instanceId: "0123456789abcdef0123456789abcdef",
  sessionKeyHex: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
  nonceD: "aa11111111111111111111111111111111111111111111111111111111111111",
  nonceE: "bb22222222222222222222222222222222222222222222222222222222222222",
  pairingCode: "ABCD-EFGH",
  sessionExtHmac: "044bb6d6f20efdd664e5c86e6c97127e1628784723b119149a93e7d0184ffa5c",
  sessionDaemonHmac: "50bfad50a876b61b357ebfd9702feb1717fe7302acb08fbc87c588bf6d2c762d",
  pairingExtHmac: "dd6e5d75790912cc8d530ac5cd7fef6d56b026ec48baa24d18a05c1f34a4848e",
  pairingDaemonHmac: "f9954343b576e9388ea515635102cf74fb63db503c5a6cf08155ee6aa00fe037",
  legacySessionExtHmac: "e522fd7aaa35892f1bbb76081e79946a8f8142d1c83c1dbc8804fe33dae99359",
};

// ────────────────────────────────────────────────
const CTX = {
  sessionExt: CRYPTO.context.scriptcatSessionExt + vector.instanceId,
  sessionDaemon: CRYPTO.context.scriptcatSessionDaemon + vector.instanceId,
  pairExt: CRYPTO.context.scriptcatPairExt + vector.instanceId,
  pairDaemon: CRYPTO.context.scriptcatPairDaemon + vector.instanceId,
};

// 独立参照实现（node:crypto）——同时充当 daemon 模拟器，钉住线格式与 sctl 互操作
// ────────────────────────────────────────────────

function nodeHmacHex(keyBytes: Uint8Array, context: string, a: string, b: string): string {
  return createHmac("sha256", Buffer.from(keyBytes))
    .update(context + a + b)
    .digest("hex");
}

function nodePairingKeys(code: string): { mac: Buffer; enc: Buffer } {
  const ikm = Buffer.from(normalizePairingCode(code), "utf8");
  const salt = Buffer.from(CRYPTO.context.pairKdfSalt, "utf8");
  const mac = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from(CRYPTO.context.pairKdfInfoMac, "utf8"), 32));
  const enc = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from(CRYPTO.context.pairKdfInfoEnc, "utf8"), 32));
  return { mac, enc };
}

function nodeEncryptKey(encKey: Buffer, plaintext: Buffer): { ciphertext: string; iv: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encKey, iv);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { ciphertext: Buffer.concat([ct, tag]).toString("base64"), iv: iv.toString("base64") };
}

// ────────────────────────────────────────────────
// Mock WebSocket
// ────────────────────────────────────────────────

type WSReadyState = 0 | 1 | 2 | 3;

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState: WSReadyState = MockWebSocket.CONNECTING;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  readonly url: string;
  sentMessages: string[] = [];

  constructor(url: string) {
    this.url = url;
  }

  send(data: string) {
    this.sentMessages.push(data);
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
    setTimeout(() => this.onclose?.(new CloseEvent("close")), 0);
  }

  simulateOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  simulateMessage(data: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
  }

  simulateClose(code = 1000) {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.(new CloseEvent("close", { code }));
  }

  simulateError() {
    this.onerror?.(new Event("error"));
  }

  /** 返回第 index 个已发送信封（解析后） */
  sent(index: number): any {
    return JSON.parse(this.sentMessages[index]);
  }
}

let wsInstances: MockWebSocket[] = [];

function stubWebSocket() {
  vi.stubGlobal(
    "WebSocket",
    Object.assign(
      function (url: string) {
        const ws = new MockWebSocket(url);
        wsInstances.push(ws);
        return ws;
      },
      { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }
    )
  );
}

// ────────────────────────────────────────────────

describe("ExternalAccessConnect", () => {
  // 握手用例走真实 WebCrypto（HKDF/HMAC/AES-GCM），比纯逻辑用例重；在满载并行下会超出 fast
  // 项目默认的 340ms 预算，故为本文件放宽超时（真实互操作向量不宜用 mock 替换）。
  beforeAll(() => vi.setConfig({ testTimeout: 5000 }));

  let externalAccessConnect: ExternalAccessConnect;
  let client: ExternalAccessConnectClient;
  let relay: {
    envelope: ReturnType<typeof vi.fn>;
    established: ReturnType<typeof vi.fn>;
    disconnected: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    wsInstances = [];
    stubWebSocket();

    const ee = new EventEmitter();
    const mockMessage = new MockMessage(ee);
    const server = new Server("offscreen", mockMessage);
    const group = server.group("externalAccessConnect");

    externalAccessConnect = new ExternalAccessConnect(group, mockMessage);
    client = new ExternalAccessConnectClient(mockMessage);
    relay = {
      envelope: vi.fn().mockResolvedValue(undefined),
      established: vi.fn().mockResolvedValue(undefined),
      disconnected: vi.fn().mockResolvedValue(undefined),
    };
    (externalAccessConnect as any).relay = relay;
    externalAccessConnect.init();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function triggerConnect(param: Omit<ExternalAccessConnectParam, "instanceId">): MockWebSocket {
    (externalAccessConnect as unknown as { startSession(params: ExternalAccessConnectParam): void }).startSession({
      ...param,
      instanceId: vector.instanceId,
    });
    return wsInstances[wsInstances.length - 1];
  }

  // SW 经 Group 下发能力声明，与生产路径一致。
  function declareCapabilities() {
    return client.send({ jsonrpc: "2.0", id: "cap", method: "$session.capabilities", params: {} });
  }

  // hello 只在认证完成后才转发给 SW（认证前收到会断开），以此作为握手完成的可观察信号。
  async function expectHelloRelayed(ws: MockWebSocket) {
    ws.simulateMessage({ jsonrpc: "2.0", method: "$session.hello", params: { daemonVersion: "1" } });
    await vi.waitFor(() =>
      expect(relay.envelope).toHaveBeenCalledWith(expect.objectContaining({ method: "$session.hello" }))
    );
  }

  const sessionParam = (key: string): ExternalAccessConnectParam => ({
    url: "ws://127.0.0.1:8643",
    instanceId: vector.instanceId,
    auth: { mode: "session", key },
  });

  it("打开后认证前的 1008 拒绝停止所有自动重连", async () => {
    vi.useFakeTimers();
    const ws = triggerConnect(sessionParam(vector.sessionKeyHex));
    ws.simulateOpen();
    ws.simulateClose(1008);
    expect(relay.disconnected).toHaveBeenCalledWith("refused", "session");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(wsInstances).toHaveLength(1);
  });

  it.each(["session", "pairing"] as const)("%s 身份握手匹配 Go 向量；名称冲突不提交密钥且不重试", async (mode) => {
    vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation((array) => {
      if (!(array instanceof Uint8Array)) throw new Error("Expected nonce bytes");
      array.set(hexToBytes(vector.nonceE));
      return array;
    });
    const auth = mode === "session" ? { mode, key: vector.sessionKeyHex } : { mode, code: vector.pairingCode };
    const ws = triggerConnect({ url: "ws://localhost:8643", auth });
    ws.simulateOpen();
    ws.simulateMessage({
      jsonrpc: "2.0",
      id: "golden",
      method: "$session.authenticate",
      params: { nonceD: vector.nonceD },
    });
    await vi.waitFor(() => expect(ws.sentMessages).toHaveLength(1));
    expect(ws.sent(0).result).toEqual({
      mode,
      nonceE: vector.nonceE,
      hmac: mode === "session" ? vector.sessionExtHmac : vector.pairingExtHmac,
      peer: { kind: "scriptcat", instanceId: vector.instanceId },
    });
    expect(ws.sent(0).result.hmac).not.toBe(vector.legacySessionExtHmac);
    const key =
      mode === "pairing"
        ? nodeEncryptKey(nodePairingKeys(vector.pairingCode).enc, Buffer.from(vector.sessionKeyHex, "hex"))
        : undefined;
    ws.simulateMessage({
      jsonrpc: "2.0",
      method: "$session.authenticated",
      params: { hmac: mode === "session" ? vector.sessionDaemonHmac : vector.pairingDaemonHmac, key },
    });
    await expectHelloRelayed(ws);
    expect(relay.established).not.toHaveBeenCalled();
    await declareCapabilities();
    vi.useFakeTimers();
    ws.simulateMessage({
      jsonrpc: "2.0",
      id: "cap",
      error: { code: -32000, message: "conflict", data: { code: "CONFLICT" } },
    });
    ws.simulateClose();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(relay.disconnected).toHaveBeenCalledWith("name-taken", mode);
    expect(relay.established).not.toHaveBeenCalled();
    expect(wsInstances).toHaveLength(1);
  });

  it.each(["session", "pairing"] as const)("%s 拒绝未绑定实例的旧 daemon MAC", async (mode) => {
    const auth = mode === "session" ? { mode, key: vector.sessionKeyHex } : { mode, code: vector.pairingCode };
    const ws = triggerConnect({ url: "ws://localhost:8643", auth });
    ws.simulateOpen();
    ws.simulateMessage({
      jsonrpc: "2.0",
      id: "legacy",
      method: "$session.authenticate",
      params: { nonceD: vector.nonceD },
    });
    await vi.waitFor(() => expect(ws.sentMessages).toHaveLength(1));
    const macKey = mode === "session" ? hexToBytes(vector.sessionKeyHex) : nodePairingKeys(vector.pairingCode).mac;
    const hmac = nodeHmacHex(
      macKey,
      mode === "session" ? CRYPTO.context.sessionDaemon : CRYPTO.context.pairDaemon,
      ws.sent(0).result.nonceE,
      vector.nonceD
    );
    const key =
      mode === "pairing"
        ? nodeEncryptKey(nodePairingKeys(vector.pairingCode).enc, Buffer.from(vector.sessionKeyHex, "hex"))
        : undefined;
    ws.simulateMessage({ jsonrpc: "2.0", method: "$session.authenticated", params: { hmac, key } });
    await vi.waitFor(() => expect(ws.readyState).toBe(MockWebSocket.CLOSED));
    expect(relay.established).not.toHaveBeenCalled();
  });

  it("按配置原样连接 WebSocket URL，不限定回环地址或 ws 协议", () => {
    const url = "wss://bridge.example.com/external-access?profile=team";
    const ws = triggerConnect({ url, auth: { mode: "session", key: "aa".repeat(32) } });
    expect(ws.url).toBe(url);
  });

  // ────────────────────────────────────────────────
  describe("WebCrypto 握手原语", () => {
    it("computeHandshakeHmac 与 node:crypto 参照实现逐字节一致", async () => {
      const key = randomBytes(32);
      const nonceD = randomBytes(32).toString("hex");
      const nonceE = randomBytes(32).toString("hex");
      const got = await computeHandshakeHmac(new Uint8Array(key), CTX.sessionExt, nonceD, nonceE);
      expect(got).toBe(nodeHmacHex(new Uint8Array(key), CTX.sessionExt, nonceD, nonceE));
    });

    it("derivePairingKeys 的 HKDF 输出与 node:crypto 参照实现一致", async () => {
      const { mac, enc } = await derivePairingKeys("ABCD-2345");
      const ref = nodePairingKeys("ABCD-2345");
      expect(bytesToHex(mac)).toBe(ref.mac.toString("hex"));
      expect(bytesToHex(enc)).toBe(ref.enc.toString("hex"));
      expect(bytesToHex(mac)).not.toBe(bytesToHex(enc)); // info 不同 → 两把密钥不同
    });

    it("decryptLongTermKey 能还原 AES-256-GCM(ct||tag) 加密的长期密钥", async () => {
      const enc = randomBytes(32);
      const k = randomBytes(32);
      const { ciphertext, iv } = nodeEncryptKey(enc, k);
      const got = await decryptLongTermKey(new Uint8Array(enc), iv, ciphertext);
      expect(got).toBe(k.toString("hex"));
    });

    it("normalizePairingCode 去连字符/大写并按 Crockford 映射 O→0、I/L→1", () => {
      expect(normalizePairingCode("abcd-2345")).toBe("ABCD2345");
      expect(normalizePairingCode(" o1l-o0 ")).toBe("01100");
    });

    it("constantTimeEqualHex 对相同/不同/不等长返回正确布尔", () => {
      expect(constantTimeEqualHex("deadbeef", "deadbeef")).toBe(true);
      expect(constantTimeEqualHex("deadbeef", "deadbeff")).toBe(false);
      expect(constantTimeEqualHex("dead", "deadbeef")).toBe(false);
    });

    it("hexToBytes 与 bytesToHex 互逆，randomNonceHex 产生 32 字节小写 hex", () => {
      const bytes = new Uint8Array([0, 15, 16, 255]);
      expect(bytesToHex(bytes)).toBe("000f10ff");
      expect([...hexToBytes("000f10ff")]).toEqual([0, 15, 16, 255]);
      const nonce = randomNonceHex();
      expect(nonce).toMatch(/^[0-9a-f]{64}$/);
      expect(utf8Bytes("a").length).toBe(1);
    });
  });

  // ────────────────────────────────────────────────
  describe("会话握手（已配对，双向 HMAC）", () => {
    it("完成 challenge → response → ok 后握手成功，hello 上抛给 SW", async () => {
      const K = randomBytes(32);
      const ws = triggerConnect(sessionParam(K.toString("hex")));
      ws.simulateOpen();

      const nonceD = randomBytes(32).toString("hex");
      ws.simulateMessage({ jsonrpc: "2.0", id: "c1", method: "$session.authenticate", params: { nonceD } });

      await vi.waitFor(() => expect(ws.sentMessages.length).toBe(1));
      const resp = ws.sent(0);
      expect(resp).toMatchObject({ jsonrpc: "2.0", id: "c1" });
      expect(resp.result.mode).toBe("session");
      expect(resp.result.hmac).toBe(nodeHmacHex(new Uint8Array(K), CTX.sessionExt, nonceD, resp.result.nonceE));

      const okHmac = nodeHmacHex(new Uint8Array(K), CTX.sessionDaemon, resp.result.nonceE, nonceD);
      ws.simulateMessage({ jsonrpc: "2.0", method: "$session.authenticated", params: { hmac: okHmac } });
      await vi.waitFor(() => expect((externalAccessConnect as any).handshakeComplete).toBe(true));

      ws.simulateMessage({
        jsonrpc: "2.0",
        method: "$session.hello",
        params: { daemonVersion: "0.1.0" },
      });
      await vi.waitFor(() => expect(relay.envelope).toHaveBeenCalledTimes(1));
      expect(relay.envelope.mock.calls[0][0].method).toBe("$session.hello");
    });

    it("$session.authenticated 的 daemon HMAC 不匹配时断开连接、不完成握手", async () => {
      const K = randomBytes(32);
      const ws = triggerConnect(sessionParam(K.toString("hex")));
      ws.simulateOpen();
      ws.simulateMessage({
        jsonrpc: "2.0",
        id: "c1",
        method: "$session.authenticate",
        params: { nonceD: randomBytes(32).toString("hex") },
      });
      await vi.waitFor(() => expect(ws.sentMessages.length).toBe(1));

      const closeSpy = vi.spyOn(ws, "close");
      ws.simulateMessage({ jsonrpc: "2.0", method: "$session.authenticated", params: { hmac: "00".repeat(32) } });
      await vi.waitFor(() => expect(closeSpy).toHaveBeenCalled());
      expect((externalAccessConnect as any).handshakeComplete).toBe(false);
    });

    it("握手完成前收到业务消息立即断开", async () => {
      const ws = triggerConnect(sessionParam(randomBytes(32).toString("hex")));
      ws.simulateOpen();
      const closeSpy = vi.spyOn(ws, "close");
      ws.simulateMessage({
        jsonrpc: "2.0",
        id: "r1",
        method: "scripts.list",
        params: { input: {} },
      });
      await vi.waitFor(() => expect(closeSpy).toHaveBeenCalled());
      expect(relay.envelope).not.toHaveBeenCalled();
    });

    it("non JSON-RPC messages are rejected", async () => {
      const ws = triggerConnect(sessionParam(randomBytes(32).toString("hex")));
      ws.simulateOpen();
      const closeSpy = vi.spyOn(ws, "close");
      ws.simulateMessage({ jsonrpc: "1.0", id: "c1", method: "$session.authenticate", params: {} });
      await vi.waitFor(() => expect(closeSpy).toHaveBeenCalled());
    });
  });

  // ────────────────────────────────────────────────
  describe("配对握手（首次配对）", () => {
    it("校验 daemon、解密新长期密钥 K，能力声明接受后上抛 established 并切换为会话模式", async () => {
      const code = "MNBV-3456";
      const { mac, enc } = nodePairingKeys(code);
      const K = randomBytes(32);

      const ws = triggerConnect({ url: "ws://127.0.0.1:8643", auth: { mode: "pairing", code } });
      ws.simulateOpen();

      const nonceD = randomBytes(32).toString("hex");
      ws.simulateMessage({ jsonrpc: "2.0", id: "c1", method: "$session.authenticate", params: { nonceD } });
      await vi.waitFor(() => expect(ws.sentMessages.length).toBe(1));
      const resp = ws.sent(0);
      expect(resp.result.mode).toBe("pairing");
      expect(resp.result.hmac).toBe(nodeHmacHex(new Uint8Array(mac), CTX.pairExt, nonceD, resp.result.nonceE));
      expect(resp.result.code).toBeUndefined();

      const okHmac = nodeHmacHex(new Uint8Array(mac), CTX.pairDaemon, resp.result.nonceE, nonceD);
      const key = nodeEncryptKey(enc, K);
      ws.simulateMessage({ jsonrpc: "2.0", method: "$session.authenticated", params: { hmac: okHmac, key } });

      await expectHelloRelayed(ws);
      await declareCapabilities();
      ws.simulateMessage({ jsonrpc: "2.0", id: "cap", result: {} });
      await vi.waitFor(() => expect(relay.established).toHaveBeenCalledWith(K.toString("hex")));

      // 之后的自动重连用会话模式与新密钥 K，而不是已被消费的配对码。
      vi.useFakeTimers();
      ws.simulateClose();
      await vi.advanceTimersByTimeAsync(2000);
      vi.useRealTimers();
      const next = wsInstances[1];
      next.simulateOpen();
      const nextNonceD = randomBytes(32).toString("hex");
      next.simulateMessage({
        jsonrpc: "2.0",
        id: "c2",
        method: "$session.authenticate",
        params: { nonceD: nextNonceD },
      });
      await vi.waitFor(() => expect(next.sentMessages.length).toBe(1));
      const nextResp = next.sent(0);
      expect(nextResp.result.mode).toBe("session");
      expect(nextResp.result.hmac).toBe(
        nodeHmacHex(new Uint8Array(K), CTX.sessionExt, nextNonceD, nextResp.result.nonceE)
      );
    });

    it("配对 $session.authenticated 缺少 key 时断开、不上抛 established", async () => {
      const code = "MNBV-3456";
      const { mac } = nodePairingKeys(code);
      const ws = triggerConnect({ url: "ws://127.0.0.1:8643", auth: { mode: "pairing", code } });
      ws.simulateOpen();
      const nonceD = randomBytes(32).toString("hex");
      ws.simulateMessage({ jsonrpc: "2.0", id: "c1", method: "$session.authenticate", params: { nonceD } });
      await vi.waitFor(() => expect(ws.sentMessages.length).toBe(1));
      const resp = ws.sent(0);
      const okHmac = nodeHmacHex(new Uint8Array(mac), CTX.pairDaemon, resp.result.nonceE, nonceD);

      const closeSpy = vi.spyOn(ws, "close");
      ws.simulateMessage({ jsonrpc: "2.0", method: "$session.authenticated", params: { hmac: okHmac } });
      await vi.waitFor(() => expect(closeSpy).toHaveBeenCalled());
      expect(relay.established).not.toHaveBeenCalled();
    });
  });

  // ────────────────────────────────────────────────
  describe("握手后信封路由与心跳", () => {
    async function completeSessionHandshake(
      K = randomBytes(32),
      ws = triggerConnect(sessionParam(K.toString("hex")))
    ): Promise<MockWebSocket> {
      ws.simulateOpen();
      const nonceD = randomBytes(32).toString("hex");
      ws.simulateMessage({ jsonrpc: "2.0", id: "c1", method: "$session.authenticate", params: { nonceD } });
      await vi.waitFor(() => expect(ws.sentMessages.length).toBe(1));
      const resp = ws.sent(0);
      const okHmac = nodeHmacHex(new Uint8Array(K), CTX.sessionDaemon, resp.result.nonceE, nonceD);
      ws.simulateMessage({ jsonrpc: "2.0", method: "$session.authenticated", params: { hmac: okHmac } });
      await vi.waitFor(() => expect((externalAccessConnect as any).handshakeComplete).toBe(true));
      return ws;
    }

    it("能力声明前不重置退避，接受后普通关闭从 2 秒重试", async () => {
      vi.useFakeTimers();
      const key = randomBytes(32);
      triggerConnect(sessionParam(key.toString("hex"))).simulateClose();
      await vi.advanceTimersByTimeAsync(2000);
      const beforeCapabilities = await completeSessionHandshake(key, wsInstances[1]);
      beforeCapabilities.simulateClose();
      await vi.advanceTimersByTimeAsync(3999);
      expect(wsInstances).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      const ws = await completeSessionHandshake(key, wsInstances[2]);
      await declareCapabilities();
      ws.simulateMessage({ jsonrpc: "2.0", id: "cap", result: {} });
      await vi.advanceTimersByTimeAsync(0);
      expect(relay.established).toHaveBeenCalledWith(undefined);
      ws.simulateClose(1008);
      await vi.advanceTimersByTimeAsync(1999);
      expect(wsInstances).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(wsInstances).toHaveLength(4);
      expect(relay.disconnected).toHaveBeenCalledWith(undefined, "session");
    });

    it("认证后能力声明迟迟不答复也会超时关闭", async () => {
      vi.useFakeTimers();
      const ws = await completeSessionHandshake();
      await declareCapabilities();
      await vi.advanceTimersByTimeAsync(LIMITS.authTimeoutMs + 1);
      expect(ws.readyState).toBe(MockWebSocket.CLOSED);
      expect(relay.established).not.toHaveBeenCalled();
    });

    it("业务请求和 $/cancelRequest 转发给 SW", async () => {
      const ws = await completeSessionHandshake();
      ws.simulateMessage({
        jsonrpc: "2.0",
        id: "r1",
        method: "scripts.list",
        params: { input: {} },
      });
      ws.simulateMessage({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: "r2" } });
      await vi.waitFor(() => expect(relay.envelope).toHaveBeenCalledTimes(2));
      expect(relay.envelope.mock.calls.map((c) => c[0].method)).toEqual(["scripts.list", "$/cancelRequest"]);
    });

    it("收到 ping 回复 pong，不转发给 SW", async () => {
      const ws = await completeSessionHandshake();
      ws.simulateMessage({ jsonrpc: "2.0", id: "pg1", method: "$session.ping", params: {} });
      await vi.waitFor(() => expect(ws.sentMessages.length).toBe(2));
      expect(ws.sent(1)).toEqual({ jsonrpc: "2.0", id: "pg1", result: {} });
      expect(relay.envelope).not.toHaveBeenCalled();
    });

    it("未知类型忽略且不断开、不转发", async () => {
      const ws = await completeSessionHandshake();
      const closeSpy = vi.spyOn(ws, "close");
      ws.simulateMessage({ jsonrpc: "2.0", method: "$session.unexpected", params: {} });
      await Promise.resolve();
      expect(closeSpy).not.toHaveBeenCalled();
      expect(relay.envelope).not.toHaveBeenCalled();
    });

    it("SW 下发的出站信封在握手后写入 socket", async () => {
      const ws = await completeSessionHandshake();
      (externalAccessConnect as any).sendEnvelope({
        jsonrpc: "2.0",
        id: "r1",
        result: { ok: true },
      });
      expect(ws.sent(1)).toMatchObject({ jsonrpc: "2.0", id: "r1", result: { ok: true } });
    });

    it("握手完成前的出站信封被丢弃", () => {
      const ws = triggerConnect(sessionParam(randomBytes(32).toString("hex")));
      ws.simulateOpen();
      (externalAccessConnect as any).sendEnvelope({ jsonrpc: "2.0", id: "r1", result: {} });
      expect(ws.sentMessages.length).toBe(0);
    });
  });

  // ────────────────────────────────────────────────
  describe("连接/握手超时与自动重连", () => {
    it("30 秒内未连接成功应关闭 WebSocket", () => {
      vi.useFakeTimers();
      const ws = triggerConnect(sessionParam("aa".repeat(32)));
      const closeSpy = vi.spyOn(ws, "close");
      vi.advanceTimersByTime(30_000);
      expect(closeSpy).toHaveBeenCalled();
    });

    it("打开后 authTimeoutMs 内未完成握手应关闭 WebSocket", () => {
      vi.useFakeTimers();
      const ws = triggerConnect(sessionParam("aa".repeat(32)));
      ws.simulateOpen();
      const closeSpy = vi.spyOn(ws, "close");
      vi.advanceTimersByTime(LIMITS.authTimeoutMs);
      expect(closeSpy).toHaveBeenCalled();
    });

    it("连接关闭后上抛 disconnected 并按退避自动重连", () => {
      vi.useFakeTimers();
      const ws = triggerConnect(sessionParam("aa".repeat(32)));
      ws.simulateClose();
      expect(relay.disconnected).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(2000);
      expect(wsInstances).toHaveLength(2);
    });

    it("disconnect 指令后不再重连", () => {
      vi.useFakeTimers();
      const ws = triggerConnect(sessionParam("aa".repeat(32)));
      (externalAccessConnect as any).currentParams = null;
      (externalAccessConnect as any).dispose();
      ws.simulateClose();
      vi.advanceTimersByTime(30_000);
      expect(wsInstances).toHaveLength(1);
    });

    it("重连延迟按 2 倍递增并限制在 30 秒", () => {
      vi.useFakeTimers();
      const ws1 = triggerConnect(sessionParam("aa".repeat(32)));
      ws1.simulateClose();
      vi.advanceTimersByTime(2000);
      expect(wsInstances).toHaveLength(2);

      wsInstances[1].simulateClose();
      vi.advanceTimersByTime(3999);
      expect(wsInstances).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(wsInstances).toHaveLength(3);

      wsInstances[2].simulateClose();
      vi.advanceTimersByTime(8000);
      wsInstances[3].simulateClose();
      vi.advanceTimersByTime(16_000);
      wsInstances[4].simulateClose();
      vi.advanceTimersByTime(30_000);
      wsInstances[5].simulateClose();
      vi.advanceTimersByTime(30_000);
      expect(wsInstances).toHaveLength(7);

      wsInstances[6].simulateClose();
      vi.advanceTimersByTime(29_999);
      expect(wsInstances).toHaveLength(7);
      vi.advanceTimersByTime(1);
      expect(wsInstances).toHaveLength(8);
    });

    it("error + close 不触发双重重连", () => {
      vi.useFakeTimers();
      const ws = triggerConnect(sessionParam("aa".repeat(32)));
      ws.simulateError();
      ws.simulateClose();
      vi.advanceTimersByTime(2000);
      expect(wsInstances).toHaveLength(2);
    });
  });

  // ────────────────────────────────────────────────
  describe("Epoch 机制", () => {
    it("新连接使旧连接的消息失效", async () => {
      const ws1 = triggerConnect(sessionParam("aa".repeat(32)));
      ws1.simulateOpen();
      const ws2 = triggerConnect(sessionParam("bb".repeat(32)));
      ws2.simulateOpen();

      // 旧连接收到 challenge 不应产生响应
      ws1.simulateMessage({
        jsonrpc: "2.0",
        id: "c1",
        method: "$session.authenticate",
        params: { nonceD: randomBytes(32).toString("hex") },
      });
      await Promise.resolve();
      expect(ws1.sentMessages.length).toBe(0);
    });

    it("新连接关闭旧 WebSocket 并清除其事件监听", () => {
      const ws1 = triggerConnect(sessionParam("aa".repeat(32)));
      ws1.simulateOpen();
      const closeSpy = vi.spyOn(ws1, "close");
      triggerConnect(sessionParam("bb".repeat(32)));
      expect(closeSpy).toHaveBeenCalled();
      expect(ws1.onmessage).toBeNull();
    });
  });
});
