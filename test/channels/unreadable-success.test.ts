import { describe, it, expect, mock, afterEach } from "bun:test";
import { DiscordProvider } from "../../src/channels/discord";
import { TelegramProvider } from "../../src/channels/telegram";

// A 2xx means the channel accepted the message; an unreadable body must not
// turn that into a (retryable-looking) network error.

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function stubFetch(make: () => Response) {
  const fetchMock = mock(() => Promise.resolve(make()));
  globalThis.fetch = fetchMock as any;
  return fetchMock;
}

const discord = () => new DiscordProvider("discord-a", "https://discord.com/api/webhooks/123/abc");
const telegram = () => new TelegramProvider("telegram-a", "123:ABC", "chat1");

describe("Discord 2xx with unreadable body", () => {
  it("200 + non-JSON → success without messageId/detail", async () => {
    stubFetch(() => new Response("<html>ok</html>", { status: 200 }));
    expect(await discord().send({ text: "hi" })).toEqual({ success: true, channel: "discord-a" });
  });

  it("204 no content → success without messageId/detail", async () => {
    stubFetch(() => new Response(null, { status: 204 }));
    expect(await discord().send({ text: "hi" })).toEqual({ success: true, channel: "discord-a" });
  });

  it("200 + JSON null → success without throwing", async () => {
    stubFetch(() => new Response("null", { status: 200 }));
    expect(await discord().send({ text: "hi" })).toEqual({ success: true, channel: "discord-a" });
  });

  it("fetch throwing → still Network error", async () => {
    globalThis.fetch = mock(() => Promise.reject(new Error("boom"))) as any;
    expect(await discord().send({ text: "hi" })).toEqual({
      success: false,
      channel: "discord-a",
      error: "Network error reaching Discord",
    });
  });
});

describe("Telegram 2xx with unreadable body", () => {
  it("200 + non-JSON → success without messageId/detail", async () => {
    stubFetch(() => new Response("<html>ok</html>", { status: 200 }));
    expect(await telegram().send({ text: "hi" })).toEqual({ success: true, channel: "telegram-a" });
  });

  it("200 + JSON null → Unexpected response format", async () => {
    stubFetch(() => new Response("null", { status: 200 }));
    expect(await telegram().send({ text: "hi" })).toEqual({
      success: false,
      channel: "telegram-a",
      error: "Unexpected response format",
    });
  });

  it("200 + JSON missing ok/message_id → Unexpected response format", async () => {
    stubFetch(() => new Response("{}", { status: 200 }));
    expect(await telegram().send({ text: "hi" })).toEqual({
      success: false,
      channel: "telegram-a",
      error: "Unexpected response format",
    });
  });

  it("fetch throwing → still Network error", async () => {
    globalThis.fetch = mock(() => Promise.reject(new Error("boom"))) as any;
    expect(await telegram().send({ text: "hi" })).toEqual({
      success: false,
      channel: "telegram-a",
      error: "Network error reaching Telegram",
    });
  });
});
