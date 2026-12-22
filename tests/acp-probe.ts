/**
 * Live probe of `agy acp` for plan 022 (ACP provider engine).
 *
 * `discover` runs initialize + session/new and prints what the CLI advertises
 * (no model prompt, no quota). `capture` runs the full sequence — a text turn,
 * a resumed turn, a permission-gated shell call, and a cancel — and writes the
 * redacted frames to `tests/fixtures/agy-acp-corpus/`.
 *
 * This is investigation tooling, not part of the extension runtime. Live
 * capture needs a signed-in `agy` and spends a little quota.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { startMcpBridge } from "../extensions/lib/provider-mcp.js";
import { killProcessTree } from "../extensions/lib/spawn.js";

const execAsync = promisify(execFile);
const CORPUS_DIR = fileURLToPath(new URL("./fixtures/agy-acp-corpus/", import.meta.url));
const PROTOCOL_VERSION = 1;
const REQUEST_TIMEOUT_MS = 60_000;
const PROMPT_TIMEOUT_MS = 180_000;

type JsonRpcId = number | string;
type Direction = "to-agent" | "from-agent";

interface Frame {
  at: string;
  scenario: string;
  direction: Direction;
  frame: Record<string, unknown>;
}

interface ProbeResult {
  name: string;
  note: string;
  frames: Frame[];
  summary: Record<string, unknown>;
}

class ProbeClient {
  private child: ChildProcess;
  private nextId = 1;
  private pending = new Map<JsonRpcId, {
    method: string;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer?: NodeJS.Timeout;
  }>();
  private buffer = "";
  private scenario = "handshake";
  readonly frames: Frame[] = [];
  stderr = "";

  onServerRequest?: (id: JsonRpcId, method: string, params: unknown) => Promise<unknown> | unknown;
  onUpdate?: (sessionId: string, update: Record<string, unknown>) => void;

  constructor(options: { cwd: string; args?: string[] }) {
    this.child = spawnAgy(["acp", ...(options.args ?? [])], options.cwd);
    this.child.stdout?.on("data", (chunk: Buffer) => this.pump(chunk.toString("utf8")));
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-8_000);
    });
    this.child.on("close", (code: number | null) => {
      const error = new Error(`agy acp exited (${code ?? "signal"}): ${this.tail()}`);
      for (const entry of this.pending.values()) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(error);
      }
      this.pending.clear();
    });
  }

  setScenario(name: string): void {
    this.scenario = name;
  }

  tail(): string {
    return this.stderr.trim().split("\n").slice(-3).join(" | ");
  }

  private pump(text: string): void {
    this.buffer += text;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.frames.push({ at: new Date().toISOString(), scenario: this.scenario, direction: "from-agent", frame: { nonJsonLine: line } });
      return;
    }
    this.frames.push({ at: new Date().toISOString(), scenario: this.scenario, direction: "from-agent", frame: message });

    if (Array.isArray(message)) {
      // ACP is single-message NDJSON; record batches verbatim for review.
      return;
    }

    // Server -> client request or notification.
    if (typeof message.method === "string") {
      if (message.id !== undefined && message.id !== null) {
        void this.answerServerRequest(message.id as JsonRpcId, message.method, message.params);
      } else if (message.method === "session/update") {
        const params = message.params as { sessionId?: string; update?: Record<string, unknown> } | undefined;
        if (params?.sessionId && params.update) this.onUpdate?.(params.sessionId, params.update);
      }
      return;
    }

    // Response to one of our requests.
    const id = message.id as JsonRpcId;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    if (message.error !== undefined) {
      const error = message.error as { code?: number; message?: string; data?: unknown };
      entry.reject(new Error(`${entry.method} failed: ${error.message ?? JSON.stringify(error)}`));
    } else {
      entry.resolve(message.result);
    }
  }

  private async answerServerRequest(id: JsonRpcId, method: string, params: unknown): Promise<void> {
    let reply: unknown = { error: { code: -32601, message: `${method} not supported by probe` } };
    try {
      reply = (await this.onServerRequest?.(id, method, params)) ?? reply;
      // Handlers may decline by returning undefined, which means "unsupported".
      if (reply === undefined) reply = { error: { code: -32601, message: `${method} not supported by probe` } };
    } catch (error) {
      reply = { error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
    }
    const payload = "result" in (reply as object)
      ? { jsonrpc: "2.0", id, ...(reply as object) }
      : { jsonrpc: "2.0", id, ...(reply as { error: unknown }) };
    this.sendRaw(payload);
  }

  sendRaw(payload: Record<string, unknown>): void {
    this.frames.push({ at: new Date().toISOString(), scenario: this.scenario, direction: "to-agent", frame: payload });
    this.child.stdin?.write(`${JSON.stringify(payload)}\n`);
  }

  notify(method: string, params: unknown): void {
    this.sendRaw({ jsonrpc: "2.0", method, params });
  }

  request<T = Record<string, unknown>>(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    const id = this.nextId++;
    const promise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms: ${this.tail()}`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject, timer });
    });
    this.sendRaw({ jsonrpc: "2.0", id, method, params });
    return promise;
  }

  async close(): Promise<void> {
    try {
      this.child.stdin?.end();
    } catch {
      // already gone
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        killProcessTree(this.child);
        resolve();
      }, 3_000);
      this.child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function spawnAgy(args: string[], cwd: string): ChildProcess {
  // Mirrors the provider's spawn flags: detached on POSIX so tree cleanup works.
  return spawn("agy", args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
}

function textOf(update: Record<string, unknown>): string | undefined {
  const content = update.content as { type?: string; text?: string } | undefined;
  return content?.type === "text" ? content.text : undefined;
}

function summarizeUpdates(frames: Frame[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of frames) {
    const message = entry.frame;
    if (entry.direction !== "from-agent" || message.method !== "session/update") continue;
    const update = (message.params as { update?: { sessionUpdate?: string } } | undefined)?.update;
    const kind = update?.sessionUpdate ?? "unknown";
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
}

const SECRET_KEY =
  /^(?:email|.*_email|email_?address|authorization|.*secret.*|access_?token|refresh_?token|id_?token|api_?key|tier)$/i;

/** Keep agy's available-command shape (and its builtin list) without copying the user's local skills. */
function trimAvailableCommands(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const update = value as Record<string, unknown>;
  if (update.sessionUpdate !== "available_commands_update" || !Array.isArray(update.availableCommands)) return value;
  const commands = update.availableCommands as Array<Record<string, unknown>>;
  return {
    ...update,
    availableCommands: commands.slice(0, 3),
    availableCommandsCount: commands.length,
    availableCommandsNote: "truncated to the first 3 entries; the rest are local skill names",
  };
}

