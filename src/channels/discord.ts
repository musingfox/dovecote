import type { SendResult } from "../types.js";
import type {
  ChannelProvider,
  MessageContent,
  ParseRecordResult,
  ServiceAdapter,
  DiscordInstanceConfig,
} from "./types.js";
import { isValidInstanceId, isValidDiscordWebhookUrl } from "./utils.js";

const MAX_ERROR_DETAIL = 100;

function base64ToBytes(base64: string): Uint8Array | undefined {
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return undefined;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// Depth-first search of Discord's nested `errors` object for the first
// `_errors` entry carrying a string message. Returns the dotted key path
// (empty at the root) and that message, or undefined for any other shape.
function findFormError(
  node: unknown,
  path: string[] = []
): { path: string; message: string } | undefined {
  if (!isRecord(node)) return undefined;
  for (const [key, value] of Object.entries(node)) {
    if (key === "_errors") {
      if (!Array.isArray(value)) continue;
      for (const entry of value) {
        if (isRecord(entry) && typeof entry.message === "string") {
          return { path: path.join("."), message: entry.message };
        }
      }
    } else {
      const found = findFormError(value, [...path, key]);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

// Response text is external input: strip the webhook URL and its token.
function redactWebhook(text: string, webhookUrl: string): string {
  let out = text.split(webhookUrl).join("[redacted]");
  const token = webhookUrl.split("/").filter(Boolean).pop();
  if (token !== undefined && token.length >= 4) {
    out = out.split(token).join("[redacted]");
  }
  return out;
}

export class DiscordProvider implements ChannelProvider {
  constructor(
    private channelId: string,
    private webhookUrl: string
  ) {}

  async send(content: MessageContent): Promise<SendResult> {
    // Decode outside the try below: a bad attachment is the caller's content,
    // not a network failure, and no request has been made yet.
    let attachmentBytes: Uint8Array | undefined;
    if (content.attachment !== undefined) {
      attachmentBytes = base64ToBytes(content.attachment.data);
      if (attachmentBytes === undefined) {
        return {
          success: false,
          channel: this.channelId,
          error: "attachment.data is not valid base64",
          rejected: true,
        };
      }
    }

    try {
      const url = new URL(this.webhookUrl);
      url.searchParams.set("wait", "true");

      const payload: Record<string, unknown> = {
        username: "Dovecote",
      };

      if (content.text !== undefined) {
        payload.content = content.text;
      }

      if (content.embed !== undefined) {
        payload.embeds = [content.embed];
      }

      let init: RequestInit;
      if (content.attachment !== undefined && attachmentBytes !== undefined) {
        // Discord file upload: multipart/form-data with a payload_json part and
        // a files[0] part. The embed may reference the file inline via
        // image.url = "attachment://<filename>". Do not set Content-Type so that
        // fetch supplies the correct multipart boundary.
        const form = new FormData();
        form.append("payload_json", JSON.stringify(payload));
        form.append(
          "files[0]",
          new Blob([attachmentBytes], {
            type: content.attachment.contentType ?? "application/octet-stream",
          }),
          content.attachment.filename
        );
        init = { method: "POST", body: form, redirect: "manual" };
      } else {
        init = {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          redirect: "manual",
        };
      }

      const response = await fetch(url.toString(), init);

      if (response.status >= 300 && response.status < 400) {
        return {
          success: false,
          channel: this.channelId,
          error: `HTTP ${response.status}: unexpected redirect from Discord webhook`,
        };
      }

      if (response.ok) {
        // The message was accepted; an unreadable body (204, non-JSON, null)
        // must not be reported as a network failure, or callers retry and
        // duplicate it.
        let data: any;
        try {
          data = await response.json();
        } catch {
          data = undefined;
        }
        if (typeof data !== "object" || data === null) {
          return { success: true, channel: this.channelId };
        }
        return {
          success: true,
          channel: this.channelId,
          messageId: data.id,
          detail: {
            text: data.content,
            chatId: data.channel_id,
          },
        };
      }

      const text = await response.text();
      let detail = text;
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed === "object" && parsed !== null && typeof parsed.message === "string") {
          detail = parsed.message;
          const found = findFormError(parsed.errors);
          if (found !== undefined) {
            detail += ` (${found.path === "" ? "" : found.path + ": "}${found.message})`;
          }
        }
      } catch {
      }
      detail = redactWebhook(detail, this.webhookUrl);
      if (detail.length > MAX_ERROR_DETAIL) {
        detail = detail.slice(0, MAX_ERROR_DETAIL) + "...";
      }
      return {
        success: false,
        channel: this.channelId,
        error: `HTTP ${response.status}: ${detail}`,
      };
    } catch {
      return {
        success: false,
        channel: this.channelId,
        error: "Network error reaching Discord",
      };
    }
  }
}

export const discordAdapter: ServiceAdapter<DiscordInstanceConfig> = {
  service: "discord",

  /**
   * Validate one stored `channel:discord-<id>` record body. Errors are bare
   * (D-M6) — the reader prefixes the KV key that produced them.
   */
  parseRecord(raw: unknown): ParseRecordResult<DiscordInstanceConfig> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { ok: false, error: "record must be an object" };
    }

    const { service, id, webhookUrl } = raw as Record<string, unknown>;

    if (service !== "discord") {
      return { ok: false, error: "service mismatch" };
    }

    if (typeof id !== "string") {
      return { ok: false, error: "missing or invalid 'id'" };
    }

    // Uppercase is rejected, not lowercased — writers normalise (D-M7).
    if (!isValidInstanceId(id)) {
      return { ok: false, error: `invalid id '${id}'` };
    }

    if (typeof webhookUrl !== "string") {
      return { ok: false, error: "missing 'webhookUrl'" };
    }

    if (!isValidDiscordWebhookUrl(webhookUrl)) {
      return { ok: false, error: "invalid webhookUrl" };
    }

    return { ok: true, config: { id, webhookUrl } };
  },

  createProvider(channelId: string, config: DiscordInstanceConfig): ChannelProvider {
    return new DiscordProvider(channelId, config.webhookUrl);
  },

  displayName(instanceId: string): string {
    return `Discord (${instanceId})`;
  },
};
