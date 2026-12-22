/**
 * ACP provider driver (`agy acp`) using the shared runtime ACP client.
 *
 * One warm `agy acp` child per provider session profile. ACP exposes exact
 * per-turn usage, named model/thought-level config options, session/load
 * resume, and in-process `session/cancel` (the stream-json driver must kill
 * the child to cancel). Bridged Pi tools still park through the same loopback
 * MCP bridge: `session/new` carries the bridge in `mcpServers`, agy calls it
 * over HTTP, and the pending HTTP response is completed by `continueTurn`.
 *
 * Native shell/write tools stay denied without a `--settings` flag: a private
 * `--gemini-dir` is staged with the user's permissions block plus pi-agy's
 * deny rules, sharing auth files by symlink and never copying credentials.
 */

import type { Dirent } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  AcpAbortError,
  AcpClient,
  type AcpConfigOption,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpSessionUpdate,
  type AcpUsage,
} from "@juanbenjumea/pi-agent-runtime/acp";

import { AGY_AUTH_PROGRESS, AGY_AUTH_RECOVERY, isAgyAuthFailure } from "./auth.js";
import {
  PROVIDER_DRIVER_IDLE_MS,
  PROVIDER_TURN_TIMEOUT_MS,
  type DriverPark,
  type DriverTurnEnd,
  type ProviderDriverOutcome,
  type ProviderDriverProfile,
  type ProviderDriverSnapshot,
  type ProviderDriverTurn,
} from "./provider-driver.js";
import { ZERO_USAGE_BASELINE, type NormalizedProviderUsage, type ValidatedAgyUsage } from "./provider-usage.js";
import { collectAgyWarnings } from "./stderr.js";

const LIFECYCLE_LIMIT = 24;
const MAX_TURN_TEXT_CHARS = 512_000;
const MAX_ACTIVITY_ENTRIES = 32;
/** Micro-batch window for parallel bridged tool calls, matching the stream-json driver. */
const PARK_BATCH_MS = 15;
const AUTH_ERROR = /authentication required|not logged in|please log in|sign in/i;
const NATIVE_DENIAL = /permission (?:check failed|denied)|matches user-configured deny rule|blocked by a user-configured deny rule/i;

function profileKey(profile: ProviderDriverProfile): string {
  return `${profile.dir}::${profile.fullModel}::${profile.effort ?? ""}::${profile.skipPermissions ? "skip" : "ask"}::${profile.bridgeDir ?? ""}::${profile.bridgeTools ?? ""}::${profile.imageRoot ?? ""}::${profile.settingsJson ?? ""}::${profile.lean?.home ?? ""}::${profile.lean?.agent ?? ""}`;
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function mapAcpUsage(raw: AcpUsage | null | undefined): NormalizedProviderUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const input = nonNegInt(raw.inputTokens);
  const output = nonNegInt(raw.outputTokens);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = nonNegInt(raw.cachedReadTokens) ?? 0;
  const cacheWrite = nonNegInt(raw.cachedWriteTokens) ?? 0;
  const reasoning = nonNegInt(raw.thoughtTokens);
  const totalTokens = nonNegInt(raw.totalTokens) ?? input + output + cacheRead;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(reasoning === undefined ? {} : { reasoning }),
    totalTokens,
  };
}

function addUsageSnapshot(base: ValidatedAgyUsage, usage: NormalizedProviderUsage): ValidatedAgyUsage {
  const thinking = (base.thinking ?? 0) + (usage.reasoning ?? 0);
  return {
    input: base.input + usage.input,
    output: base.output + usage.output,
    cacheRead: base.cacheRead + usage.cacheRead,
    thinking,
  };
}

interface BridgeEntry {
  serverUrl?: unknown;
  headers?: unknown;
}

async function readBridgeMcpServers(bridgeDir?: string): Promise<unknown[]> {
  if (!bridgeDir) return [];
  const configPath = path.join(bridgeDir, ".agents", "mcp_config.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(configPath, "utf8"));
  } catch (error) {
    throw new Error(`agy provider: cannot read the Pi tool bridge config at ${configPath}: ${(error as Error).message}`);
  }
  const servers = (parsed as { mcpServers?: Record<string, BridgeEntry> } | undefined)?.mcpServers;
  const entry = servers && typeof servers === "object" ? Object.values(servers)[0] : undefined;
  if (!entry || typeof entry.serverUrl !== "string" || !entry.serverUrl) {
    throw new Error(`agy provider: the bridge config at ${configPath} has no serverUrl`);
  }
  const headers: Array<{ name: string; value: string }> = [];
  if (entry.headers && typeof entry.headers === "object") {
    for (const [name, value] of Object.entries(entry.headers as Record<string, unknown>)) {
      if (typeof value === "string") headers.push({ name, value });
    }
  }
  return [{ name: "pi-agy-tools", type: "http", url: entry.serverUrl, headers }];
}