function redactValue(value: unknown, replacements: Array<[string, string]>): unknown {
  if (typeof value === "string") {
    let out = value;
    for (const [from, to] of replacements) out = out.split(from).join(to);
    return out;
  }
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, replacements));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      result[key] = SECRET_KEY.test(key) ? "[redacted]" : redactValue(entry, replacements);
    }
    return result;
  }
  return value;
}

function redactFrames(frames: Frame[], replacements: Array<[string, string]>): Frame[] {
  return frames.map((entry) => {
    const frame = redactValue(entry.frame, replacements) as Record<string, unknown>;
    const params = frame.params as Record<string, unknown> | undefined;
    if (params && typeof params === "object") {
      const update = params.update as unknown;
      if (update) params.update = trimAvailableCommands(update);
    }
    return { ...entry, frame };
  });
}

function summarizeConfigOptions(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((entry) => {
    const option = entry as Record<string, unknown>;
    return {
      id: option.id,
      name: option.name,
      category: option.category,
      currentValue: option.currentValue,
      options: Array.isArray(option.options)
        ? (option.options as Array<Record<string, unknown>>).map((choice) => choice.value)
        : undefined,
    };
  });
}

function summarizeSessionResult(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const result = value as Record<string, unknown>;
  const models = result.models as { availableModels?: unknown[] } | undefined;
  const modes = result.modes as { currentModeId?: string } | undefined;
  return {
    keys: Object.keys(result),
    sessionId: result.sessionId,
    modelCount: Array.isArray(models?.availableModels) ? models.availableModels.length : undefined,
    currentModeId: modes?.currentModeId,
    configOptions: summarizeConfigOptions(result.configOptions),
  };
}

