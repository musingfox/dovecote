/**
 * SetupWizardWritesChannelToKv contract tests — the wizard's channel step
 * provisions `channel:<id>` KV records instead of pushing a JSON array into a
 * worker secret.
 */
import { test, expect } from "bun:test";
import {
  CHANNEL_SKIP_WARNING,
  collectChannelRecords,
  provisionChannels,
} from "../../scripts/setup-wizard.js";
import { makeCfKv, type CfRunner } from "../../scripts/lib/cf-kv.js";

function recordingRunner(): {
  runner: CfRunner;
  calls: string[][];
  inputs: (string | undefined)[];
} {
  const calls: string[][] = [];
  const inputs: (string | undefined)[] = [];
  const runner: CfRunner = (args, input) => {
    calls.push(args);
    inputs.push(input);
    return { code: 0 };
  };
  return { runner, calls, inputs };
}

test("SetupWizardWritesChannelToKv T1: one telegram answer becomes one canonical channel record", () => {
  expect(collectChannelRecords({ telegram: { id: "ops", botToken: "t", chatId: "c" } })).toEqual([
    {
      key: "channel:telegram-ops",
      value: '{"service":"telegram","id":"ops","botToken":"t","chatId":"c"}',
    },
  ]);
});

test("SetupWizardWritesChannelToKv T2: configuring both services yields both keys", () => {
  const writes = collectChannelRecords({
    telegram: { id: "ops", botToken: "t", chatId: "c" },
    discord: { id: "ops", webhookUrl: "https://discord.com/api/webhooks/1/t" },
  });
  expect(writes.map((w) => w.key)).toEqual(["channel:telegram-ops", "channel:discord-ops"]);
});

test("SetupWizardWritesChannelToKv T3: skipping the step provisions nothing", () => {
  expect(collectChannelRecords({})).toEqual([]);
});

test("SetupWizardWritesChannelToKv T4: provisioning writes one KV put with the record on stdin and never touches a secret", async () => {
  const { runner, calls, inputs } = recordingRunner();
  const writes = collectChannelRecords({ telegram: { id: "ops", botToken: "t", chatId: "c" } });
  const ids = await provisionChannels(writes, makeCfKv("staging", runner));

  expect(ids).toEqual(["telegram-ops"]);
  expect(calls.filter((argv) => argv.join(" ").includes("secret"))).toHaveLength(0);
  const puts = calls.filter((argv) => argv.includes("put"));
  expect(puts).toHaveLength(1);
  expect(puts[0]![3]).toBe("channel:telegram-ops");
  expect(puts[0]).toContain("--namespace-id");
  expect(inputs[0]).toBe(writes[0]!.value);
  expect(calls.flat()).not.toContain(writes[0]!.value);
});

test("SetupWizardWritesChannelToKv T5: the skip warning points at channel:add and names no env var", () => {
  expect(CHANNEL_SKIP_WARNING).toContain("channel:add");
  expect(CHANNEL_SKIP_WARNING).not.toContain("INSTANCES");
});

test("SetupWizardWritesChannelToKv: an uppercase instance id is lowercased by the wizard", () => {
  expect(collectChannelRecords({ telegram: { id: "Ops", botToken: "t", chatId: "c" } })).toEqual([
    {
      key: "channel:telegram-ops",
      value: '{"service":"telegram","id":"ops","botToken":"t","chatId":"c"}',
    },
  ]);
});

test("SetupWizardWritesChannelToKv: a bad webhook host warns with the bare reason and skips that service only", () => {
  const warnings: string[] = [];
  const writes = collectChannelRecords(
    {
      telegram: { id: "ops", botToken: "t", chatId: "c" },
      discord: { id: "ops", webhookUrl: "https://evil.example/api/webhooks/1/t" },
    },
    (m) => warnings.push(m)
  );
  expect(writes.map((w) => w.key)).toEqual(["channel:telegram-ops"]);
  expect(warnings.join("\n")).toContain("invalid webhookUrl");
});

test("SetupWizardWritesChannelToKv: an id the reader would reject warns instead of writing an unreachable record", () => {
  const warnings: string[] = [];
  const writes = collectChannelRecords(
    { telegram: { id: "bad id", botToken: "t", chatId: "c" } },
    (m) => warnings.push(m)
  );
  expect(writes).toEqual([]);
  expect(warnings.join("\n")).toContain("invalid id");
});

test("SetupWizardWritesChannelToKv: a failing cf put surfaces as a rejection, not a silent success", async () => {
  const runner: CfRunner = () => ({ code: 1, stderr: "boom" });
  const writes = collectChannelRecords({ telegram: { id: "ops", botToken: "t", chatId: "c" } });
  await expect(provisionChannels(writes, makeCfKv("staging", runner))).rejects.toThrow(
    /channel:telegram-ops/
  );
});
