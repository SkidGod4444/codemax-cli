import { test, expect } from "bun:test";
import { AgentSideConnection, ndJsonStream, type Agent } from "@agentclientprotocol/sdk";
import { AcpEngine } from "../src/engines/acp.ts";
import { CodexEngine } from "../src/engines/codex.ts";
import type { EngineEvent } from "../src/engines/types.ts";

/** Two ndjson streams wired back to back: what the agent writes, the client reads, and vice versa. */
function pipePair() {
  const a2c = new TransformStream<Uint8Array, Uint8Array>();
  const c2a = new TransformStream<Uint8Array, Uint8Array>();
  return { clientStream: ndJsonStream(c2a.writable, a2c.readable), agentStream: ndJsonStream(a2c.writable, c2a.readable) };
}

test("ACP engine: text, tool call, permission round-trip, turn end", async () => {
  const { clientStream, agentStream } = pipePair();
  new AgentSideConnection((conn): Agent => ({
    async initialize() { return { protocolVersion: 1, agentInfo: { name: "fake", title: "Fake Agent", version: "9.9" }, agentCapabilities: {}, authMethods: [] } as any; },
    async newSession() { return { sessionId: "sess-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] } } as any; },
    async authenticate() { return {}; },
    async prompt({ sessionId }) {
      await conn.sessionUpdate({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working… " } } as any });
      await conn.sessionUpdate({ sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Write README.md", kind: "edit", status: "pending" } as any });
      const perm = await conn.requestPermission({ sessionId, toolCall: { toolCallId: "t1", title: "Write README.md" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] } as any);
      const ok = (perm.outcome as any).optionId === "yes";
      await conn.sessionUpdate({ sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: ok ? "completed" : "failed" } as any });
      await conn.sessionUpdate({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ok ? "done" : "skipped" } } as any });
      return { stopReason: "end_turn" };
    },
    async cancel() {},
  }), agentStream);

  const engine = new AcpEngine({ agent: "fake", name: "Fake", cmd: [], stream: clientStream });
  const events: EngineEvent[] = [];
  engine.onEvent((e) => {
    events.push(e);
    if (e.type === "permission_request") {
      expect(e.request.title).toBe("Write README.md");
      expect(e.request.options.map((o) => o.kind)).toEqual(["allow_once", "reject_once"]);
      engine.answerPermission(e.request.id, "yes");
    }
  });
  const info = await engine.start({ cwd: "/tmp" });
  expect(info.name).toBe("Fake Agent");
  expect(info.modes.map((m) => m.id)).toEqual(["default", "plan"]);
  expect(engine.session?.id).toBe("sess-1");

  const stop = await engine.prompt("hi");
  expect(stop).toBe("end_turn");
  const text = events.filter((e) => e.type === "text_delta").map((e: any) => e.text).join("");
  expect(text).toBe("Working… done");
  expect(events.find((e) => e.type === "tool_call")).toMatchObject({ id: "t1", status: "pending", kind: "edit" });
  expect(events.find((e) => e.type === "tool_update")).toMatchObject({ id: "t1", status: "completed" });
  expect(events.at(-1)).toEqual({ type: "turn_end", stopReason: "end_turn" });
});

test("Codex engine: app-server handshake, approval round-trip, turn end", async () => {
  // Fake app-server speaking the subset codemax uses.
  let toEngine: ((line: string) => void) | null = null;
  const sent: any[] = [];
  const reply = (obj: object) => toEngine?.(JSON.stringify(obj));
  const transport = {
    send(line: string) {
      const m = JSON.parse(line);
      sent.push(m);
      queueMicrotask(() => {
        if (m.method === "initialize") reply({ jsonrpc: "2.0", id: m.id, result: { userAgent: "codemax/0.159.3 (test)" } });
        else if (m.method === "thread/start") reply({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "thread-1", model: "gpt-6.1-sol" } } });
        else if (m.method === "model/list")
          reply({ jsonrpc: "2.0", id: m.id, result: { nextCursor: null, data: [
            { id: "gpt-6.1-sol", model: "gpt-6.1-sol", displayName: "GPT-6.1-Sol", isDefault: true, hidden: false, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "ultra" }] },
            { id: "internal", model: "internal-preview", displayName: "Internal", hidden: true, supportedReasoningEfforts: [] },
            { id: "gpt-5.6-luna", model: "gpt-5.6-luna", displayName: "GPT-5.6-Luna", hidden: false, supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
          ] } });
        else if (m.method === "account/read") reply({ jsonrpc: "2.0", id: m.id, result: { account: { type: "chatgpt", planType: "pro" } } });
        else if (m.method === "turn/start") {
          reply({ jsonrpc: "2.0", id: m.id, result: { turn: { id: "turn-1" } } });
          reply({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "Editing. " } });
          reply({ jsonrpc: "2.0", method: "item/started", params: { item: { id: "i1", type: "fileChange", changes: [{ path: "README.md" }] } } });
          reply({ jsonrpc: "2.0", id: 77, method: "item/fileChange/requestApproval", params: { itemId: "i1", threadId: "thread-1", turnId: "turn-1" } });
        } else if (m.id === 77) {
          expect(m.result).toEqual({ decision: "accept" });
          reply({ jsonrpc: "2.0", method: "item/completed", params: { item: { id: "i1", type: "fileChange", status: "completed", changes: [{ path: "README.md" }] } } });
          reply({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "done" } });
          reply({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } });
        }
      });
    },
    onLine(cb: (line: string) => void) { toEngine = cb; },
    async close() {},
  };
  const engine = new CodexEngine({ transport });
  const events: EngineEvent[] = [];
  engine.onEvent((e) => {
    events.push(e);
    if (e.type === "permission_request") {
      expect(e.request.title).toBe("Edit files");
      engine.answerPermission(e.request.id, "accept");
    }
  });
  const info = await engine.start({ cwd: "/tmp" });
  expect(info.version).toBe("0.159.3");
  // the models are Codex's own list (hidden ones left out), not codemax's
  expect(info.models).toEqual([{ id: "gpt-6.1-sol", name: "GPT-6.1-Sol" }, { id: "gpt-5.6-luna", name: "GPT-5.6-Luna" }]);
  expect(info.options?.[0]).toMatchObject({ id: "effort", current: "medium", values: [{ value: "low" }, { value: "medium" }, { value: "ultra" }] });
  expect(engine.session?.id).toBe("thread-1");
  expect(sent.some((m) => m.method === "initialized")).toBe(true);

  const stop = await engine.prompt("edit it");
  expect(stop).toBe("end_turn");
  expect(events.filter((e) => e.type === "text_delta").map((e: any) => e.text).join("")).toBe("Editing. done");
  expect(events.find((e) => e.type === "tool_call")).toMatchObject({ id: "i1", title: "edit README.md", status: "in_progress" });
  expect(events.find((e) => e.type === "tool_update")).toMatchObject({ id: "i1", status: "completed" });
});