function readConfigChoices(sessionNew: Record<string, unknown>): Array<{ configId: string; value: string }> {
  const options = sessionNew.configOptions;
  if (!Array.isArray(options)) return [];
  const choices: Array<{ configId: string; value: string }> = [];
  for (const option of options as Array<Record<string, unknown>>) {
    const id = String(option.id ?? "");
    if (!Array.isArray(option.options)) continue;
    const candidates = (option.options as Array<Record<string, unknown>>)
      .map((entry) => String(entry.value ?? ""))
      .filter(Boolean);
    if (id === "model") {
      const fast = candidates.find((value) => /neon|helium|flash/i.test(value)) ?? candidates[0];
      if (fast) choices.push({ configId: id, value: fast });
    } else if (id === "thought_level") {
      const low = candidates.find((value) => /^low$/i.test(value));
      if (low) choices.push({ configId: id, value: low });
    }
  }
  return choices;
}

async function runDiscover(client: ProbeClient, cwd: string): Promise<Record<string, unknown>> {
  client.setScenario("handshake");
  const init = await client.request<Record<string, unknown>>("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: { name: "pi-agy-probe", version: "0.0.0" },
  });
  const sessionNew = await client.request<Record<string, unknown>>("session/new", { cwd, mcpServers: [] });
  return { init, sessionNew };
}

