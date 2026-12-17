import { WorkerEntrypoint } from "cloudflare:workers";
import { createNotifier, type NotifyInput } from "./notify";

interface Env {
  DOVECOTE_URL: string;
  DOVECOTE_OIDC: { getToken(): Promise<string> };
}

// Module scope keeps the dovecote token for the life of the isolate.
let notifier: ReturnType<typeof createNotifier> | undefined;

export default class DovecoteNtfy extends WorkerEntrypoint<Env> {
  // Cloudflare rejects an upload without an event handler (error 10068); RPC
  // methods do not count. No route reaches it.
  fetch(): Response {
    return new Response("not found", { status: 404 });
  }

  notify(input: NotifyInput): Promise<unknown> {
    const env = this.env;
    notifier ??= createNotifier({
      baseUrl: env.DOVECOTE_URL,
      getIdToken: () => env.DOVECOTE_OIDC.getToken(),
      fetch: (url, init) => fetch(url, init),
      now: Date.now,
    });
    return notifier(input);
  }
}