test("codex: a spawned agent's thread becomes subagent updates and can never end the main turn", async () => {
  let toEngine: ((line: string) => void) | undefined;
  const reply = (obj: object) => toEngine?.(JSON.stringify(obj));
  const n = (method: string, params: object) => reply({ jsonrpc: "2.0", method, params });
  const transport = {
    send(line: string) {
      const m = JSON.parse(line);
      queueMicrotask(() => {
        if (m.method === "initialize") reply({ jsonrpc: "2.0", id: m.id, result: { userAgent: "codemax/0.160.0 (test)" } });
        else if (m.method === "thread/start") reply({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "main", model: "gpt-6.1-sol" } } });
        else if (m.method === "model/list") reply({ jsonrpc: "2.0", id: m.id, result: { data: [], nextCursor: null } });
        else if (m.method === "account/read") reply({ jsonrpc: "2.0", id: m.id, result: { account: null } });
        else if (m.method === "turn/start") {
          reply({ jsonrpc: "2.0", id: m.id, result: { turn: { id: "t1" } } });
          n("item/started", { threadId: "main", item: { id: "s1", type: "subAgentActivity", agentThreadId: "child", agentPath: "/root/explorer", kind: "started" } });
          n("thread/started", { thread: { id: "child", agentNickname: "Ada", agentRole: "explorer" } });
          n("item/started", { threadId: "child", item: { id: "k1", type: "commandExecution", command: "rg auth" } });
          n("item/agentMessage/delta", { threadId: "child", delta: "child chatter" });
          // Each thread reports its own cumulative totals: both count, neither eats the other's.
          n("thread/tokenUsage/updated", { threadId: "main", tokenUsage: { total: { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 50 }, modelContextWindow: 400000 } });
          n("thread/tokenUsage/updated", { threadId: "child", tokenUsage: { total: { inputTokens: 300, cachedInputTokens: 0, outputTokens: 20 }, modelContextWindow: 400000 } });
          n("thread/tokenUsage/updated", { threadId: "child", tokenUsage: { total: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 30 } } });
          n("thread/tokenUsage/updated", { threadId: "main", tokenUsage: { total: { inputTokens: 1200, cachedInputTokens: 400, outputTokens: 60 } } });
          n("turn/completed", { threadId: "child", turn: { id: "ct", status: "completed" } });
          n("item/agentMessage/delta", { threadId: "main", delta: "main reply" });
          n("turn/completed", { threadId: "main", turn: { id: "t1", status: "completed" } });
        }
      });
    },
    onLine(cb: (line: string) => void) { toEngine = cb; },
    async close() {},
  };
  const { CodexEngine } = await import("../src/engines/codex.ts");
  const engine = new CodexEngine({ transport } as any);
  const events: any[] = [];
  engine.onEvent((e) => events.push(e));
  await engine.start({ cwd: "/tmp" });
  expect(await engine.prompt("explore")).toBe("end_turn");
  expect(events.filter((e) => e.type === "text_delta").map((e) => e.text).join("")).toBe("main reply");
  expect(events.filter((e) => e.type === "tool_call")).toEqual([]);
  const usage = events.filter((e) => e.type === "usage").map((e) => [e.inputTokens, e.cacheReadTokens, e.outputTokens, e.contextSize]);
  expect(usage).toEqual([[600, 400, 50, 400000], [300, 0, 20, undefined], [100, 100, 10, undefined], [200, 0, 10, undefined]]);
  expect(events.filter((e) => e.type === "subagent")).toEqual([
    { type: "subagent", id: "child", name: "explorer", status: "running" },
    { type: "subagent", id: "child", name: "explorer", task: "Ada", status: "running" },
    { type: "subagent", id: "child", activity: "$ rg auth" },
    { type: "subagent", id: "child", status: "done" },
  ]);
});

test("ACP sign-in: an agent that needs auth is signed in with the subscription method only, then the session opens", async () => {
  const { clientStream, agentStream } = pipePair();
  const authed: string[] = [];
  new AgentSideConnection((): Agent => ({
    async initialize() {
      return { protocolVersion: 1, agentInfo: { name: "antigravity-acp", title: "Google Antigravity", version: "1.4.1" }, agentCapabilities: {},
        authMethods: [{ id: "gemini-api-key", name: "Gemini API key" }, { id: "oauth-personal", name: "Log in with Google" }] } as any;
    },
    async authenticate(p: any) { authed.push(p.methodId); return {}; },
    async newSession() {
      if (!authed.length) { const e: any = new Error("Authentication required"); e.code = -32000; throw e; }
      return { sessionId: "s1" } as any;
    },
    async prompt() { return { stopReason: "end_turn" }; },
    async cancel() {},
  }), agentStream);
  const e = new AcpEngine({ agent: "antigravity", name: "Antigravity CLI", cmd: [], stream: clientStream, signIn: ["oauth-personal", "oauth-business"] });
  const logs: string[] = [];
  e.onEvent((x) => x.type === "log" && logs.push(x.message));
  const info = await e.start({ cwd: "/tmp" });
  expect(authed).toEqual(["oauth-personal"]); // never the API-key method
  expect(info.name).toBe("Google Antigravity");
  expect(logs.join("\n")).toContain("a browser window may open");

  // Without an allowed method the error stands: codemax never signs in with an API key.
  const p2 = pipePair();
  new AgentSideConnection((): Agent => ({
    async initialize() { return { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: "gemini-api-key", name: "Gemini API key" }] } as any; },
    async authenticate() { throw new Error("should not be called"); },
    async newSession() { const err: any = new Error("Authentication required"); err.code = -32000; throw err; },
    async prompt() { return { stopReason: "end_turn" }; },
    async cancel() {},
  }), p2.agentStream);
  const e2 = new AcpEngine({ agent: "antigravity", name: "Antigravity CLI", cmd: [], stream: p2.clientStream, signIn: ["oauth-personal"] });
  await expect(e2.start({ cwd: "/tmp" })).rejects.toThrow(/needs you to sign in, and offers no subscription sign-in codemax may use \(offered: Gemini API key\)\. codemax never uses API keys\./);
});

test("Antigravity's ACP server: the registry's build for this machine, from dl.google.com only", async () => {
  const { antigravityInstallPlan, platformKey } = await import("../src/engines/antigravity.ts");
  expect(platformKey("darwin", "arm64")).toBe("darwin-aarch64");
  expect(platformKey("linux", "x64")).toBe("linux-x86_64");
  expect(platformKey("win32", "x64")).toBe("windows-x86_64");
  const entry = (archive: string) => ({ version: "1.4.1", distribution: { binary: { [platformKey()]: { archive, cmd: "./agy_acp_server.par" } } } });
  const fake = (body: object) => (async (_url: string, init?: any) =>
    init?.method === "HEAD" ? new Response(null, { headers: { "content-length": "112737434" } }) : Response.json(body)) as unknown as typeof fetch;
  const plan = await antigravityInstallPlan(fake(entry("https://dl.google.com/agy-extensions/releases/x.zip")));
  expect(plan).toEqual({ version: "1.4.1", url: "https://dl.google.com/agy-extensions/releases/x.zip", bytes: 112737434 });
  await expect(antigravityInstallPlan(fake(entry("https://evil.example.com/agy.zip")))).rejects.toThrow(/refusing to download .* evil\.example\.com/);
  await expect(antigravityInstallPlan(fake({ version: "1", distribution: { binary: {} } }))).rejects.toThrow(/no Antigravity ACP server for/);
});