async function runCapture(client: ProbeClient, cwd: string, workspaceFile: string): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];

  client.setScenario("handshake");
  const init = await client.request<Record<string, unknown>>("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: { name: "pi-agy-probe", version: "0.0.0" },
  });
  const sessionNew = await client.request<Record<string, unknown>>("session/new", { cwd, mcpServers: [] });
  const sessionId = String(sessionNew.sessionId);
  const modelChoice = readConfigChoices(sessionNew);
  const configResults: unknown[] = [];
  for (const choice of modelChoice) {
    configResults.push(await client.request("session/set_config_option", {
      sessionId,
      configId: choice.configId,
      value: choice.value,
      type: "id",
    }));
  }
  results.push({
    name: "handshake",
    note: "initialize, session/new, and (when advertised) a model config option. No model turn.",
    frames: client.frames.slice(0),
    summary: {
      protocolVersion: init.protocolVersion,
      agentInfo: init.agentInfo,
      agentCapabilities: init.agentCapabilities,
      authMethods: init.authMethods,
      sessionNewKeys: Object.keys(sessionNew),
      modes: sessionNew.modes,
      configOptions: summarizeConfigOptions(sessionNew.configOptions),
      modelChoice,
      configResults,
    },
  });

  // A: plain text turn.
  let start = client.frames.length;
  client.setScenario("prompt-basic");
  const basicUpdates: Record<string, unknown>[] = [];
  client.onUpdate = (_session, update) => basicUpdates.push(update);
  const basic = await client.request<Record<string, unknown>>(
    "session/prompt",
    { sessionId, prompt: [{ type: "text", text: "Reply with exactly ACP-PROBE-OK and nothing else." }] },
    PROMPT_TIMEOUT_MS,
  );
  results.push({
    name: "prompt-basic",
    note: "One text prompt: session/update stream, stopReason, and usage if present.",
    frames: client.frames.slice(start),
    summary: {
      stopReason: basic.stopReason,
      resultKeys: Object.keys(basic),
      updateKinds: summarizeUpdates(client.frames.slice(start)),
      text: basicUpdates.map(textOf).filter(Boolean).join(""),
    },
  });

  // B: session/load + resume turn.
  start = client.frames.length;
  client.setScenario("prompt-resume");
  const resumeUpdates: Record<string, unknown>[] = [];
  client.onUpdate = (_session, update) => resumeUpdates.push(update);
  let loadResult: unknown = null;
  let loadError: string | undefined;
  try {
    loadResult = await client.request("session/load", { cwd, sessionId, mcpServers: [] });
  } catch (error) {
    loadError = error instanceof Error ? error.message : String(error);
  }
  let resumeResult: Record<string, unknown> | undefined;
  let resumeError: string | undefined;
  try {
    resumeResult = await client.request<Record<string, unknown>>(
      "session/prompt",
      {
        sessionId,
        prompt: [{ type: "text", text: "What did you reply in the previous turn? Reply with just that string." }],
      },
      PROMPT_TIMEOUT_MS,
    );
  } catch (error) {
    resumeError = error instanceof Error ? error.message : String(error);
  }
  results.push({
    name: "prompt-resume",
    note: "session/load with the prior sessionId, then a follow-up asking for the previous reply.",
    frames: client.frames.slice(start),
    summary: {
      loadResult: summarizeSessionResult(loadResult),
      loadError,
      stopReason: resumeResult?.stopReason,
      resumeError,
      updateKinds: summarizeUpdates(client.frames.slice(start)),
      text: resumeUpdates.map(textOf).filter(Boolean).join(""),
    },
  });

  // C: permission-gated native shell call.
  start = client.frames.length;
  client.setScenario("permission");
  const permissionFrames: Record<string, unknown>[] = [];
  const permissionRequests: unknown[] = [];
  client.onUpdate = (_session, update) => permissionFrames.push(update);
  client.onServerRequest = async (_id, method, params) => {
    if (method !== "session/request_permission") return undefined;
    permissionRequests.push(params);
    const request = params as { options?: Array<{ optionId?: string; kind?: string; name?: string }> };
    const options = request.options ?? [];
    const allow = options.find((option) => /allow_once|allow/i.test(String(option.kind ?? option.name ?? ""))) ?? options[0];
    if (!allow?.optionId) return { result: { outcome: { outcome: "cancelled" } } };
    return { result: { outcome: { outcome: "selected", optionId: allow.optionId } } };
  };
  let permissionResult: Record<string, unknown> | undefined;
  let permissionError: string | undefined;
  try {
    permissionResult = await client.request<Record<string, unknown>>(
      "session/prompt",
      {
        sessionId,
        prompt: [{ type: "text", text: "Run the shell command `printf ACP-PROBE-TOOL-OK` and reply with its stdout only. Do not edit any files." }],
      },
      PROMPT_TIMEOUT_MS,
    );
  } catch (error) {
    permissionError = error instanceof Error ? error.message : String(error);
  }
  client.onServerRequest = undefined;
  results.push({
    name: "permission",
    note: "A native shell call: session/request_permission shape and the option the probe selected (allow).",
    frames: client.frames.slice(start),
    summary: {
      permissionRequests,
      stopReason: permissionResult?.stopReason,
      permissionError,
      updateKinds: summarizeUpdates(client.frames.slice(start)),
      text: permissionFrames.map(textOf).filter(Boolean).join(""),
    },
  });

  // D: cancel a prompt mid-tool.
  start = client.frames.length;
  client.setScenario("cancel");
  const cancelUpdates: Record<string, unknown>[] = [];
  let cancelSent = false;
  let sawToolUpdate = false;
  client.onUpdate = (_session, update) => {
    cancelUpdates.push(update);
    if (!sawToolUpdate && /tool_call/i.test(String(update.sessionUpdate ?? ""))) {
      sawToolUpdate = true;
      if (!cancelSent) {
        cancelSent = true;
        client.notify("session/cancel", { sessionId });
      }
    }
  };
  client.onServerRequest = async (_id, method, params) => {
    if (method !== "session/request_permission") return undefined;
    const request = params as { options?: Array<{ optionId?: string; kind?: string; name?: string }> };
    const options = request.options ?? [];
    const allow = options.find((option) => /allow_once|allow/i.test(String(option.kind ?? option.name ?? ""))) ?? options[0];
    return allow?.optionId
      ? { result: { outcome: { outcome: "selected", optionId: allow.optionId } } }
      : { result: { outcome: { outcome: "cancelled" } } };
  };
  let cancelResult: Record<string, unknown> | undefined;
  let cancelError: string | undefined;
  const cancelTimer = setTimeout(() => {
    if (!cancelSent) {
      cancelSent = true;
      client.notify("session/cancel", { sessionId });
    }
  }, 4_000);
  try {
    cancelResult = await client.request<Record<string, unknown>>(
      "session/prompt",
      {
        sessionId,
        prompt: [{ type: "text", text: "Run the shell command `sleep 25` and reply with its stdout only. Do not edit any files." }],
      },
      40_000,
    );
  } catch (error) {
    cancelError = error instanceof Error ? error.message : String(error);
  } finally {
    clearTimeout(cancelTimer);
  }
  client.onServerRequest = undefined;
  client.onUpdate = undefined;
  results.push({
    name: "cancel",
    note: "session/cancel sent after the first tool_call update (or after 4s); stopReason expected cancelled.",
    frames: client.frames.slice(start),
    summary: {
      cancelSent,
      seeWorkspace: workspaceFile,
      stopReason: cancelResult?.stopReason,
      cancelError,
      updateKinds: summarizeUpdates(client.frames.slice(start)),
    },
  });

  return results;
}