async function stageDenyGeminiDir(settingsJson: string): Promise<string> {
  let requested: { permissions?: unknown };
  try {
    const parsed: unknown = JSON.parse(settingsJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    requested = parsed as { permissions?: unknown };
  } catch {
    throw new Error("agy provider: deny settings are not valid JSON");
  }
  const realGemini = path.join(os.homedir(), ".gemini");
  let topEntries;
  try {
    topEntries = await readdir(realGemini, { withFileTypes: true });
  } catch (error) {
    throw new Error(
      `agy provider: the ACP engine cannot enforce native-tool deny rules because ${realGemini} is unreadable (${(error as Error).message}). Run /agy setup or use /agy engine stream-json.`,
    );
  }
  const staged = await mkdtemp(path.join(os.tmpdir(), "pi-agy-acp-home-"));
  try {
    for (const entry of topEntries) {
      if (entry.name === "antigravity-cli") continue;
      await symlink(path.join(realGemini, entry.name), path.join(staged, entry.name));
    }
    const realAppData = path.join(realGemini, "antigravity-cli");
    const stagedAppData = path.join(staged, "antigravity-cli");
    await mkdir(stagedAppData, { recursive: true, mode: 0o700 });
    let appEntries: Dirent[] = [];
    try {
      appEntries = await readdir(realAppData, { withFileTypes: true });
    } catch {
      // No app data yet; the staged settings still stand alone.
    }
    for (const entry of appEntries) {
      if (entry.name === "settings.json") continue;
      await symlink(path.join(realAppData, entry.name), path.join(stagedAppData, entry.name));
    }
    let existing: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(await readFile(path.join(realAppData, "settings.json"), "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed as Record<string, unknown>;
    } catch {
      // Missing or malformed user settings leave only the provider document.
    }
    const stagedSettings = {
      ...existing,
      permissions: requested.permissions ?? existing.permissions,
    };
    await writeFile(path.join(stagedAppData, "settings.json"), JSON.stringify(stagedSettings, null, 2), { mode: 0o600 });
    return staged;
  } catch (error) {
    await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

interface AcpActiveTurn {
  owner?: symbol;
  controller: AbortController;
  phase?: { resolve: (end: DriverTurnEnd) => void; reject: (error: Error) => void };
  suspended: boolean;
  settled: boolean;
  abandoned: boolean;
  aborted: boolean;
  timedOut: boolean;
  text: string;
  truncated: boolean;
  activity: string[];
  seenActivity: Set<string>;
  nativeDenials: Array<{ action?: string; display_name?: string }>;
  denialRecorded: Set<string>;
  toolCalls: Map<string, { name?: string; title?: string }>;
  pendingParks: DriverPark[];
  parkBatchTimer?: NodeJS.Timeout;
  pendingTerminal?: { kind: "done"; end: DriverTurnEnd } | { kind: "error"; error: Error };
  timer?: NodeJS.Timeout;
  timeoutMs: number;
  usageBaseline?: ValidatedAgyUsage;
  onText?: (delta: string) => void;
  onThinking?: (delta: string) => void;
  onActivity?: (label: string) => void;
  onAbort?: () => void;
}

export class AcpProviderDriver {
  onParksOrphaned?: (message: string) => void;

  private client?: AcpClient;
  private clientProfileKey?: string;
  private clientBridgeInstance?: symbol;
  private sessionId?: string;
  private sessionConfigOptions: AcpConfigOption[] = [];
  private configuredKey?: string;
  private denyHome?: string;
  private currentProfile?: ProviderDriverProfile;
  private boundConversationId?: string;
  private active?: AcpActiveTurn;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private idleTimer?: NodeJS.Timeout;
  private lifecycle: string[] = [];
  private stats = {
    spawns: 0,
    turns: 0,
    reuses: 0,
    recycles: 0,
    lastRecycleReason: undefined as string | undefined,
  };
  private usageByConversation = new Map<string, ValidatedAgyUsage>();
  private stderrWarnings = new Set<string>();
  private stderrWarningBuffer = "";

  private readonly parkBatchMs: number = PARK_BATCH_MS;
  private readonly idleMs: number = PROVIDER_DRIVER_IDLE_MS;

  constructor(options: { idleMs?: number; parkBatchMs?: number } = {}) {
    if (options.idleMs !== undefined) this.idleMs = options.idleMs;
    if (options.parkBatchMs !== undefined) this.parkBatchMs = options.parkBatchMs;
  }

  private log(event: string): void {
    this.lifecycle.push(`${new Date().toISOString()} ${event}`);
    if (this.lifecycle.length > LIFECYCLE_LIMIT) this.lifecycle.shift();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.closed || !this.client || this.active) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.active || this.closed) return;
      this.log("idle-reap");
      void this.closeClient("idle");
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  turn(profile: ProviderDriverProfile, turn: ProviderDriverTurn): Promise<DriverTurnEnd> {
    if (this.closed) return Promise.reject(new Error("agy provider driver is closed"));
    if (turn.signal.aborted) return Promise.reject(new Error("agy provider turn was cancelled"));
    const run = this.queue.then(() => this.runTurn(profile, turn));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async runTurn(profile: ProviderDriverProfile, turn: ProviderDriverTurn): Promise<DriverTurnEnd> {
    this.clearIdleTimer();
    this.stats.turns += 1;
    const key = profileKey(profile);
    const canReuse =
      this.client !== undefined &&
      this.clientProfileKey === key &&
      this.clientBridgeInstance === profile.bridgeInstance &&
      (!turn.resumeConversationId || turn.resumeConversationId === this.boundConversationId);
    if (canReuse) {
      this.stats.reuses += 1;
    } else {
      if (this.client) {
        this.stats.recycles += 1;
        this.stats.lastRecycleReason =
          this.clientProfileKey !== key
            ? "profile changed"
            : this.clientBridgeInstance !== profile.bridgeInstance
              ? "bridge changed"
              : "conversation changed";
        await this.closeClient(this.stats.lastRecycleReason);
      }
      await this.openClient(profile, turn.resumeConversationId);
    }
    await this.applyProfileConfig(profile);

    const active: AcpActiveTurn = {
      owner: turn.owner,
      controller: new AbortController(),
      suspended: false,
      settled: false,
      abandoned: false,
      aborted: false,
      timedOut: false,
      text: "",
      truncated: false,
      activity: [],
      seenActivity: new Set(),
      nativeDenials: [],
      denialRecorded: new Set(),
      toolCalls: new Map(),
      pendingParks: [],
      timeoutMs: turn.timeoutMs,
      usageBaseline: turn.usageBaseline,
      onText: turn.onText,
      onThinking: turn.onThinking,
      onActivity: turn.onActivity,
    };
    this.active = active;
    const phase = new Promise<DriverTurnEnd>((resolve, reject) => {
      active.phase = { resolve, reject };
    });
    this.bindSignal(active, turn.signal);
    this.armTurnTimer(active, turn.timeoutMs);

    const promptPromise = this.client!.prompt(this.sessionId!, turn.prompt, {
      signal: active.controller.signal,
      timeoutMs: 0,
      maxTimeoutMs: 0,
    });
    void promptPromise.then(
      (result) => {
        if (this.active !== active || active.abandoned) return;
        this.onPromptResolved(active, result);
      },
      (error) => {
        if (this.active !== active || active.abandoned) return;
        this.onPromptFailed(active, error);
      },
    );
    return phase;
  }

  private bindSignal(active: AcpActiveTurn, signal?: AbortSignal): void {
    if (active.onAbort) {
      active.onAbort();
      active.onAbort = undefined;
    }
    if (!signal) return;
    const onAbort = (): void => {
      if (active.settled || active.abandoned) return;
      active.aborted = true;
      active.controller.abort();
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    active.onAbort = () => signal.removeEventListener("abort", onAbort);
  }

  private armTurnTimer(active: AcpActiveTurn, timeoutMs: number): void {
    if (active.timer) clearTimeout(active.timer);
    active.timer = undefined;
    if (active.settled || active.suspended || active.abandoned) return;
    active.timeoutMs = timeoutMs;
    active.timer = setTimeout(() => {
      if (this.active !== active || active.settled || active.suspended || active.abandoned) return;
      active.timedOut = true;
      active.controller.abort();
    }, Math.max(1, Math.min(PROVIDER_TURN_TIMEOUT_MS, timeoutMs)));
    active.timer.unref?.();
  }

  private clearTurnTimers(active: AcpActiveTurn): void {
    if (active.timer) clearTimeout(active.timer);
    active.timer = undefined;
    if (active.parkBatchTimer) clearTimeout(active.parkBatchTimer);
    active.parkBatchTimer = undefined;
  }

  private releaseActive(active: AcpActiveTurn): void {
    this.clearTurnTimers(active);
    if (active.onAbort) {
      active.onAbort();
      active.onAbort = undefined;
    }
    if (this.active === active) this.active = undefined;
    this.armIdleTimer();
  }

  private buildOutcome(
    active: AcpActiveTurn,
    flags: { aborted?: boolean; timedOut?: boolean },
    usage?: NormalizedProviderUsage,
    snapshot?: ValidatedAgyUsage,
  ): ProviderDriverOutcome {
    return {
      text: active.text,
      truncated: active.truncated,
      ...(flags.aborted ? { aborted: true } : {}),
      ...(flags.timedOut ? { timedOut: true } : {}),
      ...(this.boundConversationId ? { conversationId: this.boundConversationId } : {}),
      activity: [...active.activity],
      ...(active.nativeDenials.length ? { nativeDenials: [...active.nativeDenials] } : {}),
      ...(usage ? { usage } : {}),
      ...(snapshot ? { usageSnapshot: snapshot } : {}),
    };
  }

  private usageFor(active: AcpActiveTurn, raw: AcpUsage | null | undefined): { usage?: NormalizedProviderUsage; snapshot?: ValidatedAgyUsage } {
    const usage = mapAcpUsage(raw);
    if (!usage) return {};
    const conversation = this.boundConversationId;
    const baseline =
      active.usageBaseline ??
      (conversation ? this.usageByConversation.get(conversation) : undefined) ??
      ZERO_USAGE_BASELINE;
    const snapshot = addUsageSnapshot(baseline, usage);
    if (conversation) this.usageByConversation.set(conversation, snapshot);
    return { usage, snapshot };
  }

  private settleDone(
    active: AcpActiveTurn,
    flags: { aborted?: boolean; timedOut?: boolean },
    usage?: NormalizedProviderUsage,
    snapshot?: ValidatedAgyUsage,
  ): void {
    if (active.settled) return;
    active.settled = true;
    this.clearTurnTimers(active);
    const end: DriverTurnEnd = { kind: "done", outcome: this.buildOutcome(active, flags, usage, snapshot) };
    if (active.suspended) {
      active.pendingTerminal = { kind: "done", end };
      return;
    }
    const phase = active.phase;
    this.releaseActive(active);
    phase?.resolve(end);
  }

  private settleError(active: AcpActiveTurn, error: Error): void {
    if (active.settled) return;
    active.settled = true;
    this.clearTurnTimers(active);
    if (active.suspended) {
      active.pendingTerminal = { kind: "error", error };
      return;
    }
    const phase = active.phase;
    this.releaseActive(active);
    phase?.reject(error);
  }

  private onPromptResolved(active: AcpActiveTurn, result: { stopReason?: string; usage?: AcpUsage | null }): void {
    const { usage, snapshot } = this.usageFor(active, result.usage);
    const cancelled = result.stopReason === "cancelled";
    if (cancelled && (active.aborted || active.timedOut)) {
      const flags = active.timedOut ? { timedOut: true } : { aborted: true };
      if (active.text) this.settleDone(active, flags, usage, snapshot);
      else this.settleError(active, new Error(active.timedOut ? "agy provider turn timed out" : "agy provider turn was cancelled"));
      return;
    }
    if (cancelled) {
      this.settleDone(active, { aborted: true }, usage, snapshot);
      return;
    }
    this.settleDone(active, {}, usage, snapshot);
  }

  private onPromptFailed(active: AcpActiveTurn, error: unknown): void {
    if (this.active !== active || active.abandoned) return;
    if (error instanceof AcpAbortError) {
      if (active.aborted || active.timedOut) {
        const flags = active.timedOut ? { timedOut: true } : { aborted: true };
        if (active.text) this.settleDone(active, flags);
        else this.settleError(active, new Error(active.timedOut ? "agy provider turn timed out" : "agy provider turn was cancelled"));
      } else {
        this.settleError(active, new Error("agy provider turn was cancelled"));
      }
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (isAgyAuthFailure(message) || AUTH_ERROR.test(message)) {
      this.settleError(active, new Error(AGY_AUTH_RECOVERY));
      return;
    }
    this.settleError(active, error instanceof Error ? error : new Error(message));
  }

  private handleStderr(text: string): void {
    const collected = collectAgyWarnings(this.stderrWarningBuffer + text, this.stderrWarnings);
    this.stderrWarningBuffer = collected.buffer;
    const active = this.active;
    if (collected.authRequired) {
      if (active && !active.settled && !active.abandoned) {
        this.pushActivity(active, AGY_AUTH_PROGRESS);
        this.settleError(active, new Error(AGY_AUTH_RECOVERY));
      }
      void this.closeClient("auth required");
      return;
    }
    if (active && !active.settled) {
      for (const warning of collected.warnings) this.pushActivity(active, `agy: ${warning}`);
    }
  }

  private handlePermission(request: AcpPermissionRequest): AcpPermissionOutcome {
    const active = this.active;
    const denyPolicy = this.currentProfile?.settingsJson !== undefined;
    const skip = this.currentProfile?.skipPermissions === true;
    // With the staged deny document, native shell/write calls fail before a
    // permission request is emitted (verified live). What still asks is the
    // generic call_mcp_tool wrapper for bridged Pi tools (and global MCP
    // servers), which the deny policy intentionally leaves open — matching the
    // stream-json bridged turn where only agy's own shell/write are denied.
    if (denyPolicy || skip) {
      const allow = request.options?.find((option) => /allow/i.test(String(option.kind ?? option.name ?? "")));
      return allow?.optionId ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" };
    }
    this.recordNativeDenial(active, request);
    const reject = request.options?.find((option) => /reject|deny/i.test(String(option.kind ?? option.name ?? "")));
    return reject?.optionId
      ? { outcome: "selected", optionId: reject.optionId }
      : { outcome: "cancelled" };
  }

  private recordNativeDenial(
    active: AcpActiveTurn | undefined,
    source: { toolCall?: { name?: string; title?: string }; toolCallId?: string; name?: string; title?: string },
  ): void {
    if (!active || active.settled) return;
    const toolCall = "toolCall" in source ? source.toolCall : source;
    const id = ("toolCallId" in source ? source.toolCallId : undefined) ?? toolCall?.name ?? toolCall?.title ?? "native";
    if (active.denialRecorded.has(id)) return;
    active.denialRecorded.add(id);
    active.nativeDenials.push({
      ...(toolCall?.name ? { action: toolCall.name } : {}),
      ...(toolCall?.title ?? toolCall?.name ? { display_name: toolCall.title ?? toolCall.name } : {}),
    });
  }

  private pushActivity(active: AcpActiveTurn, label: string): void {
    if (active.settled) return;
    if (active.seenActivity.has(label)) return;
    active.seenActivity.add(label);
    active.activity.push(label);
    if (active.activity.length > MAX_ACTIVITY_ENTRIES) active.activity.shift();
    active.onActivity?.(label);
  }

  private handleUpdate(_sessionId: string, update: AcpSessionUpdate): void {
    const active = this.active;
    if (!active || active.settled || active.abandoned) return;
    const record = update as unknown as Record<string, unknown>;
    const kind = String(record.sessionUpdate ?? "");
    const content = record.content as { type?: string; text?: string } | undefined;
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const delta = content?.type === "text" ? content.text : undefined;
      if (!delta) return;
      if (kind === "agent_message_chunk") {
        active.text += delta;
        if (active.text.length > MAX_TURN_TEXT_CHARS) {
          active.text = active.text.slice(0, MAX_TURN_TEXT_CHARS);
          active.truncated = true;
        }
        active.onText?.(delta);
      } else {
        active.onThinking?.(delta);
      }
      return;
    }
    if (kind === "config_option_update") {
      if (Array.isArray(record.configOptions)) {
        this.sessionConfigOptions = record.configOptions as AcpConfigOption[];
      }
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const id = String(record.toolCallId ?? "");
      const known = active.toolCalls.get(id) ?? {};
      const name = typeof record.name === "string" ? record.name : known.name;
      const title = typeof record.title === "string" ? record.title : known.title;
      if (id) active.toolCalls.set(id, { name, title });
      const status = typeof record.status === "string" ? record.status : undefined;
      if (status === "failed") {
        const raw = typeof record.rawOutput === "string" ? record.rawOutput : JSON.stringify(record.rawOutput ?? "");
        if (NATIVE_DENIAL.test(raw)) {
          this.recordNativeDenial(active, { toolCallId: id || undefined, name, title });
        }
      }
      const label = title ?? name;
      if (label) this.pushActivity(active, `agy: ${label}`);
    }
  }

  notifyPark(park: DriverPark): boolean {
    const active = this.active;
    if (!active || active.settled || active.suspended || !active.phase) return false;
    active.pendingParks.push(park);
    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = undefined;
    }
    if (!active.parkBatchTimer) {
      if (this.parkBatchMs <= 0) {
        this.flushParks(active);
      } else {
        active.parkBatchTimer = setTimeout(() => {
          active.parkBatchTimer = undefined;
          this.flushParks(active);
        }, this.parkBatchMs);
        active.parkBatchTimer.unref?.();
      }
    }
    return true;
  }

  private flushParks(active: AcpActiveTurn): void {
    if (this.active !== active || active.settled || active.suspended || active.abandoned) return;
    const parks = active.pendingParks.splice(0);
    if (parks.length === 0 || !active.phase) return;
    active.suspended = true;
    if (active.timer) clearTimeout(active.timer);
    active.timer = undefined;
    if (active.onAbort) {
      active.onAbort();
      active.onAbort = undefined;
    }
    const phase = active.phase;
    active.phase = undefined;
    phase.resolve({ kind: "parked", park: parks[0]!, parks });
  }

  continueTurn(options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
    onText?: (delta: string) => void;
    onThinking?: (delta: string) => void;
    onActivity?: (label: string) => void;
  }): Promise<DriverTurnEnd> {
    const active = this.active;
    if (this.closed) throw new Error("agy provider driver is closed");
    if (active?.pendingTerminal) {
      const terminal = active.pendingTerminal;
      active.pendingTerminal = undefined;
      this.releaseActive(active);
      return terminal.kind === "done" ? Promise.resolve(terminal.end) : Promise.reject(terminal.error);
    }
    if (!active || active.settled || !active.suspended) {
      throw new Error("agy provider driver has no suspended turn");
    }
    if (!this.client || !this.sessionId) throw new Error("agy provider turn lost its process while suspended");
    return new Promise<DriverTurnEnd>((resolve, reject) => {
      active.suspended = false;
      active.phase = { resolve, reject };
      if (options?.onText) active.onText = options.onText;
      if (options?.onThinking) active.onThinking = options.onThinking;
      if (options?.onActivity) active.onActivity = options.onActivity;
      this.bindSignal(active, options?.signal);
      this.armTurnTimer(active, options?.timeoutMs ?? active.timeoutMs);
    });
  }

  cancelSuspended(message: string, owner?: symbol): void {
    const active = this.active;
    if (!active || (owner !== undefined && active.owner !== owner)) return;
    active.abandoned = true;
    active.controller.abort();
    const phase = active.phase;
    this.releaseActive(active);
    phase?.reject(new Error(message));
  }

  snapshot(): ProviderDriverSnapshot {
    return {
      state: this.client ? (this.active ? "running" : "idle") : "dead",
      ...(this.boundConversationId ? { boundConversationId: this.boundConversationId } : {}),
      stats: { ...this.stats },
      lifecycle: [...this.lifecycle],
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    const active = this.active;
    if (active) {
      active.abandoned = true;
      active.controller.abort();
      const phase = active.phase;
      this.releaseActive(active);
      phase?.reject(new Error("agy provider driver was closed"));
    }
    await this.closeClient("close");
  }

  private async closeClient(reason: string): Promise<void> {
    this.clearIdleTimer();
    const client = this.client;
    this.client = undefined;
    this.sessionId = undefined;
    this.sessionConfigOptions = [];
    this.configuredKey = undefined;
    this.clientProfileKey = undefined;
    this.clientBridgeInstance = undefined;
    this.currentProfile = undefined;
    this.boundConversationId = undefined;
    if (client) {
      this.log(`close:${reason}`);
      await client.dispose().catch(() => undefined);
    }
    const denyHome = this.denyHome;
    this.denyHome = undefined;
    if (denyHome) await rm(denyHome, { recursive: true, force: true }).catch(() => undefined);
  }

  private async openClient(profile: ProviderDriverProfile, resumeConversationId?: string): Promise<void> {
    if (profile.lean) {
      throw new Error(
        "Lean mode is only implemented for the stream-json provider engine. Run /agy lean off or /agy engine stream-json.",
      );
    }
    const mcpServers = await readBridgeMcpServers(profile.bridgeDir);
    const args = ["acp", "--add-dir", profile.dir];
    if (profile.imageRoot) args.push("--add-dir", profile.imageRoot);
    let denyHome: string | undefined;
    if (profile.settingsJson) {
      denyHome = await stageDenyGeminiDir(profile.settingsJson);
      args.push("--gemini-dir", denyHome);
    } else if (profile.skipPermissions) {
      args.push("--dangerously-skip-permissions");
    }
    this.denyHome = denyHome;
    this.currentProfile = profile;
    this.stderrWarnings.clear();
    this.stderrWarningBuffer = "";
    const client = new AcpClient({
      command: "agy",
      args,
      cwd: profile.dir,
      requestTimeoutMs: 120_000,
      abortGraceMs: 5_000,
      onSessionUpdate: (sessionId, update) => this.handleUpdate(sessionId, update),
      onPermissionRequest: (request) => this.handlePermission(request),
      onStderr: (text) => this.handleStderr(text),
    });
    this.client = client;
    this.stats.spawns += 1;
    this.log(`spawn:${profile.dir}`);
    try {
      await client.initialize({ name: "pi-agy", version: "1.0.0" });
      let session: Record<string, unknown>;
      if (resumeConversationId) {
        try {
          session = await client.request<Record<string, unknown>>("session/load", {
            cwd: profile.dir,
            sessionId: resumeConversationId,
            mcpServers,
          });
          this.boundConversationId = resumeConversationId;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (isAgyAuthFailure(message) || AUTH_ERROR.test(message)) throw error;
          session = await client.request<Record<string, unknown>>("session/new", {
            cwd: profile.dir,
            mcpServers,
          });
          this.boundConversationId = String(session.sessionId);
        }
      } else {
        session = await client.request<Record<string, unknown>>("session/new", {
          cwd: profile.dir,
          mcpServers,
        });
        this.boundConversationId = String(session.sessionId);
      }
      this.sessionId = this.boundConversationId;
      this.sessionConfigOptions = Array.isArray(session.configOptions)
        ? (session.configOptions as AcpConfigOption[])
        : [];
      this.clientProfileKey = profileKey(profile);
      this.clientBridgeInstance = profile.bridgeInstance;
      this.configuredKey = undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.closeClient("startup failed");
      if (isAgyAuthFailure(message) || AUTH_ERROR.test(message)) throw new Error(AGY_AUTH_RECOVERY);
      throw error instanceof Error ? error : new Error(message);
    }
  }

  private async applyProfileConfig(profile: ProviderDriverProfile): Promise<void> {
    const key = profileKey(profile);
    if (this.configuredKey === key || !this.client || !this.sessionId) return;
    const modelOption = this.sessionConfigOptions.find((option) => option.id === "model");
    const modelValues = (modelOption?.options ?? [])
      .map((option) => String(option.value ?? ""))
      .filter(Boolean);
    let base = profile.fullModel;
    let matched: string | undefined;
    for (const value of modelValues) {
      if (profile.fullModel === value || profile.fullModel.startsWith(`${value}-`)) {
        if (!matched || value.length > matched.length) matched = value;
      }
    }
    if (matched) base = matched;
    if (modelOption && matched && modelOption.currentValue !== base) {
      await this.client.setConfigOption(this.sessionId, "model", base);
    }
    let effort = profile.effort;
    if (!effort && matched && profile.fullModel.startsWith(`${matched}-`)) {
      effort = profile.fullModel.slice(matched.length + 1) as ProviderDriverProfile["effort"];
    }
    const thoughtOption = this.sessionConfigOptions.find((option) => option.id === "thought_level");
    const thoughtValues = (thoughtOption?.options ?? [])
      .map((option) => String(option.value ?? ""))
      .filter(Boolean);
    if (thoughtOption && effort && thoughtValues.includes(effort) && thoughtOption.currentValue !== effort) {
      await this.client.setConfigOption(this.sessionId, "thought_level", effort);
    }
    this.configuredKey = key;
  }
}