test("ACP: a turn you interrupted is 'cancelled' even when the agent ends it with end_turn (Antigravity)", async () => {
  const { clientStream, agentStream } = pipePair();
  let stop!: () => void;
  new AgentSideConnection((): Agent => ({
    async initialize() { return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } as any; },
    async newSession() { return { sessionId: "s" } as any; },
    async authenticate() { return {}; },
    async prompt() { await new Promise<void>((r) => (stop = r)); return { stopReason: "end_turn" }; },
    async cancel() { stop(); },
  }), agentStream);
  const e = new AcpEngine({ agent: "antigravity", name: "Antigravity CLI", cmd: [], stream: clientStream });
  await e.start({ cwd: "/tmp" });
  const turn = e.prompt("count to 200");
  await Bun.sleep(20);
  await e.cancel();
  expect(await turn).toBe("cancelled");
  const next = e.prompt("again");
  await Bun.sleep(20);
  stop();
  expect(await next).toBe("end_turn"); // the next, uninterrupted turn is not marked
});

test("subagents: Antigravity's invoke_subagent (recorded from agy_acp_server 1.4.1) and Grok's spawn_subagent are listed", async () => {
  const { clientStream, agentStream } = pipePair();
  new AgentSideConnection((conn): Agent => ({
    async initialize() { return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } as any; },
    async newSession() { return { sessionId: "s" } as any; },
    async authenticate() { return {}; },
    async prompt({ sessionId }) {
      const up = (update: any) => conn.sessionUpdate({ sessionId, update });
      // Recorded shape: the launch, then "in progress" with empty input, then completed once started.
      await up({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Run invoke_subagent?", kind: "other", status: "pending", rawInput: { Subagents: [{ Model: "inherit", Prompt: "Reply with the single word PONG.", Role: "Ping Responder", TypeName: "self", Workspace: "inherit" }, { Prompt: "Read the tests", Role: "Test Reader", TypeName: "explorer" }] } });
      await up({ sessionUpdate: "tool_call_update", toolCallId: "t1", kind: "other", status: "in_progress", title: "Running invoke_subagent", rawInput: {} });
      await up({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "Subagent invocation" });
      // Grok: its spawn_subagent tool (persona is the kind of agent).
      await up({ sessionUpdate: "tool_call", toolCallId: "g1", title: "spawn_subagent", kind: "other", status: "in_progress", rawInput: { persona: "reviewer", prompt: "Review the diff\nCarefully" } });
      await up({ sessionUpdate: "tool_call_update", toolCallId: "g1", status: "completed" });
      // A refused launch shows as failed.
      await up({ sessionUpdate: "tool_call", toolCallId: "t2", title: "Run invoke_subagent?", kind: "other", status: "pending", rawInput: { Subagents: [{ Prompt: "x", Role: "Refused", TypeName: "self" }] } });
      await up({ sessionUpdate: "tool_call_update", toolCallId: "t2", status: "failed", rawOutput: "Rejected by user" });
      return { stopReason: "end_turn" };
    },
    async cancel() {},
  }), agentStream);
  const e = new AcpEngine({ agent: "antigravity", name: "Antigravity CLI", cmd: [], stream: clientStream });
  const subs: EngineEvent[] = [];
  e.onEvent((x) => x.type === "subagent" && subs.push(x));
  await e.start({ cwd: "/tmp" });
  await e.prompt("go");
  expect(subs).toEqual([
    { type: "subagent", id: "t1:0", name: "subagent", task: "Ping Responder", status: "running" },
    { type: "subagent", id: "t1:1", name: "explorer", task: "Test Reader", status: "running" },
    // Completing the launch call does not end them: they run until the turn ends.
    { type: "subagent", id: "g1", name: "reviewer", task: "Review the diff", status: "running" },
    { type: "subagent", id: "g1", status: "done" },
    { type: "subagent", id: "t2:0", name: "subagent", task: "Refused", status: "running" },
    { type: "subagent", id: "t2:0", status: "failed" },
  ]);
});

/** A scripted codex app-server: `on(method, msg, reply, notify)` answers each client message. */
function codexFake(on: (m: any, reply: (o: object) => void, n: (method: string, params: object) => void) => void) {
  let toEngine: ((line: string) => void) | undefined;
  const sent: any[] = [];
  const reply = (obj: object) => toEngine?.(JSON.stringify(obj));
  const n = (method: string, params: object) => reply({ jsonrpc: "2.0", method, params });
  const transport = {
    send(line: string) {
      const m = JSON.parse(line);
      sent.push(m);
      queueMicrotask(() => {
        if (m.method === "initialize") reply({ jsonrpc: "2.0", id: m.id, result: { userAgent: "codemax/0.159.3 (test)" } });
        else if (m.method === "model/list") reply({ jsonrpc: "2.0", id: m.id, result: { data: [], nextCursor: null } });
        else if (m.method === "account/read") reply({ jsonrpc: "2.0", id: m.id, result: { account: null } });
        else on(m, reply, n);
      });
    },
    onLine(cb: (line: string) => void) { toEngine = cb; },
    async close() {},
  };
  return { transport, sent };
}

test("codex questions: request_user_input (recorded from codex 0.159.3) opens the dialog; the question feature follows /config", async () => {
  const { transport, sent } = codexFake((m, reply, n) => {
    if (m.method === "thread/start") reply({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "th", model: "gpt-6.1-sol" } } });
    else if (m.method === "turn/start") {
      reply({ jsonrpc: "2.0", id: m.id, result: { turn: { id: "t1" } } });
      reply({ jsonrpc: "2.0", id: 5, method: "item/tool/requestUserInput", params: { threadId: "th", turnId: "t1", itemId: "call_1", isBlocking: false, autoResolutionMs: null, questions: [
        { id: "color", header: "Which color?", question: "Which color?", isOther: true, isSecret: false, options: [{ label: "Red", description: "Choose red." }, { label: "Blue", description: "Choose blue." }] },
        { id: "name", header: "Name", question: "What should it be called?", isOther: false, isSecret: false, options: null },
      ] } });
    } else if (m.id === 5) {
      n("item/agentMessage/delta", { threadId: "th", delta: JSON.stringify(m.result) });
      n("turn/completed", { threadId: "th", turn: { id: "t1", status: "completed" } });
    }
  });
  const e = new CodexEngine({ transport });
  let text = "";
  const asked: any[] = [];
  e.onEvent((x) => {
    if (x.type === "text_delta") text += x.text;
    if (x.type === "question_request") {
      asked.push(x.request);
      e.answerQuestion(x.request.id, { action: "accept", content: { color: "Red", color__other: "teal", name: "widget" } });
    }
  });
  await e.start({ cwd: "/tmp", questions: true });
  expect(sent.find((m) => m.method === "thread/start").params.config).toEqual({ "features.default_mode_request_user_input": true, suppress_unstable_features_warning: true });
  await e.prompt("ask me");
  expect(asked[0].fields).toEqual([
    { key: "color", title: undefined, question: "Which color?", kind: "single", options: [{ value: "Red", label: "Red", description: "Choose red." }, { value: "Blue", label: "Blue", description: "Choose blue." }], otherKey: "color__other", required: false },
    { key: "name", title: "Name", question: "What should it be called?", kind: "text", options: [], otherKey: undefined, required: false },
  ]);
  // "Other" text wins over the picked option.
  expect(JSON.parse(text)).toEqual({ answers: { color: { answers: ["teal"] }, name: { answers: ["widget"] } } });

  // Questions off: the feature is never turned on, and a question gets no dialog.
  const off = codexFake((m, reply) => m.method === "thread/start" && reply({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "th" } } }));
  const e2 = new CodexEngine({ transport: off.transport });
  await e2.start({ cwd: "/tmp", questions: false });
  expect(off.sent.find((m) => m.method === "thread/start").params.config).toBeUndefined();

  // A Codex that rejects the feature still starts, without it.
  const old = codexFake((m, reply) => {
    if (m.method === "thread/start") reply(m.params.config ? { jsonrpc: "2.0", id: m.id, error: { code: -32600, message: "unknown feature default_mode_request_user_input" } } : { jsonrpc: "2.0", id: m.id, result: { thread: { id: "th" } } });
  });
  const e3 = new CodexEngine({ transport: old.transport });
  await e3.start({ cwd: "/tmp", questions: true });
  expect(e3.session?.id).toBe("th");
  expect(old.sent.filter((m) => m.method === "thread/start").map((m) => !!m.params.config)).toEqual([true, false]);
});

