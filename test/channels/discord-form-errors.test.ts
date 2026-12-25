import { describe, it, expect } from "bun:test";
import { DiscordProvider } from "../../src/channels/discord";

const WEBHOOK = "https://discord.com/api/webhooks/123/SECRET-WEBHOOK-TOKEN";

async function rejectWith(body: unknown, webhookUrl = WEBHOOK) {
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 400 })
    )) as any;
  return new DiscordProvider("discord-team-a", webhookUrl).send({ text: "Hello" });
}

const leaf = (message: string) => ({ _errors: [{ code: "X", message }] });

describe("DiscordProvider form-body error detail", () => {
  it("single-level key → includes key and reason", async () => {
    const r = await rejectWith({
      message: "Invalid Form Body",
      code: 50035,
      errors: { content: leaf("Must be 2000 or fewer in length.") },
    });
    expect(r.error).toBe(
      "HTTP 400: Invalid Form Body (content: Must be 2000 or fewer in length.)"
    );
  });

  it("nested keys → dot-joined path", async () => {
    const r = await rejectWith({
      message: "Invalid Form Body",
      errors: { embeds: { "0": { title: leaf("Too long.") } } },
    });
    expect(r.error).toBe("HTTP 400: Invalid Form Body (embeds.0.title: Too long.)");
  });

  it("root-level _errors → message only, no path", async () => {
    const r = await rejectWith({
      message: "Invalid Form Body",
      errors: leaf("Bad body."),
    });
    expect(r.error).toBe("HTTP 400: Invalid Form Body (Bad body.)");
  });

  it("depth-first: first entry with a string message wins", async () => {
    const r = await rejectWith({
      message: "Invalid Form Body",
      errors: {
        a: { _errors: [{ code: "X" }] },
        b: leaf("first"),
        c: leaf("second"),
      },
    });
    expect(r.error).toBe("HTTP 400: Invalid Form Body (b: first)");
  });

  it.each([
    ["errors is a string", { message: "Invalid Form Body", errors: "oops" }],
    ["errors is an array", { message: "Invalid Form Body", errors: [1] }],
    ["errors is null", { message: "Invalid Form Body", errors: null }],
    ["_errors not an array", { message: "Invalid Form Body", errors: { a: { _errors: "x" } } }],
    ["_errors without message", { message: "Invalid Form Body", errors: { a: { _errors: [{ code: 1 }, null] } } }],
    ["message not a string in entry", { message: "Invalid Form Body", errors: { a: { _errors: [{ message: 5 }] } } }],
  ])("odd shape (%s) → falls back to message", async (_n, body) => {
    const r = await rejectWith(body);
    expect(r.error).toBe("HTTP 400: Invalid Form Body");
  });

  it("long enriched detail is truncated to 100 chars + '...'", async () => {
    const r = await rejectWith({
      message: "Invalid Form Body",
      errors: { content: leaf("Z".repeat(300)) },
    });
    const detail = r.error!.slice("HTTP 400: ".length);
    expect(detail.length).toBe(103);
    expect(detail.endsWith("...")).toBe(true);
  });

  it("webhook URL and token in reason or key are not leaked", async () => {
    const r = await rejectWith({
      message: "Invalid Form Body",
      errors: { [`k-SECRET-WEBHOOK-TOKEN`]: leaf(`bad ${WEBHOOK} and SECRET-WEBHOOK-TOKEN`) },
    });
    expect(r.error).not.toContain("SECRET-WEBHOOK-TOKEN");
    expect(r.error).not.toContain(WEBHOOK);
  });

  it("webhook URL and token in plain message / raw text are not leaked", async () => {
    const a = await rejectWith({ message: `see ${WEBHOOK}` });
    expect(a.error).not.toContain("SECRET-WEBHOOK-TOKEN");
    const b = await rejectWith(`oops SECRET-WEBHOOK-TOKEN`);
    expect(b.error).not.toContain("SECRET-WEBHOOK-TOKEN");
  });
});