async function runMcpAttach(workspace: string, agentDir: string): Promise<Record<string, unknown>> {
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const bridge = await startMcpBridge(workspace, { idleSweep: "manual" });
  if (!bridge) throw new Error("bridge did not start");
  try {
    const config = JSON.parse(
      await readFile(path.join(bridge.configDir, ".agents", "mcp_config.json"), "utf8"),
    ) as { mcpServers: Record<string, { serverUrl: string; headers: Record<string, string> }> };
    const entry = config.mcpServers["pi-agy-tools"];
    if (!entry) throw new Error("bridge config has no pi-agy-tools entry");
    const token = entry.headers["x-pi-agy-token"];
    const candidates: Array<{ label: string; mcpServers: unknown[] }> = [
      {
        label: "ACP HTTP: type http + headers array",
        mcpServers: [{ name: "pi-agy-tools", type: "http", url: entry.serverUrl, headers: [{ name: "x-pi-agy-token", value: token }] }],
      },
      {
        label: "headers array, no type",
        mcpServers: [{ name: "pi-agy-tools", url: entry.serverUrl, headers: [{ name: "x-pi-agy-token", value: token }] }],
      },
      {
        label: "type http + headers object",
        mcpServers: [{ name: "pi-agy-tools", type: "http", url: entry.serverUrl, headers: { "x-pi-agy-token": token } }],
      },
    ];
    const client = new ProbeClient({ cwd: workspace });
    try {
      await client.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "pi-agy-probe", version: "0.0.0" },
      });
      const attempts: Array<Record<string, unknown>> = [];
      for (const candidate of candidates) {
        try {
          const session = await client.request<Record<string, unknown>>("session/new", {
            cwd: workspace,
            mcpServers: candidate.mcpServers,
          });
          const sessionId = String(session.sessionId);
          const choices = readConfigChoices(session);
          for (const choice of choices) {
            await client.request("session/set_config_option", {
              sessionId,
              configId: choice.configId,
              value: choice.value,
              type: "id",
            });
          }
          const before = bridge.describe();
          const promptResult = await client.request<Record<string, unknown>>(
            "session/prompt",
            { sessionId, prompt: [{ type: "text", text: "Reply with exactly ACP-MCP-OK and nothing else." }] },
            PROMPT_TIMEOUT_MS,
          );
          const after = bridge.describe();
          attempts.push({ label: candidate.label, accepted: true, sessionKeys: Object.keys(session), before, after, stopReason: promptResult.stopReason, frames: client.frames.length });
          return { attached: candidate.label, sessionId, before, after, attempts };
        } catch (error) {
          attempts.push({ label: candidate.label, accepted: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
      return { attached: undefined, attempts };
    } finally {
      await client.close();
    }
  } finally {
    await bridge.stop();
  }
}

async function runPermissionsProbe(workspace: string): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {};
  const setup = async (client: ProbeClient): Promise<string> => {
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: "pi-agy-probe", version: "0.0.0" },
    });
    const session = await client.request<Record<string, unknown>>("session/new", { cwd: workspace, mcpServers: [] });
    const sessionId = String(session.sessionId);
    for (const choice of readConfigChoices(session)) {
      await client.request("session/set_config_option", {
        sessionId,
        configId: choice.configId,
        value: choice.value,
        type: "id",
      });
    }
    return sessionId;
  };

  const runPrompt = async (
    client: ProbeClient,
    sessionId: string,
    text: string,
    onPermission: (params: unknown) => { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } },
  ): Promise<Record<string, unknown>> => {
    const requests: unknown[] = [];
    const updates: Record<string, unknown>[] = [];
    client.onUpdate = (_session, update) => updates.push(update);
    client.onServerRequest = async (_id, method, params) => {
      if (method !== "session/request_permission") return undefined;
      requests.push(params);
      return { result: onPermission(params) };
    };
    let result: Record<string, unknown> | undefined;
    let error: string | undefined;
    try {
      result = await client.request<Record<string, unknown>>(
        "session/prompt",
        { sessionId, prompt: [{ type: "text", text }] },
        PROMPT_TIMEOUT_MS,
      );
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    client.onServerRequest = undefined;
    client.onUpdate = undefined;
    const toolUpdates = updates
      .filter((update) => /tool_call/i.test(String(update.sessionUpdate ?? "")))
      .map((update) => ({ kind: update.sessionUpdate, name: update.name, status: update.status, title: update.title }));
    return {
      requests: requests.map((request) => {
        const params = request as { toolCall?: { name?: string; kind?: string; title?: string }; options?: unknown };
        return { tool: params.toolCall?.name, kind: params.toolCall?.kind, title: params.toolCall?.title, options: params.options };
      }),
      toolUpdates,
      stopReason: result?.stopReason,
      error,
      text: updates.map(textOf).filter(Boolean).join(""),
    };
  };

  const client = new ProbeClient({ cwd: workspace });
  try {
    const sessionId = await setup(client);
    results.denyCommand = await runPrompt(client, sessionId, "Run the shell command `printf ACP-DENY-OK` and reply with its stdout only.", () => ({
      outcome: { outcome: "selected", optionId: "deny" },
    }));
    results.writeDefault = await runPrompt(client, sessionId, "Create a file named probe-write.txt containing the word hello.", () => ({
      outcome: { outcome: "selected", optionId: "allow" },
    }));
    const modeSet = await client.request("session/set_config_option", {
      sessionId,
      configId: "mode",
      value: "accept-edits",
      type: "id",
    });
    results.modeSet = modeSet;
    results.commandAcceptEdits = await runPrompt(client, sessionId, "Run the shell command `printf ACP-ACCEPT-OK` and reply with its stdout only.", () => ({
      outcome: { outcome: "selected", optionId: "allow" },
    }));
  } finally {
    await client.close();
  }

  const skipClient = new ProbeClient({ cwd: workspace, args: ["--dangerously-skip-permissions"] });
  try {
    const sessionId = await setup(skipClient);
    results.commandSkip = await runPrompt(skipClient, sessionId, "Run the shell command `printf ACP-SKIP-OK` and reply with its stdout only.", () => ({
      outcome: { outcome: "cancelled" },
    }));
  } finally {
    await skipClient.close();
  }

  return results;
}