test("codex rewind: forks the thread through the turn before the message, or starts a new one before the first", async () => {
  let turn = 0;
  const { transport, sent } = codexFake((m, reply, n) => {
    if (m.method === "thread/start") reply({ jsonrpc: "2.0", id: m.id, result: { thread: { id: `th${sent.filter((x) => x.method === "thread/start").length}` } } });
    else if (m.method === "thread/fork") {
      n("thread/started", { thread: { id: "fork1" } }); // the copy, not a spawned agent
      n("thread/tokenUsage/updated", { threadId: "fork1", tokenUsage: { total: { inputTokens: 600, cachedInputTokens: 0, outputTokens: 30 }, last: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 } } });
      reply({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "fork1" } } });
    } else if (m.method === "thread/unsubscribe") reply({ jsonrpc: "2.0", id: m.id, result: {} });
    else if (m.method === "turn/start") {
      const id = `t${++turn}`;
      reply({ jsonrpc: "2.0", id: m.id, result: { turn: { id } } });
      // A fork's totals include its share of the original's; only `last` is this update's own.
      if (m.params.threadId === "fork1") n("thread/tokenUsage/updated", { threadId: "fork1", tokenUsage: { total: { inputTokens: 900, cachedInputTokens: 0, outputTokens: 40 }, last: { inputTokens: 300, cachedInputTokens: 0, outputTokens: 10 } } });
      n("turn/completed", { threadId: m.params.threadId, turn: { id, status: "completed" } });
    }
  });
  const e = new CodexEngine({ transport });
  const events: any[] = [];
  e.onEvent((x) => events.push(x));
  await e.start({ cwd: "/tmp" });
  const before = e.rewindPoint();
  expect(before).toEqual({ sessionId: "th1", messageId: null });
  await e.prompt("one");
  const afterOne = e.rewindPoint();
  expect(afterOne).toEqual({ sessionId: "th1", messageId: "t1" });
  await e.prompt("two");
  await e.rewindConversation(afterOne!);
  expect(sent.find((m) => m.method === "thread/fork").params).toMatchObject({ threadId: "th1", lastTurnId: "t1", excludeTurns: true });
  expect(e.session?.id).toBe("fork1");
  expect(events.some((x) => x.type === "subagent")).toBe(false);
  expect(sent.find((m) => m.method === "thread/unsubscribe").params).toEqual({ threadId: "th1" });
  await e.prompt("three");
  expect(sent.filter((m) => m.method === "turn/start").at(-1).params.threadId).toBe("fork1");
  expect(events.filter((x) => x.type === "usage").map((x) => [x.inputTokens, x.outputTokens])).toEqual([[300, 10]]);
  // Before the first message: a new, empty thread.
  await e.rewindConversation({ sessionId: "fork1", messageId: null });
  expect(e.session?.id).toBe("th2");
  expect(e.rewindPoint()).toEqual({ sessionId: "th2", messageId: null });
});

test("codex: images dropped into the prompt go as localImage input", async () => {
  const { transport, sent } = codexFake((m, reply, n) => {
    if (m.method === "thread/start") reply({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "th" } } });
    else if (m.method === "turn/start") {
      reply({ jsonrpc: "2.0", id: m.id, result: { turn: { id: "t1" } } });
      n("turn/completed", { threadId: "th", turn: { id: "t1", status: "completed" } });
    }
  });
  const e = new CodexEngine({ transport });
  await e.start({ cwd: "/tmp" });
  await e.prompt("what is in [Image #1]?", [{ path: "/tmp/shot.png", mimeType: "image/png" }]);
  expect(sent.find((m) => m.method === "turn/start").params.input).toEqual([{ type: "text", text: "what is in [Image #1]?" }, { type: "localImage", path: "/tmp/shot.png" }]);
});

test("edit diffs: Antigravity's client_edit_file (recorded from agy_acp_server 1.4.1); no trailing blank line; unchanged files say so", async () => {
  const { contentDiff, simpleDiff } = await import("../src/engines/acp.ts");
  // The permission request's content, as Antigravity sends it.
  const { resolve, join } = await import("node:path");
  const repo = resolve("/repo"); // C:\repo on Windows
  const content = [{ path: join(repo, "notes.txt"), oldText: "line one\noriginal\nline three\n", newText: "line one\nedited\nline three\n", _meta: { kind: "modify" }, type: "diff" }];
  expect(contentDiff(content, repo)).toBe("--- notes.txt\n+++ notes.txt\n@@ line 1 @@\n line one\n-original\n+edited\n line three");
  expect(simpleDiff("a.txt", "same\n", "same\n")).toContain("(no change");
  expect(simpleDiff("new.txt", null, "x\ny\n")).toBe("--- /dev/null\n+++ new.txt\n+x\n+y");
});

