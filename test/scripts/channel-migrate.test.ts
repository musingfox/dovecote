/**
 * ChannelMigrateWritesKvRecords contract tests.
 *
 * `planMigration` is the pure core; `runChannelMigrate` is driven in-process
 * with a recording runner so every cf argv the command would emit is
 * asserted without spawning anything.
 */
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  planMigration,
  runChannelMigrate,
  type MigrateIo,
} from "../../scripts/channel-migrate.js";
import type { CfRunner } from "../../scripts/lib/cf-kv.js";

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

function io(input: unknown): {
  io: MigrateIo;
  out: string[];
  err: string[];
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (m) => out.push(m),
      err: (m) => err.push(m),
      readInput: async () => JSON.stringify(input),
    },
  };
}

const TELEGRAM_DEFAULT = '{"service":"telegram","id":"default","botToken":"t","chatId":"c"}';

test("ChannelMigrateWritesKvRecords T1: a telegram entry plans one canonical channel: key", () => {
  const plan = planMigration({
    telegram: [{ id: "default", botToken: "t", chatId: "c" }],
  });
  expect(plan).toEqual({
    writes: [{ key: "channel:telegram-default", value: TELEGRAM_DEFAULT }],
  });
});

test("ChannelMigrateWritesKvRecords T2: the raw env-var string body plans identically to a real array", () => {
  const fromString = planMigration({
    telegram: '[{"id":"default","botToken":"t","chatId":"c"}]',
  });
  const fromArray = planMigration({
    telegram: [{ id: "default", botToken: "t", chatId: "c" }],
  });
  expect(fromString).toEqual(fromArray);
  expect(fromString).toEqual({
    writes: [{ key: "channel:telegram-default", value: TELEGRAM_DEFAULT }],
  });
});

test("ChannelMigrateWritesKvRecords T3: an uppercase id is lowercased by the writer, in the key and in the record", () => {
  const plan = planMigration({
    telegram: [{ id: "Ops", botToken: "t", chatId: "c" }],
  });
  expect(plan).toEqual({
    writes: [
      {
        key: "channel:telegram-ops",
        value: '{"service":"telegram","id":"ops","botToken":"t","chatId":"c"}',
      },
    ],
  });
});

test("ChannelMigrateWritesKvRecords T4: one bad entry blocks the whole run — errors name the key and nothing is written", async () => {
  const input = {
    telegram: [{ id: "a", botToken: "t", chatId: "c" }],
    discord: [{ id: "b" }],
  };
  const plan = planMigration(input);
  expect("errors" in plan).toBe(true);
  const errors = (plan as { errors: string[] }).errors;
  expect(errors.some((e) => e.includes("channel:discord-b"))).toBe(true);

  const { runner, calls } = recordingRunner();
  const h = io(input);
  const code = await runChannelMigrate(["--env", "staging"], runner, h.io);
  expect(code).toBe(1);
  expect(calls).toHaveLength(0);
});

test("ChannelMigrateWritesKvRecords T5: an empty document plans nothing and the command still exits 0", async () => {
  expect(planMigration({})).toEqual({ writes: [] });

  const { runner, calls } = recordingRunner();
  const h = io({});
  const code = await runChannelMigrate(["--env", "staging"], runner, h.io);
  expect(code).toBe(0);
  expect(calls).toHaveLength(0);
  expect(h.out.join("\n")).toContain("nothing to write");
});

test("ChannelMigrateWritesKvRecords T6: re-running the same input emits the identical cf argv sequence", async () => {
  const input = {
    telegram: [{ id: "default", botToken: "t", chatId: "c" }],
    discord: [{ id: "ops", webhookUrl: "https://discord.com/api/webhooks/1/t" }],
  };

  const first = recordingRunner();
  expect(await runChannelMigrate(["--env", "staging"], first.runner, io(input).io)).toBe(0);

  const second = recordingRunner();
  expect(await runChannelMigrate(["--env", "staging"], second.runner, io(input).io)).toBe(0);

  expect(second.calls).toEqual(first.calls);
  expect(second.inputs).toEqual(first.inputs);
  expect(first.calls).toHaveLength(2);
});

test("ChannelMigrateWritesKvRecords: each record travels on stdin to the namespace-addressed put, never in argv", async () => {
  const { runner, calls, inputs } = recordingRunner();
  const h = io({ telegram: [{ id: "default", botToken: "t", chatId: "c" }] });
  expect(await runChannelMigrate(["--env", "production"], runner, {
    ...h.io,
    ask: async () => "production",
  })).toBe(0);
  expect(calls).toEqual([
    [
      "kv",
      "keys",
      "put",
      "channel:telegram-default",
      "--namespace-id",
      "371678f8ea88456eb1bf37b13fe265a7",
      "--file",
      "/dev/stdin",
    ],
  ]);
  expect(inputs).toEqual([TELEGRAM_DEFAULT]);
});