async function stageGeminiDirWithDeny(): Promise<string> {
  const realGemini = path.join(os.homedir(), ".gemini");
  const staged = await mkdtemp(path.join(os.tmpdir(), "pi-agy-acp-gemini-"));
  for (const entry of await readdir(realGemini, { withFileTypes: true })) {
    if (entry.name === "antigravity-cli") continue;
    await symlink(path.join(realGemini, entry.name), path.join(staged, entry.name));
  }
  const realAppData = path.join(realGemini, "antigravity-cli");
  const stagedAppData = path.join(staged, "antigravity-cli");
  await mkdir(stagedAppData, { recursive: true, mode: 0o700 });
  for (const entry of await readdir(realAppData, { withFileTypes: true })) {
    if (entry.name === "settings.json") continue;
    await symlink(path.join(realAppData, entry.name), path.join(stagedAppData, entry.name));
  }
  let existing: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(realAppData, "settings.json"), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed as Record<string, unknown>;
  } catch {
    // no user settings; keep the staged document narrow
  }
  const basePermissions =
    existing.permissions && typeof existing.permissions === "object" && !Array.isArray(existing.permissions)
      ? (existing.permissions as Record<string, unknown>)
      : {};
  const deny = Array.isArray(basePermissions.deny) ? [...(basePermissions.deny as unknown[])] : [];
  for (const rule of ["command(*)", "write_file(*)"]) {
    if (!deny.includes(rule)) deny.push(rule);
  }
  const stagedSettings = { ...existing, permissions: { ...basePermissions, deny } };
  await writeFile(path.join(stagedAppData, "settings.json"), JSON.stringify(stagedSettings, null, 2), { mode: 0o600 });
  return staged;
}