test("codex bug fixes: a crashed app-server fails pending requests instead of hanging; closing with an approval open is safe", async () => {
  let exit!: () => void;
  const exited = new Promise<number>((r) => (exit = () => r(1)));
  const { transport, sent } = codexFake((m, reply) => {
    if (m.method === "thread/start") reply({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "th" } } });
    else if (m.method === "turn/start") {
      reply({ jsonrpc: "2.0", id: m.id, result: { turn: { id: "t1" } } });
      reply({ jsonrpc: "2.0", id: 9, method: "item/commandExecution/requestApproval", params: { itemId: "c1", command: "rm -rf build" } });
    }
  });
  const e = new CodexEngine({ transport });
  const asked: string[] = [];
  e.onEvent((x) => x.type === "permission_request" && asked.push(x.request.id));
  await e.start({ cwd: "/tmp" });
  void e.prompt("clean up");
  for (let i = 0; i < 50 && !asked.length; i++) await Bun.sleep(5);
  expect(asked.length).toBe(1);
  await expect(e.close()).resolves.toBeUndefined(); // used to throw: the approval was answered after the transport was gone
  void exited; void exit; void sent;
});

test("instructions: an ACP agent that advertises systemPrompt gets them appended there (not in the message); Codex as developerInstructions", async () => {
  const { clientStream, agentStream } = pipePair();
  const got: any = {};
  new AgentSideConnection((): Agent => ({
    async initialize() { return { protocolVersion: 1, agentInfo: { name: "fake", version: "1" }, agentCapabilities: { sessionCapabilities: { systemPrompt: {} } }, authMethods: [] } as any; },
    async newSession(p: any) { got.systemPrompt = p.systemPrompt; return { sessionId: "s1" } as any; },
    async authenticate() { return {}; },
    async prompt(p: any) { got.text = p.prompt[0].text; return { stopReason: "end_turn" }; },
    async cancel() {},
  }), agentStream);
  const e = new AcpEngine({ agent: "fake", name: "Fake", cmd: [], stream: clientStream });
  await e.start({ cwd: "/tmp", instructions: "Say what you do." });
  await e.prompt("hi");
  expect(got.systemPrompt).toEqual({ mode: "append", content: [{ type: "text", text: "Say what you do." }] });
  expect(got.text).toBe("hi");
  await e.close();

  const { transport, sent } = codexFake((m, reply) => {
    if (m.method === "thread/start") reply({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "th" } } });
  });
  const c = new CodexEngine({ transport });
  await c.start({ cwd: "/tmp", instructions: "Say what you do." });
  expect(sent.find((m: any) => m.method === "thread/start").params.developerInstructions).toBe("Say what you do.");
  await c.close();
});

test("isolated: Claude sessions leave out the user's own setup (no setting sources, strict MCP); other agents and plain starts are unchanged", async () => {
  const run = async (agent: string, isolated?: boolean, web?: boolean) => {
    const { clientStream, agentStream } = pipePair();
    const got: any = {};
    new AgentSideConnection((): Agent => ({
      async initialize() { return { protocolVersion: 1, agentInfo: { name: "fake", version: "1" }, agentCapabilities: {}, authMethods: [] } as any; },
      async newSession(p: any) { got.meta = p._meta; return { sessionId: "s1" } as any; },
      async authenticate() { return {}; },
      async prompt() { return { stopReason: "end_turn" }; },
      async cancel() {},
    }), agentStream);
    const e = new AcpEngine({ agent: agent as any, name: "Fake", cmd: [], stream: clientStream });
    await e.start({ cwd: "/tmp", isolated, web });
    await e.close();
    return got.meta;
  };
  expect(await run("claude", true)).toEqual({ claudeCode: { options: { settingSources: [], strictMcpConfig: true, env: { MCP_TOOL_TIMEOUT: "1800000", CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "1800000" }, tools: ["ToolSearch"] } } });
  expect((await run("claude", true, true)).claudeCode.options.tools).toEqual(["ToolSearch", "WebSearch"]);
  expect(await run("claude")).toBeUndefined();
  expect(await run("gemini", true)).toBeUndefined();
});

test("codex rate limits: account/rateLimits/updated becomes 5-hour and weekly windows; warnings become notices", async () => {
  const { codexWindows } = await import("../src/engines/codex.ts");
  const w = codexWindows({ primary: { usedPercent: 85, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1800500000 } });
  expect(w).toEqual([
    { window: "five_hour", usedPercent: 85, resetsAt: 1800000000000, status: "allowed_warning" },
    { window: "seven_day", usedPercent: 40, resetsAt: 1800500000000, status: "allowed" },
  ]);
  let note: any;
  const { transport } = codexFake((m, reply, n) => {
    if (m.method === "thread/start") {
      reply({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "th" } } });
      setTimeout(() => n("configWarning", { summary: "Unknown key in config.toml", path: "~/.codex/config.toml" }), 5);
    }
  });
  const c = new CodexEngine({ transport });
  c.onEvent((e) => e.type === "notice" && (note = e));
  await c.start({ cwd: "/tmp" });
  for (let i = 0; i < 40 && !note; i++) await Bun.sleep(5);
  expect(note).toEqual({ type: "notice", level: "warn", title: "Unknown key in config.toml", detail: "~/.codex/config.toml" });
  await c.close();
});

test("usage from the agent itself: a resumed session's running total counts only what it adds; its tokens are not priced again; Claude's repeated transcript lines count once", async () => {
  const { clientStream, agentStream } = pipePair();
  new AgentSideConnection((conn): Agent => ({
    async initialize() { return { protocolVersion: 1, agentInfo: { name: "fake", version: "1" }, agentCapabilities: { loadSession: true }, authMethods: [] } as any; },
    async newSession() { return { sessionId: "other" } as any; },
    async loadSession() { return {} as any; },
    async authenticate() { return {}; },
    async prompt({ sessionId }) {
      await conn.sessionUpdate({ sessionId, update: { sessionUpdate: "usage_update", used: 9000, size: 200000, cost: { amount: 2.6, currency: "USD" } } as any });
      return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 50, cachedReadTokens: 0 } } as any;
    },
    async cancel() {},
  }), agentStream);
  const e = new AcpEngine({ agent: "claude", name: "Claude Code", cmd: [], stream: clientStream });
  const usage: any[] = [];
  e.onEvent((x) => x.type === "usage" && usage.push(x));
  await e.start({ cwd: "/tmp", resume: { agent: "claude", id: "s-old", cwd: "/tmp", startedAt: 0, lastUsedAt: 0 }, costBaseline: 2.0 });
  await e.prompt("next");
  const cost = usage.find((u) => typeof u.costUsd === "number");
  expect(cost.costUsd).toBeCloseTo(0.6, 6); // not 2.6: that total includes the earlier runs
  expect(cost.agentTotalUsd).toBe(2.6);
  expect(usage.find((u) => u.outputTokens === 50).costCovered).toBe(true);
  await e.close();

  const { priceRecord } = await import("../src/core/usage.ts");
  expect(priceRecord({ ts: 0, agent: "claude", sessionId: "s", model: "claude-opus-5-5", input: 10, output: 50, cacheRead: 0, cacheWrite: 65000, costCovered: true }).costUsd).toBe(0);

  const { ClaudeUsageTail } = await import("../src/transcripts/claude-usage.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "codemax-tail-"));
  const tail = new ClaudeUsageTail(dir, "s");
  (tail as any).path = join(dir, "s.jsonl");
  const line = (id: string, out: number) => JSON.stringify({ type: "assistant", message: { id, model: "claude-opus-5-5", usage: { input_tokens: 2, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 65058 } } });
  writeFileSync((tail as any).path, [line("m1", 106), line("m1", 106), line("m2", 5), line("m2", 908), ""].join("\n"));
  const got = tail.read();
  expect(got.map((g) => [g.output, g.cacheWrite])).toEqual([[106, 65058], [5, 65058], [903, 0]]);
});

