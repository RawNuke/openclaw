// Live regression proof for #111010/#118534: a detached native Codex worker must
// keep reaching OpenClaw policy through the native hook relay after its spawning
// parent turn ends. The old turn-scoped route unregistered ~10s after parent
// release, so the worker's next PreToolUse failed closed. Boots the real bundled
// app-server binary against the ambient Codex CLI auth.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { EmbeddedRunAttemptParams } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "openclaw/plugin-sdk/hook-runtime";
import { createMockPluginRegistry } from "openclaw/plugin-sdk/plugin-test-runtime";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import type { PluginHookToolContext } from "openclaw/plugin-sdk/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCodexAppServerRuntimeOptions } from "./config.js";
import {
  clearCodexNativeHookRelayOwnersForTests,
  codexNativeHookRelayLeaseTesting,
} from "./native-hook-relay.js";
import type { CodexModelListResponse } from "./protocol.js";
import { runCodexAppServerAttempt } from "./run-attempt.js";
import { createCodexTestBindingStore } from "./session-binding.test-helpers.js";
import { createIsolatedCodexAppServerClient } from "./shared-client.js";

const LIVE =
  process.env.OPENCLAW_LIVE_TEST === "1" &&
  process.env.OPENCLAW_LIVE_CODEX_NATIVE_HOOK_RELAY === "1";
const describeLive = LIVE ? describe : describe.skip;

// `features.multi_agent` is already Codex's default, but it selects V1, whose
// `spawn_agent` is deferred behind `tool_search` on every shipped model. V2 forces
// the tool into the direct list ahead of the model catalog's own selector, which is
// the only reliable way to make a spawn happen on a single scripted turn.
const CODEX_MULTI_AGENT_ARGS = [
  "app-server",
  "--listen",
  "stdio://",
  "-c",
  "features.multi_agent_v2=true",
];
/** Must exceed the relay's 10s unregister grace so a turn-scoped route would be gone. */
const POST_PARENT_OBSERVATION_MS = 45_000;
// One call past the old grace already proves the regression: the turn-scoped
// route rejected every call there. Requiring more only adds model-pacing flake.
const MIN_POST_RELEASE_WORKER_CALLS = 1;

type RelayHookCall = {
  atMs: number;
  toolName: string;
};

const FAIL_CLOSED_MARKERS = [
  "native hook relay unavailable",
  "native hook relay not found",
  "blocked by pretooluse",
] as const;

afterEach(() => {
  // A failed run must not leave a route's renewal timer and bridge server alive
  // in the single-worker live shard.
  clearCodexNativeHookRelayOwnersForTests();
  resetGlobalHookRunner();
  vi.unstubAllEnvs();
});