async function runDenySettingsProbe(workspace: string): Promise<Record<string, unknown>> {
  const staged = await stageGeminiDirWithDeny();
  const client = new ProbeClient({ cwd: workspace, args: ["--gemini-dir", staged] });
  const results: Record<string, unknown> = {};
  try {
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: "pi-agy-probe", version: "0.0.0" },
    });
    const session = await client.request<Record<string, unknown>>("session/new", { cwd: workspace, mcpServers: [] });
    const sessionId = String(session.sessionId);
    for (const choice of readConfigChoices(session)) {
      await client.request("session/set_config_option", { sessionId, configId: choice.configId, value: choice.value, type: "id" });
    }
    const runPrompt = async (text: string): Promise<Record<string, unknown>> => {
      const requests: unknown[] = [];
      const updates: Record<string, unknown>[] = [];
      client.onUpdate = (_session, update) => updates.push(update);
      client.onServerRequest = async (_id, method, params) => {
        if (method !== "session/request_permission") return undefined;
        requests.push((params as { toolCall?: { name?: string } }).toolCall?.name);
        return { result: { outcome: { outcome: "selected", optionId: "allow" } } };
      };
      let result: Record<string, unknown> | undefined;
      let error: string | undefined;
      try {
        result = await client.request<Record<string, unknown>>(
          "session/prompt",
          { sessionId, prompt: [{ type: "text", text }] },
          PROMPT_TIMEOUT_MS,
        );
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
      }
      client.onServerRequest = undefined;
      client.onUpdate = undefined;
      return {
        requests,
        updates: updates
          .filter((update) => /tool_call/i.test(String(update.sessionUpdate ?? "")))
          .map((update) => ({ kind: update.sessionUpdate, name: update.name, status: update.status, title: update.title, rawOutput: update.rawOutput })),
        stopReason: result?.stopReason,
        error,
        text: updates.map(textOf).filter(Boolean).join(""),
      };
    };
    results.deniedWrite = await runPrompt("Create a file named denied-by-settings.txt containing the word x.");
    results.deniedCommand = await runPrompt("Run the shell command `printf ACP-SETTINGS-DENY` and reply with its stdout only.");
  } finally {
    await client.close();
    await rm(staged, { recursive: true, force: true });
  }
  return results;
}