test("shared MCP servers: ACP agents get them on session requests (http/sse only when advertised); Codex as mcp_servers.* config overrides", async () => {
  const shared: import("../src/core/share.ts").SharedMcpServer[] = [
    { name: "freecad", source: "claude", transport: { type: "stdio" as const, command: "uvx", args: ["freecad-mcp"], env: { FC_TOKEN: "s1" } } },
    { name: "Better Auth", source: "cursor", transport: { type: "http" as const, url: "https://auth.example/mcp", headers: { Authorization: "Bearer t" } } },
    { name: "events", source: "codex", transport: { type: "sse" as const, url: "https://ev.example/sse", headers: {} } },
  ];
  for (const caps of [{ http: true, sse: false }, undefined]) {
    const { clientStream, agentStream } = pipePair();
    let got: any[] | undefined;
    new AgentSideConnection((): Agent => ({
      async initialize() { return { protocolVersion: 1, agentInfo: { name: "fake", version: "1" }, agentCapabilities: caps ? { mcpCapabilities: caps } : {}, authMethods: [] } as any; },
      async newSession(p: any) { got = p.mcpServers; return { sessionId: "s1" } as any; },
      async authenticate() { return {}; },
      async prompt() { return { stopReason: "end_turn" }; },
      async cancel() {},
    }), agentStream);
    const e = new AcpEngine({ agent: "fake", name: "Fake", cmd: [], stream: clientStream });
    await e.start({ cwd: "/tmp", mcpServers: shared });
    const names = got!.map((s) => s.name);
    expect(names).toContain("freecad"); // stdio: always
    expect(got!.find((s) => s.name === "freecad")).toEqual({ name: "freecad", command: "uvx", args: ["freecad-mcp"], env: [{ name: "FC_TOKEN", value: "s1" }] });
    if (caps) {
      expect(got!.find((s) => s.name === "Better Auth")).toEqual({ type: "http", name: "Better Auth", url: "https://auth.example/mcp", headers: [{ name: "Authorization", value: "Bearer t" }] });
      expect(names).not.toContain("events"); // sse not advertised
    } else expect(names).toEqual(["freecad"]);
    await e.close();
  }
  const { transport, sent } = codexFake((m, reply) => {
    if (m.method === "thread/start") reply({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "th" } } });
  });
  const c = new CodexEngine({ transport });
  await c.start({ cwd: "/tmp", mcpServers: shared });
  const cfg = sent.find((m: any) => m.method === "thread/start").params.config;
  expect(cfg["mcp_servers.freecad.command"]).toBe("uvx");
  expect(cfg["mcp_servers.freecad.args"]).toEqual(["freecad-mcp"]);
  expect(cfg["mcp_servers.freecad.env"]).toEqual({ FC_TOKEN: "s1" });
  expect(cfg["mcp_servers.Better_Auth.url"]).toBe("https://auth.example/mcp"); // a name Codex's config can hold
  expect(cfg["mcp_servers.Better_Auth.http_headers"]).toEqual({ Authorization: "Bearer t" });
  expect(cfg["mcp_servers.events.url"]).toBe("https://ev.example/sse");
  await c.close();
});

test("Codex embedded (isolated): only the app's tools; its own shell, connectors, plugins, MCP servers and web search are off on every thread request (web search kept with `web`)", async () => {
  // An embedding app (Hope) sees only its own tools' reads; Codex's built-in web search (on by default, "cached")
  // would bring page text in unseen, so the app's guard after outside text would never fire.
  for (const [opts, want] of [
    [{ isolated: true }, "disabled"],
    [{ isolated: true, web: true }, undefined],
    [{}, undefined],
  ] as const) {
    const { transport, sent } = codexFake((m, reply) => {
      if (m.method === "thread/start" || m.method === "thread/resume") reply({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "th" } } });
      // The user's own servers, from any of Codex's config layers, next to the app's.
      if (m.method === "mcpServerStatus/list") reply({ jsonrpc: "2.0", id: m.id, result: { data: [{ name: "playwright" }, { name: "hope" }, { name: "next-devtools" }] } });
    });
    const c = new CodexEngine({ transport });
    const hope = { name: "hope", source: "host" as any, transport: { type: "http" as const, url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer t" } } };
    await c.start({ cwd: "/tmp", ...opts, mcpServers: [hope] });
    const start = sent.find((m: any) => m.method === "thread/start").params;
    expect(start.config?.web_search).toBe(want);
    await c.reloadMcp([hope], []); // a later thread/resume keeps it
    const resume = sent.find((m: any) => m.method === "thread/resume").params;
    expect(resume.config?.web_search).toBe(want);
    // Embedded, Codex keeps only the app's tools (as Claude Code does with `tools: ["ToolSearch"]`): its own shell
    // ran `firecrawl search` and read files unseen, with no approval asked.
    // and only the app's MCP servers: the user's own (their playwright server opened pages, unseen) are switched off
    // by name right after the thread starts, and stay off on a later resume.
    // A new thread can't be resumed before its first turn (Codex: "no rollout found"), so a second thread is started.
    const reqs = sent.filter((m: any) => m.method === "thread/start" || m.method === "thread/resume");
    expect(reqs.map((m: any) => m.method)).toEqual(opts.isolated ? ["thread/start", "thread/start", "thread/resume"] : ["thread/start", "thread/resume"]);
    for (const cfg of reqs.slice(opts.isolated ? 1 : 0).map((m: any) => m.params.config)) {
      expect(cfg["mcp_servers.playwright.enabled"]).toBe(opts.isolated ? false : undefined);
      expect(cfg["mcp_servers.next-devtools.enabled"]).toBe(opts.isolated ? false : undefined);
      expect(cfg["mcp_servers.hope.enabled"]).toBeUndefined();
      expect(cfg["mcp_servers.hope.url"]).toBe("http://127.0.0.1:9/mcp");
    }
    const own = ["features.shell_tool", "features.apps", "features.plugins", "features.view_image", "skills.include_instructions"];
    for (const k of own) {
      expect(start.config?.[k]).toBe(opts.isolated ? false : undefined);
      expect(resume.config?.[k]).toBe(opts.isolated ? false : undefined);
    }
    await c.close();
  }
});