test("ChannelMigrateWritesKvRecords T7: --dry-run issues no put at all", async () => {
  const { runner, calls } = recordingRunner();
  const h = io({ telegram: [{ id: "default", botToken: "t", chatId: "c" }] });
  const code = await runChannelMigrate(["--env", "staging", "--dry-run"], runner, h.io);
  expect(code).toBe(0);
  expect(calls.filter((argv) => argv.includes("put"))).toHaveLength(0);
  expect(calls).toHaveLength(0);
  expect(h.out.join("\n")).toContain("channel:telegram-default");
});

test("ChannelMigrateWritesKvRecords T8: a missing --env refuses to run and writes nothing", async () => {
  const { runner, calls } = recordingRunner();
  const h = io({ telegram: [{ id: "default", botToken: "t", chatId: "c" }] });
  const code = await runChannelMigrate([], runner, h.io);
  expect(code).toBe(1);
  expect(calls).toHaveLength(0);
  expect(h.err.join("\n")).toContain("--env");
});

test("ChannelMigrateWritesKvRecords T8b: an --env that is not staging/production refuses to run", async () => {
  const { runner, calls } = recordingRunner();
  const h = io({ telegram: [{ id: "default", botToken: "t", chatId: "c" }] });
  const code = await runChannelMigrate(["--env", "dev"], runner, h.io);
  expect(code).toBe(1);
  expect(calls).toHaveLength(0);
});

test("ChannelMigrateWritesKvRecords T9: every put targets the deployed namespace of the chosen env", async () => {
  const { runner, calls } = recordingRunner();
  const h = io({
    telegram: [{ id: "default", botToken: "t", chatId: "c" }],
    discord: [{ id: "ops", webhookUrl: "https://discord.com/api/webhooks/1/t" }],
  });
  const code = await runChannelMigrate(["--env", "production"], runner, {
    ...h.io,
    ask: async () => "production",
  });
  expect(code).toBe(0);
  const puts = calls.filter((argv) => argv.includes("put"));
  expect(puts).toHaveLength(2);
  for (const argv of puts) {
    expect(argv).toContain("--namespace-id");
    expect(argv).toContain("371678f8ea88456eb1bf37b13fe265a7");
  }
  expect(puts.map((argv) => argv[3])).toEqual([
    "channel:telegram-default",
    "channel:discord-ops",
  ]);
});

// The production confirmation gate. `channel:add` has always had it; migrate
// pours several live credentials in one run, so an environment mix-up costs
// more here, and docs/deploy-runbook.md step 8 promises the gate exists.

test("ChannelMigrateWritesKvRecords T10: production without typing 'production' writes nothing and exits non-zero", async () => {
  const { runner, calls } = recordingRunner();
  const h = io({ telegram: [{ id: "default", botToken: "t", chatId: "c" }] });
  const asked: string[] = [];
  const code = await runChannelMigrate(["--env", "production"], runner, {
    ...h.io,
    ask: async (prompt) => {
      asked.push(prompt);
      return "yes";
    },
  });
  expect(code).not.toBe(0);
  expect(calls).toHaveLength(0);
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain("production");
  expect(h.err.join("\n")).toContain("production not confirmed");
});

test("ChannelMigrateWritesKvRecords T10b: production with no way to ask at all is refused, not assumed", async () => {
  const { runner, calls } = recordingRunner();
  const h = io({ telegram: [{ id: "default", botToken: "t", chatId: "c" }] });
  // No `ask` supplied — a non-interactive caller must not be treated as consent.
  const code = await runChannelMigrate(["--env", "production"], runner, h.io);
  expect(code).not.toBe(0);
  expect(calls).toHaveLength(0);
  expect(h.err.join("\n")).toContain("production not confirmed");
});

test("ChannelMigrateWritesKvRecords T10c: typing 'production' lets the run proceed normally", async () => {
  const { runner, calls } = recordingRunner();
  const h = io({ telegram: [{ id: "default", botToken: "t", chatId: "c" }] });
  const code = await runChannelMigrate(["--env", "production"], runner, {
    ...h.io,
    ask: async () => "  production  ",
  });
  expect(code).toBe(0);
  expect(calls.filter((argv) => argv.includes("put"))).toHaveLength(1);
  expect(h.out.join("\n")).toContain("wrote 1 channel record(s) to production");
});

test("ChannelMigrateWritesKvRecords T10d: staging is never prompted", async () => {
  const { runner, calls } = recordingRunner();
  const h = io({ telegram: [{ id: "default", botToken: "t", chatId: "c" }] });
  const asked: string[] = [];
  const code = await runChannelMigrate(["--env", "staging"], runner, {
    ...h.io,
    ask: async (prompt) => {
      asked.push(prompt);
      return "";
    },
  });
  expect(code).toBe(0);
  expect(asked).toEqual([]);
  expect(calls.filter((argv) => argv.includes("put"))).toHaveLength(1);
});