describeLive("Codex native hook relay worker lifetime", () => {
  it("keeps a detached worker's tool calls reaching OpenClaw policy after parent release", async () => {
    await withTempDir("openclaw-codex-native-hook-relay-", async (rootInput) => {
      // Prod resolvers canonicalize paths; macOS `/var` -> `/private/var` otherwise
      // makes workspace-containment assertions diverge from Linux CI.
      const root = await fs.realpath(rootInput);
      const workspace = path.join(root, "workspace");
      const agentDir = path.join(root, "agent");
      await fs.mkdir(workspace, { recursive: true });
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      // Copy rather than point at the operator's Codex home: the app-server
      // rotates refresh tokens in place, and this suite must never write there.
      const codexHome = await stageCodexHomeCopy(root);
      vi.stubEnv("CODEX_HOME", codexHome);

      // `homeScope: "user"` points the app-server at the staged CODEX_HOME above, so
      // it authenticates itself from that `auth.json` instead of OpenClaw's
      // agent-scoped auth store, which would need a Platform API key.
      const pluginConfig = { appServer: { homeScope: "user", args: CODEX_MULTI_AGENT_ARGS } };
      const runtime = resolveCodexAppServerRuntimeOptions({ pluginConfig, env: {} });
      const client = await createIsolatedCodexAppServerClient({
        startOptions: runtime.start,
        agentDir,
        authProfileId: null,
        timeoutMs: 120_000,
      });
      try {
        const listed = await client.request<CodexModelListResponse>(
          "model/list",
          { limit: 100, cursor: null, includeHidden: false },
          { timeoutMs: 60_000 },
        );
        const modelId =
          listed.data.find((model) => model.isDefault)?.model ?? listed.data[0]?.model;
        if (!modelId) {
          throw new Error("Codex model/list returned no models");
        }

        // Every entry here proves one native tool call resolved its relay id: the
        // hook only runs when the gateway answered PreToolUse for that worker.
        const relayHookCalls: RelayHookCall[] = [];
        initializeGlobalHookRunner(
          createMockPluginRegistry([
            {
              hookName: "before_tool_call",
              handler: async (event, ctx) => {
                const hookContext = ctx as PluginHookToolContext;
                relayHookCalls.push({
                  atMs: Date.now(),
                  toolName: hookContext.toolName ?? readEventToolName(event),
                });
                return undefined;
              },
            },
          ]),
        );

        const agentEvents: Array<{ atMs: number; stream: string; data: Record<string, unknown> }> =
          [];
        const params = {
          sessionId: "native-hook-relay-session",
          sessionKey: "agent:native-hook-relay:main",
          sessionFile: path.join(root, "session.jsonl"),
          workspaceDir: workspace,
          cwd: workspace,
          agentDir,
          provider: "codex",
          modelId,
          model: {
            id: modelId,
            name: modelId,
            provider: "codex",
            api: "openai-chatgpt-responses",
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 8_000,
            compat: { supportsTools: false },
          },
          prompt: [
            "You must use the Codex native spawn_agent tool exactly once before replying.",
            "If spawn_agent is not directly listed, load it with tool_search first.",
            "Give the spawned agent this exact task: 'Using your shell tool, run these commands one at a time in order: date, sleep 10, date, sleep 10, date, sleep 10, date, sleep 10, date. Then reply with exactly WORKER-DONE.'",
            "Do NOT wait for the spawned agent and do NOT call wait_agent.",
            "Immediately after spawn_agent returns, reply with exactly PARENT-SPAWNED.",
          ].join("\n"),
          runId: "native-hook-relay-run",
          contextTokenBudget: 150_000,
          contextWindowInfo: {
            tokens: 150_000,
            referenceTokens: 200_000,
            source: "agentContextTokens",
          },
          thinkLevel: "medium",
          disableTools: false,
          config: { tools: { web: { search: { enabled: false } } } },
          timeoutMs: 180_000,
          trigger: "user",
          oneShotCliRun: false,
          senderIsOwner: true,
          authStorage: {},
          authProfileStore: { version: 1, profiles: {} },
          modelRegistry: {},
          onAgentEvent: (event: { stream: string; data: Record<string, unknown> }) => {
            agentEvents.push({ atMs: Date.now(), ...event });
          },
        } as unknown as EmbeddedRunAttemptParams;

        const result = await runCodexAppServerAttempt(params, {
          bindingStore: createCodexTestBindingStore(),
          pluginConfig,
          nativeHookRelay: { enabled: true, events: ["pre_tool_use"] },
          clientFactory: async () => client,
        });
        // Parent cleanup (`run-attempt-cleanup.ts`) has run by now, so its
        // `releaseParent` already landed; only worker claims can hold the route.
        const parentReleasedAtMs = Date.now();
        expect(result.terminal.kind, JSON.stringify(result.terminal)).toBe("ok");
        const parentCallCount = relayHookCalls.length;
        expect(
          parentCallCount,
          "parent turn made no native tool call, so spawn_agent never ran",
        ).toBeGreaterThan(0);

        // The old turn-scoped route was unregistered ~10s after this point, so any
        // call landing beyond the grace window is the regression's proof.
        await delay(POST_PARENT_OBSERVATION_MS);
        const postReleaseCalls = relayHookCalls
          .slice(parentCallCount)
          .filter((call) => call.atMs > parentReleasedAtMs + 15_000);
        expect(
          postReleaseCalls.length,
          `worker tool calls after parent release + 15s; timeline=${JSON.stringify(
            relayHookCalls.map((call) => ({
              atMs: call.atMs - parentReleasedAtMs,
              toolName: call.toolName,
            })),
          )}`,
        ).toBeGreaterThanOrEqual(MIN_POST_RELEASE_WORKER_CALLS);
        // A healthy relay hook reports `statusMessage: "OpenClaw native hook relay"`,
        // so only the fail-closed texts count as regressions here. Bucketed by
        // release time: a post-release match alone falsifies the worker-lifetime
        // claim, while a pre-release match is parent-turn startup noise (the
        // bridge record publishes asynchronously) and diagnosably different.
        const failClosedEvents = agentEvents.flatMap((event) => {
          const serialized = JSON.stringify(event.data).toLowerCase();
          const marker = FAIL_CLOSED_MARKERS.find((text) => serialized.includes(text));
          return marker ? [{ atMsFromParentRelease: event.atMs - parentReleasedAtMs, marker }] : [];
        });
        expect(
          failClosedEvents.filter((event) => event.atMsFromParentRelease > 0),
          `post-release fail-closed events; all=${JSON.stringify(failClosedEvents)}`,
        ).toEqual([]);
        expect(
          failClosedEvents,
          `parent-turn fail-closed events; all=${JSON.stringify(failClosedEvents)}`,
        ).toEqual([]);

        // Live lanes disable console interception so the operator can read the
        // relative timeline that this proof is actually about.
        console.info(
          `[native-hook-relay-live] parentCalls=${parentCallCount} timeline=${JSON.stringify(
            relayHookCalls.map((call) => ({
              atMsFromParentRelease: call.atMs - parentReleasedAtMs,
              toolName: call.toolName,
            })),
          )}`,
        );

        // The route is worker-lifetime-owned, so it unregisters once the last
        // worker claim settles rather than at parent release.
        const releaseDeadline = Date.now() + 240_000;
        while (codexNativeHookRelayLeaseTesting.ownerCount() > 0 && Date.now() < releaseDeadline) {
          await delay(2_000);
        }
        expect(codexNativeHookRelayLeaseTesting.ownerCount()).toBe(0);
      } finally {
        await client.closeAndWait();
      }
    });
  }, 900_000);
});

/**
 * Stages a private Codex home holding the ambient CLI credentials plus the
 * feature flag that exposes `spawn_agent`; the app-server reads both natively.
 */
async function stageCodexHomeCopy(root: string): Promise<string> {
  const source = path.join(os.homedir(), ".codex");
  const target = path.join(root, "codex-home");
  await fs.mkdir(target, { recursive: true });
  const auth = await fs.readFile(path.join(source, "auth.json"), "utf8").catch(() => undefined);
  if (!auth) {
    throw new Error("live Codex auth requires ~/.codex/auth.json from `codex login`");
  }
  await fs.writeFile(path.join(target, "auth.json"), auth, { mode: 0o600 });
  // The operator's config.toml is deliberately not copied: this run's thread
  // behavior comes from CODEX_MULTI_AGENT_ARGS, so the home stays hermetic.
  return target;
}

function readEventToolName(event: unknown): string {
  if (!event || typeof event !== "object") {
    return "unknown";
  }
  const toolName = (event as { toolName?: unknown }).toolName;
  return typeof toolName === "string" ? toolName : "unknown";
}