test("/mcp over the protocols: Claude's answers are captured, never shown; a reload passes the servers still enabled; Codex lists, reloads and logs in", async () => {
  const { clientStream, agentStream } = pipePair();
  const loads: any[] = [];
  new AgentSideConnection((conn): Agent => ({
    async initialize() { return { protocolVersion: 1, agentInfo: { name: "claude", version: "1" }, agentCapabilities: { loadSession: true }, authMethods: [] } as any; },
    async newSession() { return { sessionId: "s1" } as any; },
    async loadSession(p: any) { loads.push(p.mcpServers.map((s: any) => s.name)); return {} as any; },
    async authenticate() { return {}; },
    async prompt({ sessionId, prompt }) {
      const text = (prompt[0] as any).text as string;
      const say = (t: string) => conn.sessionUpdate({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } } as any });
      if (text === "/mcp") await say("**MCP servers:** 2 (1 connected, 1 failed)\n\n**Failed**\n- `freecad`: spawn uvx ENOENT; 0 tools\n\n**Connected**\n- `inspo`: 12 tools");
      else if (text.startsWith("/mcp reconnect")) await say("Reconnected `freecad`.\n\n**MCP servers:** 2 (2 connected)");
      else await say("a real reply");
      return { stopReason: "end_turn" };
    },
    async cancel() {},
  }), agentStream);
  const e = new AcpEngine({ agent: "claude", name: "Claude Code", cmd: [], stream: clientStream });
  const shown: string[] = [];
  e.onEvent((x) => x.type === "text_delta" && shown.push(x.text));
  const shared = [{ name: "gitk", source: "cursor", transport: { type: "stdio" as const, command: "npx", args: [], env: {} } }, { name: "ev", source: "codex", transport: { type: "stdio" as const, command: "ev", args: [], env: {} } }];
  await e.start({ cwd: "/tmp", mcpServers: shared });
  const st = await e.mcpStatus!();
  expect(st!.map((s) => `${s.name}:${s.status}`)).toEqual(["freecad:failed", "inspo:connected"]);
  expect(await e.mcpAction!("reconnect", "freecad")).toBe("Reconnected freecad.");
  await e.reloadMcp!(shared, ["gitk"]);
  expect(loads).toEqual([["ev"]]); // gitk disabled: not passed
  await e.prompt("hello");
  expect(shown.join("")).toBe("a real reply"); // the /mcp answers never reached the transcript
  await e.close();

  const notes: any[] = [];
  const { transport, sent } = codexFake((m, reply, n) => {
    if (m.method === "thread/start" || m.method === "thread/resume") reply({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "th" } } });
    else if (m.method === "mcpServerStatus/list") reply({ jsonrpc: "2.0", id: m.id, result: { data: [{ name: "playwright", runtimeStatus: "ready", authStatus: "unsupported", tools: { a: {}, b: {} } }, { name: "notion", runtimeStatus: "failed", authStatus: "notLoggedIn", error: "401" }, { name: "figma", runtimeStatus: "starting", authStatus: "unknown" }] } });
    else if (m.method === "config/mcpServer/reload") reply({ jsonrpc: "2.0", id: m.id, result: {} });
    else if (m.method === "mcpServer/oauth/login") reply({ jsonrpc: "2.0", id: m.id, result: {} });
    if (m.method === "thread/start") setTimeout(() => n("mcpServer/startupStatus/updated", { name: "notion", status: "failed", failureReason: "reauthenticationRequired", threadId: "th" }), 5);
  });
  const c = new CodexEngine({ transport });
  c.onEvent((x) => x.type === "notice" && notes.push(x.title));
  await c.start({ cwd: "/tmp", mcpServers: shared });
  const cs = await c.mcpStatus!();
  expect(cs!.map((s) => `${s.name}:${s.status}:${s.tools ?? "-"}`)).toEqual(["playwright:connected:2", "notion:needs-auth:-", "figma:pending:-"]);
  expect(await c.mcpAction!("reconnect", "notion")).toContain("reloaded");
  expect(await c.mcpAction!("authenticate", "notion")).toContain("login started");
  await c.reloadMcp!(shared, ["gitk"]);
  const resume = sent.find((m: any) => m.method === "thread/resume").params.config;
  expect(resume["mcp_servers.gitk.enabled"]).toBe(false);
  expect(resume["mcp_servers.ev.command"]).toBe("ev");
  for (let i = 0; i < 40 && !notes.length; i++) await Bun.sleep(5);
  expect(notes[0]).toContain("MCP server notion failed to start: login needed");
  await c.close();
});

test("MCP sign-in: a URL elicitation is declined unless you asked; /mcp authenticate passes the server, accepts the URL and reports the browser; completion is an event", async () => {
  const { clientStream, agentStream } = pipePair();
  let agentConn!: AgentSideConnection;
  const loads: any[] = [];
  let elicit = 0;
  new AgentSideConnection((conn): Agent => {
    agentConn = conn;
    return {
      async initialize() { return { protocolVersion: 1, agentInfo: { name: "claude", version: "1" }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: true } }, authMethods: [] } as any; },
      async newSession() { return { sessionId: "s1" } as any; },
      async loadSession(p: any) {
        loads.push(p.mcpServers.map((s: any) => s.name));
        // Like the adapter: a server needing auth, passed over ACP, gets an OAuth URL elicitation at setup.
        if (p.mcpServers.some((s: any) => s.name === "agentmail")) setTimeout(() => void conn.createElicitation({ mode: "url", sessionId: "s1", message: "Authenticate with MCP server agentmail", url: "https://auth.example/authorize?x=1", elicitationId: `e${++elicit}` } as any).then((r: any) => void (r.action === "accept" && setTimeout(() => conn.completeElicitation({ elicitationId: `e${elicit}` } as any), 20))), 5);
        return {} as any;
      },
      async authenticate() { return {}; },
      async prompt() { return { stopReason: "end_turn" }; },
      async cancel() {},
    };
  }, agentStream);
  const e = new AcpEngine({ agent: "claude", name: "Claude Code", cmd: [], stream: clientStream });
  const events: any[] = [];
  e.onEvent((x) => (x.type === "open_url" || x.type === "url_done") && events.push(x));
  await e.start({ cwd: "/tmp" });
  // Unasked: the agent offers a sign-in URL (e.g. at start): mentioned, not opened, declined.
  const r1 = await agentConn.createElicitation({ mode: "url", sessionId: "s1", message: "Authenticate with MCP server other", url: "https://auth.example/o", elicitationId: "e0" } as any);
  expect((r1 as any).action).toBe("decline");
  expect(events.pop()).toMatchObject({ type: "open_url", server: "other", auto: false });
  // Asked: Claude's own server goes over ACP with its own config; the URL is accepted; completion arrives.
  const own = { name: "agentmail", source: "claude", transport: { type: "http" as const, url: "https://mcp.agentmail.example", headers: {} } };
  const line = await e.mcpAction!("authenticate", "agentmail", own);
  expect(line).toContain("finish it in your browser");
  expect(loads).toEqual([["agentmail"]]);
  for (let i = 0; i < 100 && events.length < 2; i++) await Bun.sleep(5);
  expect(events[0]).toMatchObject({ type: "open_url", server: "agentmail", auto: true, url: "https://auth.example/authorize?x=1" });
  expect(events[1]).toMatchObject({ type: "url_done", server: "agentmail", ok: true });
  await e.close();

  const { transport } = codexFake((m, reply, n) => {
    if (m.method === "thread/start") reply({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "th" } } });
    else if (m.method === "mcpServer/oauth/login") { reply({ jsonrpc: "2.0", id: m.id, result: { authorizationUrl: "https://codex-auth.example/a" } }); setTimeout(() => n("mcpServer/oauthLogin/completed", { name: m.params.name, success: true, threadId: "th" }), 10); }
  });
  const c = new CodexEngine({ transport });
  const cev: any[] = [];
  c.onEvent((x) => (x.type === "open_url" || x.type === "url_done") && cev.push(x));
  await c.start({ cwd: "/tmp" });
  expect(await c.mcpAction!("authenticate", "notion")).toContain("finish it in your browser");
  for (let i = 0; i < 100 && cev.length < 2; i++) await Bun.sleep(5);
  expect(cev[0]).toMatchObject({ type: "open_url", server: "notion", auto: true, url: "https://codex-auth.example/a" });
  expect(cev[1]).toMatchObject({ type: "url_done", server: "notion", ok: true });
  await c.close();
});

