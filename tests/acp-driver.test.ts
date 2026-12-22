import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { AcpProviderDriver } from "../extensions/lib/provider-acp.js";
import type { ProviderDriverProfile, ProviderDriverTurn } from "../extensions/lib/provider-driver.js";

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-agy-acp-agent.mjs", import.meta.url));

let root: string;
let oldPath: string | undefined;
let oldHome: string | undefined;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "pi-agy-acp-driver-"));
  const bin = path.join(root, "bin");
  await mkdir(bin, { recursive: true });
  const wrapper = path.join(bin, "agy");
  await writeFile(wrapper, `#!/bin/sh\nexec node ${JSON.stringify(FAKE_AGENT)} "$@"\n`);
  await chmod(wrapper, 0o755);
  oldPath = process.env.PATH;
  oldHome = process.env.HOME;
  process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
  process.env.FAKE_ACP_LOG = path.join(root, "agent.log");
});

after(async () => {
  if (oldPath === undefined) delete process.env.PATH;
  else process.env.PATH = oldPath;
  if (oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = oldHome;
  delete process.env.FAKE_ACP_LOG;
  await rm(root, { recursive: true, force: true });
});

function profile(dir: string, overrides: Partial<ProviderDriverProfile> = {}): ProviderDriverProfile {
  return {
    dir,
    fullModel: "fake-model-high",
    skipPermissions: true,
    ...overrides,
  };
}

function turn(prompt: string, overrides: Partial<ProviderDriverTurn> = {}): ProviderDriverTurn {
  return {
    prompt,
    signal: new AbortController().signal,
    timeoutMs: 10_000,
    ...overrides,
  };
}

async function readLog(file: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(file, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("ACP driver runs a turn, configures model/thinking, and maps exact usage", async () => {
  const dir = await mkdtemp(path.join(root, "work-"));
  const log = path.join(root, "basic.log");
  process.env.FAKE_ACP_LOG = log;
  const driver = new AcpProviderDriver();
  const chunks: string[] = [];
  try {
    const end = await driver.turn(profile(dir, { fullModel: "fake-other-high" }), turn("hello", { onText: (delta) => chunks.push(delta) }));
    assert.equal(end.kind, "done");
    if (end.kind !== "done") return;
    assert.equal(end.outcome.text, "ACP OK");
    assert.deepEqual(chunks, ["ACP ", "OK"]);
    assert.equal(end.outcome.conversationId, "fake-new-session");
    assert.equal(end.outcome.usage?.input, 100);
    assert.equal(end.outcome.usage?.output, 20);
    assert.equal(end.outcome.usage?.cacheRead, 30);
    assert.equal(end.outcome.usage?.reasoning, 5);
    assert.equal(end.outcome.usage?.totalTokens, 150);
    assert.deepEqual(end.outcome.usageSnapshot, {
      input: 100,
      output: 20,
      cacheRead: 30,
      thinking: 5,
    });
  } finally {
    await driver.close();
  }
  const entries = await readLog(log);
  const start = entries.find((entry) => entry.event === "start");
  assert.ok(Array.isArray(start?.args) && start.args.includes("acp"));
  assert.ok(start?.args.includes("--add-dir"));
  assert.ok(start?.args.includes("--dangerously-skip-permissions"));
  const configSets = entries.filter((entry) => entry.method === "session/set_config_option");
  assert.equal(configSets.length, 2);
  assert.deepEqual(configSets.map((entry) => (entry.params as { configId: string }).configId), ["model", "thought_level"]);
  assert.equal((configSets[0]!.params as { value: string }).value, "fake-other");
  assert.equal((configSets[1]!.params as { value: string }).value, "high");
  const sessionNew = entries.find((entry) => entry.method === "session/new");
  assert.ok(sessionNew, "session/new was sent");
});

test("ACP driver resumes a conversation via session/load and reuses the client", async () => {
  const dir = await mkdtemp(path.join(root, "work-"));
  const log = path.join(root, "resume.log");
  process.env.FAKE_ACP_LOG = log;
  const driver = new AcpProviderDriver();
  try {
    const first = await driver.turn(profile(dir), turn("one"));
    assert.equal(first.kind, "done");
    const second = await driver.turn(
      profile(dir),
      turn("two", { resumeConversationId: "fake-new-session" }),
    );
    assert.equal(second.kind, "done");
    if (second.kind === "done") assert.equal(second.outcome.conversationId, "fake-new-session");

    const third = await driver.turn(
      profile(dir),
      turn("three", { resumeConversationId: "some-other-session" }),
    );
    assert.equal(third.kind, "done");
    if (third.kind === "done") assert.equal(third.outcome.conversationId, "some-other-session");
  } finally {
    await driver.close();
  }
  const entries = await readLog(log);
  const starts = entries.filter((entry) => entry.event === "start");
  assert.equal(starts.length, 2, "same-session turn reused, other-session turn recycled");
  const loads = entries.filter((entry) => entry.method === "session/load");
  assert.equal(loads.length, 1);
  assert.equal((loads[0]!.params as { sessionId: string }).sessionId, "some-other-session");
});

test("ACP driver stages deny rules into a private gemini-dir and allows bridged permission requests", async () => {
  const dir = await mkdtemp(path.join(root, "work-"));
  const home = path.join(root, "home-deny");
  await mkdir(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
  await writeFile(
    path.join(home, ".gemini", "antigravity-cli", "settings.json"),
    JSON.stringify({ permissions: { allow: ["read_file(*)"], deny: ["custom_rule(*)"] }, theme: "dark" }),
  );
  await writeFile(path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "not-a-real-token");
  process.env.HOME = home;
  const log = path.join(root, "deny.log");
  process.env.FAKE_ACP_LOG = log;
  const driver = new AcpProviderDriver();
  try {
    const settingsJson = JSON.stringify({ permissions: { allow: ["read_file(*)"], deny: ["custom_rule(*)", "command(*)", "write_file(*)"] } });
    const end = await driver.turn(
      profile(dir, { settingsJson, skipPermissions: false }),
      turn("PERMISSION_DENY please try a command"),
    );
    assert.equal(end.kind, "done");
    if (end.kind !== "done") return;
    assert.ok(end.outcome.nativeDenials?.some((entry) => entry.action === "run_command"));

    const entries = await readLog(log);
    const start = entries.find((entry) => entry.event === "start");
    const args = start?.args as string[];
    assert.ok(args.includes("--gemini-dir"));
    assert.ok(!args.includes("--dangerously-skip-permissions"));
    const stagedDir = args[args.indexOf("--gemini-dir") + 1];
    assert.ok(stagedDir);
    assert.equal(await readFile(path.join(stagedDir!, "antigravity-cli", "antigravity-oauth-token"), "utf8").catch(() => ""), "not-a-real-token");
    const stagedSettings = JSON.parse(await readFile(path.join(stagedDir!, "antigravity-cli", "settings.json"), "utf8"));
    assert.deepEqual(stagedSettings.permissions.deny, ["custom_rule(*)", "command(*)", "write_file(*)"]);
    assert.equal(stagedSettings.theme, "dark");
    const permission = entries.find((entry) => entry.event === "permission");
    assert.deepEqual(permission?.response, { outcome: { outcome: "selected", optionId: "allow" } });
  } finally {
    await driver.close();
    process.env.HOME = oldHome;
  }
});

test("ACP driver maps a denied native tool call to nativeDenials", async () => {
  const dir = await mkdtemp(path.join(root, "work-"));
  process.env.FAKE_ACP_LOG = path.join(root, "denied.log");
  const driver = new AcpProviderDriver();
  try {
    const end = await driver.turn(profile(dir), turn("PERMISSION_DENY"));
    assert.equal(end.kind, "done");
    if (end.kind === "done") {
      assert.deepEqual(end.outcome.nativeDenials, [{ action: "run_command", display_name: "printf x" }]);
    }
  } finally {
    await driver.close();
  }
});