test("ChannelMigrateWritesKvRecords T10e: --dry-run against production is not gated — it writes nothing to gate", async () => {
  const { runner, calls } = recordingRunner();
  const h = io({ telegram: [{ id: "default", botToken: "t", chatId: "c" }] });
  const asked: string[] = [];
  const code = await runChannelMigrate(["--env", "production", "--dry-run"], runner, {
    ...h.io,
    ask: async (prompt) => {
      asked.push(prompt);
      return "";
    },
  });
  expect(code).toBe(0);
  expect(asked).toEqual([]);
  expect(calls).toHaveLength(0);
  expect(h.out.join("\n")).toContain("would write 1 channel record(s) to production");
});

test("ChannelMigrateWritesKvRecords: a non-object document is rejected with no writes", () => {
  expect(planMigration([])).toEqual({
    errors: ["input must be a JSON object with 'telegram' and/or 'discord' keys"],
  });
  expect(planMigration(null)).toHaveProperty("errors");
});

test("ChannelMigrateWritesKvRecords: an unknown service key is an error, not a silent drop", () => {
  const plan = planMigration({
    slack: [{ id: "a" }],
    telegram: [{ id: "a", botToken: "t", chatId: "c" }],
  });
  expect("errors" in plan).toBe(true);
  expect((plan as { errors: string[] }).errors.join("\n")).toContain("slack");
});

test("ChannelMigrateWritesKvRecords: a discord webhook on the wrong host is rejected before any write", () => {
  const plan = planMigration({
    discord: [{ id: "ops", webhookUrl: "https://evil.example/api/webhooks/1/t" }],
  });
  expect((plan as { errors: string[] }).errors).toEqual([
    "channel:discord-ops: invalid webhookUrl",
  ]);
});

test("ChannelMigrateWritesKvRecords: unparseable input JSON exits 1 with no writes", async () => {
  const { runner, calls } = recordingRunner();
  const err: string[] = [];
  const code = await runChannelMigrate(["--env", "staging"], runner, {
    out: () => {},
    err: (m) => err.push(m),
    readInput: async () => "{not json",
  });
  expect(code).toBe(1);
  expect(calls).toHaveLength(0);
  expect(err.join("\n")).toContain("not valid JSON");
});

test("ChannelMigrateWritesKvRecords: a cf failure names the key it died on and exits 1", async () => {
  const calls: string[][] = [];
  const runner: CfRunner = (args) => {
    calls.push(args);
    return { code: 1, stderr: "boom" };
  };
  const h = io({ telegram: [{ id: "default", botToken: "t", chatId: "c" }] });
  const code = await runChannelMigrate(["--env", "staging"], runner, h.io);
  expect(code).toBe(1);
  expect(h.err.join("\n")).toContain("channel:telegram-default");
});

test("ChannelMigrateWritesKvRecords: --file reads the document off disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dovecote-migrate-"));
  const file = join(dir, "backup.json");
  writeFileSync(
    file,
    JSON.stringify({ telegram: [{ id: "default", botToken: "t", chatId: "c" }] }),
  );
  try {
    const { runner, calls, inputs } = recordingRunner();
    const out: string[] = [];
    const code = await runChannelMigrate(["--env", "staging", "--file", file], runner, {
      out: (m) => out.push(m),
      err: () => {},
    });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]![3]).toBe("channel:telegram-default");
    expect(inputs[0]).toBe(TELEGRAM_DEFAULT);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChannelMigrateWritesKvRecords: an unreadable --file exits 1 with no writes", async () => {
  const { runner, calls } = recordingRunner();
  const err: string[] = [];
  const code = await runChannelMigrate(
    ["--env", "staging", "--file", join(tmpdir(), "definitely-absent-dovecote.json")],
    runner,
    { out: () => {}, err: (m) => err.push(m) },
  );
  expect(code).toBe(1);
  expect(calls).toHaveLength(0);
  expect(err.join("\n")).toContain("could not read input");
});

/** An instance id that makes the full `<service>-<id>` exactly `total` characters. */
function idForTotal(service: string, total: number): string {
  return "a".repeat(total - service.length - 1);
}

test("ChannelMigrateWritesKvRecords: a telegram channel id of exactly 80 characters plans, 81 is rejected", () => {
  const ok = idForTotal("telegram", 80);
  const plan = planMigration({ telegram: [{ id: ok, botToken: "t", chatId: "c" }] });
  expect("writes" in plan && plan.writes[0]?.key).toBe(`channel:telegram-${ok}`);

  const long = idForTotal("telegram", 81);
  expect(planMigration({ telegram: [{ id: long, botToken: "t", chatId: "c" }] })).toEqual({
    errors: [`channel:telegram-${long}: channel id longer than 80 characters`],
  });
});

test("ChannelMigrateWritesKvRecords: a discord channel id of exactly 80 characters plans, 81 is rejected", () => {
  const webhookUrl = "https://discord.com/api/webhooks/1/t";
  const ok = idForTotal("discord", 80);
  const plan = planMigration({ discord: [{ id: ok, webhookUrl }] });
  expect("writes" in plan && plan.writes[0]?.key).toBe(`channel:discord-${ok}`);

  const long = idForTotal("discord", 81);
  expect(planMigration({ discord: [{ id: long, webhookUrl }] })).toEqual({
    errors: [`channel:discord-${long}: channel id longer than 80 characters`],
  });
});