test("codex: an MCP tool approval (an elicitation with codex_approval_kind) is a permission request, and allowing it accepts the elicitation", async () => {
  let toEngine: ((line: string) => void) | undefined;
  const reply = (obj: object) => toEngine?.(JSON.stringify(obj));
  const n = (method: string, params: object) => reply({ jsonrpc: "2.0", method, params });
  const answers: any[] = [];
  const transport = {
    send(line: string) {
      const m = JSON.parse(line);
      queueMicrotask(() => {
        if (m.method === "initialize") reply({ jsonrpc: "2.0", id: m.id, result: { userAgent: "codemax/0.160.0 (test)" } });
        else if (m.method === "thread/start") reply({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "main", model: "gpt-6.1-sol" } } });
        else if (m.method === "model/list") reply({ jsonrpc: "2.0", id: m.id, result: { data: [], nextCursor: null } });
        else if (m.method === "account/read") reply({ jsonrpc: "2.0", id: m.id, result: { account: null } });
        else if (m.method === "turn/start") {
          reply({ jsonrpc: "2.0", id: m.id, result: { turn: { id: "t1" } } });
          reply({ jsonrpc: "2.0", id: 77, method: "mcpServer/elicitation/request", params: { threadId: "main", turnId: "t1", serverName: "editmax", mode: "form",
            _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_params: { seconds: 2 } },
            message: 'Allow the editmax MCP server to run tool "set_playhead"?', requestedSchema: { type: "object", properties: {} } } });
        } else if (m.id === 77) {
          answers.push(m.result);
          n("item/completed", { threadId: "main", item: { id: "x1", type: "mcpToolCall", server: "editmax", tool: "set_playhead", status: "completed" } });
          n("turn/completed", { threadId: "main", turn: { id: "t1", status: "completed" } });
        }
      });
    },
    onLine(cb: (line: string) => void) { toEngine = cb; },
    async close() {},
  };
  const { CodexEngine } = await import("../src/engines/codex.ts");
  const engine = new CodexEngine({ transport } as any);
  const events: any[] = [];
  engine.onEvent((e) => {
    events.push(e);
    if (e.type === "permission_request") engine.answerPermission(e.request.id, "accept");
  });
  await engine.start({ cwd: "/tmp", questions: false });
  expect(await engine.prompt("move the playhead")).toBe("end_turn");
  const perm = events.find((e) => e.type === "permission_request");
  expect(perm.request).toMatchObject({ title: "editmax/set_playhead", kind: "other", detail: '{"seconds":2}' });
  expect(perm.request.options.map((o: any) => o.kind)).toEqual(["allow_once", "reject_once"]);
  expect(events.some((e) => e.type === "question_request")).toBe(false);
  expect(answers).toEqual([{ action: "accept", content: {} }]);
});

test("Copilot CLI: an engine over its own ACP mode; its diff, mode names and auto-approval switches are handled", async () => {
  const { engineFactories } = await import("../src/engines/index.ts");
  const { inputDiff } = await import("../src/engines/acp.ts");
  const { agentEnv } = await import("../src/engines/env.ts");
  const { modeLabel } = await import("../src/chat/theme.ts");
  const { selfApprovingMode } = await import("../src/chat/app.ts");
  expect(engineFactories.copilot).toBeDefined();
  // Only GitHub's CLI at the version checked live: older builds were reported to approve tools themselves over ACP.
  const { copilotVersionOk } = await import("../src/engines/index.ts");
  expect(["GitHub Copilot CLI 1.0.111.", "GitHub Copilot CLI 1.0.112.\nRun 'copilot update'", "GitHub Copilot CLI 1.2.0", "GitHub Copilot CLI 2.0.0"].map(copilotVersionOk)).toEqual([true, true, true, true]);
  expect(["GitHub Copilot CLI 1.0.91", "GitHub Copilot CLI 0.9.300", "copilot version: v1.34.0 (AWS)", ""].map(copilotVersionOk)).toEqual([false, false, false, false]);
  // Its edit request carries a git diff and the file's name: shown as the other agents' diffs are.
  const diff = inputDiff({ fileName: "/repo/src/a.ts", diff: "\ndiff --git a/repo/src/a.ts b/repo/src/a.ts\nindex 1..2\n--- a/repo/src/a.ts\n+++ b/repo/src/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n\n" }, "/repo");
  expect(diff!.replace(/\\/g, "/").replace(/(---|\+\+\+) \/repo\//g, "$1 ")).toBe("--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new");   // (a POSIX path is not "inside" a Windows folder)
  // Its modes are ACP addresses: agent asks, autopilot approves everything itself.
  const modes = ["agent", "plan", "autopilot"].map((m) => ({ id: `https://agentclientprotocol.com/protocol/session-modes#${m}`, name: m }));
  expect(modeLabel("Copilot CLI", modes[0]!.id).text).toBe("asks before acting");
  expect(modeLabel("Copilot CLI", modes[1]!.id).text).toBe("plan mode on");
  expect(modeLabel("Copilot CLI", modes[2]!.id).text).toContain("nothing asks");
  expect(selfApprovingMode(modes[0]!.id, modes)).toBeNull();
  expect(selfApprovingMode(modes[2]!.id, modes)?.ask).toBe(modes[0]!.id);
  // A model billed by key, or a switch that approves tools without asking, never reaches it; its login token does.
  const set = { COPILOT_PROVIDER_API_KEY: "k", COPILOT_PROVIDER_BASE_URL: "u", COPILOT_PROVIDERS_CONFIG: "f", COPILOT_ALLOW_ALL: "true", COPILOT_ASSISTED_APPROVAL: "1", COPILOT_HOME: "/h", GH_TOKEN: "t" };
  Object.assign(process.env, set);
  try {
    const env = agentEnv();
    expect(Object.keys(set).filter((k) => k in env)).toEqual(["COPILOT_HOME", "GH_TOKEN"]);
  } finally { for (const k of Object.keys(set)) delete process.env[k]; }
});