async function main(): Promise<void> {
  const arg = process.argv[2];
  const mode = arg === "capture" || arg === "mcp" || arg === "permissions" || arg === "deny-settings" ? arg : "discover";
  const workspace = await mkdtemp(path.join(os.tmpdir(), "pi-agy-acp-probe-"));
  await writeFile(path.join(workspace, "notes.md"), "# Scratch notes\n\nThe ACP probe runs here.\n");
  let version = "unknown";
  try {
    version = (await execAsync("agy", ["--version"])).stdout.trim().split("\n")[0];
  } catch {
    // reported below
  }

  if (mode === "deny-settings") {
    try {
      const result = await runDenySettingsProbe(workspace);
      console.log(JSON.stringify({ version, ...result }, null, 2));
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
    return;
  }

  if (mode === "permissions") {
    try {
      const result = await runPermissionsProbe(workspace);
      console.log(JSON.stringify({ version, ...result }, null, 2));
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
    return;
  }

  if (mode === "mcp") {
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-acp-probe-agent-"));
    try {
      const result = await runMcpAttach(workspace, agentDir);
      console.log(JSON.stringify({ version, ...result }, null, 2));
    } finally {
      await rm(agentDir, { recursive: true, force: true });
      await rm(workspace, { recursive: true, force: true });
    }
    return;
  }

  const client = new ProbeClient({ cwd: workspace });
  try {
    if (mode === "discover") {
      const { init, sessionNew } = await runDiscover(client, workspace);
      console.log(JSON.stringify({ version, init, sessionNew }, null, 2));
      return;
    }

    const results = await runCapture(client, workspace, "notes.md");
    const sessionIds = new Set<string>();
    for (const entry of client.frames) {
      const frame = entry.frame;
      const params = frame.params as Record<string, unknown> | undefined;
      if (params && typeof params.sessionId === "string") sessionIds.add(params.sessionId);
      const result = frame.result as Record<string, unknown> | undefined;
      if (result && typeof result.sessionId === "string") sessionIds.add(result.sessionId);
    }
    const replacements: Array<[string, string]> = [...sessionIds].map((id, index) => [id, `ACP-SESSION-${index + 1}`]);
    replacements.push([workspace, "/workspace"]);

    await mkdir(CORPUS_DIR, { recursive: true });
    const index: {
      agyVersion: string;
      capturedAt: string;
      capturedOn: string;
      notes: string;
      scenarios: Array<{ id: string; note: string; file: string; summary: Record<string, unknown> }>;
    } = {
      agyVersion: version,
      capturedAt: new Date().toISOString(),
      capturedOn: `${process.platform}-${process.arch}`,
      notes:
        "Real `agy acp` JSON-RPC frames, redacted (workspace path, session ids, account-looking fields). `direction` is relative to the probe client: `to-agent` is what the client sent, `from-agent` is what agy wrote. Request ids are probe-local. Re-run with `npm run acp:probe -- capture` after an agy upgrade and review every expectation.",
      scenarios: [],
    };
    for (const result of results) {
      const redacted = redactFrames(result.frames, replacements);
      const file = `${result.name}.jsonl`;
      await writeFile(path.join(CORPUS_DIR, file), redacted.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      index.scenarios.push({
        id: result.name,
        note: result.note,
        file,
        summary: redactValue(result.summary, replacements) as Record<string, unknown>,
      });
    }
    await writeFile(path.join(CORPUS_DIR, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
    console.log(JSON.stringify(index.scenarios.map((scenario) => ({ id: scenario.id, summary: scenario.summary })), null, 2));
  } finally {
    await client.close();
    await rm(workspace, { recursive: true, force: true });
  }
}

await main();
