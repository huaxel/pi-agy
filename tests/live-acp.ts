/**
 * Live ACP engine verification (opt-in, spends a few small inference turns).
 *
 * Proves the ACP driver against the real `agy acp`: text turn + exact usage,
 * session/load resume with reuse, and a bridged Pi-tool park/resume through the
 * loopback MCP bridge. Usage: `npm run test:acp` (optional: `-- <model-id>`).
 */
import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import { mkdir, mkdtemp, rm } from "node:fs/promises";

import { AcpProviderDriver } from "../extensions/lib/provider-acp.js";
import { agySettingsPath, readAgyUserPermissions } from "../extensions/lib/permissions.js";
import { buildProviderPermissionSettings } from "../extensions/lib/provider.js";
import { startMcpBridge } from "../extensions/lib/provider-mcp.js";
import { discoverLiveModel } from "./live-model.js";

const root = await mkdtemp(path.join(os.tmpdir(), "pi-agy-live-acp-"));
const dir = path.join(root, "work");
const agentDir = path.join(root, "agent");
await mkdir(dir, { recursive: true });
await mkdir(agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
const bridge = await startMcpBridge(dir, { idleSweep: "manual" });
if (!bridge) throw new Error("bridge did not start");
const driver = new AcpProviderDriver({ idleMs: 60_000 });
const controller = new AbortController();
try {
  const model = process.argv[2] ?? (await discoverLiveModel(dir, controller.signal, 120_000));
  const profile = { dir, fullModel: model, skipPermissions: false };

  const first = await driver.turn(profile, {
    prompt: "Reply with only the single word: ok",
    signal: controller.signal,
    timeoutMs: 120_000,
  });
  assert.equal(first.kind, "done");
  if (first.kind !== "done") throw new Error("unreachable");
  assert.ok(first.outcome.text.toLowerCase().includes("ok"));
  assert.ok(first.outcome.usage && first.outcome.usage.totalTokens > 0);
  assert.ok(first.outcome.conversationId);

  const second = await driver.turn(profile, {
    prompt: "Reply with only the single word: again",
    resumeConversationId: first.outcome.conversationId,
    signal: controller.signal,
    timeoutMs: 120_000,
  });
  assert.equal(second.kind, "done");
  if (second.kind !== "done") throw new Error("unreachable");
  assert.ok(second.outcome.text.toLowerCase().includes("again"));
  assert.equal(second.outcome.conversationId, first.outcome.conversationId);

  bridge.setTools([
    {
      name: "probe_tool",
      piName: "probe_tool",
      description: "Echo text back to the caller.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    },
  ]);
  bridge.setParkHandler((park) => driver.notifyPark(park));
  const settingsJson = buildProviderPermissionSettings(readAgyUserPermissions(agySettingsPath()));
  const bridgedProfile = {
    ...profile,
    bridgeDir: bridge.configDir,
    bridgeInstance: Symbol(),
    bridgeTools: "live-test",
    settingsJson,
  };
  const parked = await driver.turn(bridgedProfile, {
    prompt:
      'Call the MCP tool probe_tool with arguments {"text":"hello from agy"} and reply with its returned text. Do not use shell or file tools.',
    signal: controller.signal,
    timeoutMs: 180_000,
  });
  assert.equal(parked.kind, "parked");
  if (parked.kind !== "parked") throw new Error("unreachable");
  assert.equal(parked.park.toolName, "probe_tool");
  assert.equal(parked.park.args.text, "hello from agy");
  bridge.completePark(parked.park.callId, { text: "PI-TOOL-RESULT: hello from agy", isError: false });
  const resumed = await driver.continueTurn({ signal: controller.signal, timeoutMs: 180_000 });
  assert.equal(resumed.kind, "done");
  if (resumed.kind !== "done") throw new Error("unreachable");
  assert.ok(resumed.outcome.text.includes("PI-TOOL-RESULT"));
  assert.equal(resumed.outcome.nativeDenials, undefined);
  console.log("live ACP provider verified");
} finally {
  await driver.close();
  await bridge.stop();
  await rm(root, { recursive: true, force: true });
}
