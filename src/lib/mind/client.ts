/**
 * The few MIND Developer API calls Signgate makes, and nothing else.
 *
 * Shapes were taken from MIND's published client (@astramindapp/mcp-server). Its error
 * bodies are not documented, so any non-2xx answer is a failure, sorted only by whether
 * trying again later could help. Answers are read defensively: a field that is missing
 * or has the wrong type is treated as absent, never trusted.
 *
 * The key travels in a header, to the one host the deployment is configured for. It is
 * never put in a URL, a log line or an error message.
 */
import { gzipSync } from "node:zlib";
import { env } from "@/lib/env";

export const MIND_TIMEOUT_MS = 12_000;

export type MindFetch = (url: string, init: RequestInit) => Promise<Response>;

export type MindFailure =
  | "auth" // the key was refused
  | "rate_limited"
  | "unavailable" // MIND or the network is having trouble
  | "not_found"
  | "rejected"; // MIND understood the request and said no; repeating it will not help

export class MindError extends Error {
  constructor(
    public readonly kind: MindFailure,
    public readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = "MindError";
  }
  /** Whether the same call could succeed later without anything being changed. */
  get retryable(): boolean {
    return this.kind === "rate_limited" || this.kind === "unavailable" || this.kind === "auth";
  }
}

export interface MindContact {
  id: string;
  name: string;
  email: string | null;
  company: string | null;
  stage: string | null;
}

export interface MindCalendarEvent {
  id: string;
  title: string;
  start: Date;
  end: Date | null;
  allDay: boolean;
}

export interface MindContactInput {
  name: string;
  email?: string;
  company?: string;
  /** MIND's own vocabulary: lead, prospect, partner, customer, personal. */
  type?: "lead" | "prospect" | "partner" | "customer" | "personal";
  /** MIND's own vocabulary: new, qualified, proposal, closed, lost. */
  stage?: "new" | "qualified" | "proposal" | "closed" | "lost";
  source?: string;
  notes?: string;
}

export interface MindClient {
  /** Cheapest authenticated call; resolves when the key works. */
  testConnection(): Promise<void>;
  listContacts(): Promise<MindContact[]>;
  createContact(input: MindContactInput): Promise<string>;
  updateContact(contactId: string, patch: Partial<MindContactInput>): Promise<void>;
  /** `type` is MIND's vocabulary: call, email, meeting, note. */
  logActivity(contactId: string, activity: { type: "call" | "email" | "meeting" | "note"; title: string; description?: string }): Promise<void>;
  saveDocument(doc: { title: string; content: string; source?: string; tags?: string[]; folder?: string }): Promise<string | null>;
  /** `dueDate` is a calendar day, YYYY-MM-DD. */
  createTask(task: { title: string; description?: string; dueDate?: string; tags?: string[] }): Promise<string | null>;
  /** Raw context from the graph for a question. Costs no MIND credits. */
  retrieve(query: string, maxContextTokens?: number): Promise<{ text: string; sources: string[] }>;
  listCalendar(from: Date, to: Date): Promise<MindCalendarEvent[]>;
  createCalendarEvent(event: { title: string; description?: string; start: Date; end?: Date; allDay?: boolean }): Promise<string | null>;
  deleteCalendarEvent(eventId: string): Promise<void>;
}

const text = (value: unknown, max = 2000): string | null => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const day = (date: Date): string => date.toISOString().slice(0, 10);

function parseDate(value: unknown): Date | null {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function toContact(raw: unknown): MindContact | null {
  const r = record(raw);
  const id = text(r.contact_id, 200) ?? text(r.id, 200);
  if (!id) return null;
  return { id, name: text(r.name, 300) ?? "", email: text(r.email, 320)?.toLowerCase() ?? null, company: text(r.company, 300), stage: text(r.stage, 60) };
}

function toEvent(raw: unknown): MindCalendarEvent | null {
  const r = record(raw);
  const id = text(r.event_id, 200) ?? text(r.id, 200);
  const start = parseDate(r.start_time);
  if (!id || !start) return null;
  return { id, title: text(r.title, 300) ?? "", start, end: parseDate(r.end_time), allDay: r.all_day === true };
}

/** MIND answers errors as {"detail": "..."}; anything else is shown as it came. */
function reasonIn(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    const detail = record(parsed).detail ?? record(parsed).message ?? record(parsed).error;
    if (typeof detail === "string") return detail;
  } catch {
    // Not JSON.
  }
  return raw;
}

/** A gateway in front of MIND answers some plain JSON bodies with an HTML block page; the same body gzipped is let through. */
function looksLikeEdgeBlock(res: Response): boolean {
  return [403, 429, 503].includes(res.status) && /text\/html/i.test(res.headers.get("content-type") ?? "");
}

export function mindClient(apiKey: string, deps: { fetch?: MindFetch; baseUrl?: string; timeoutMs?: number } = {}): MindClient {
  const send: MindFetch = deps.fetch ?? ((url, init) => fetch(url, init));
  const base = (deps.baseUrl ?? env.mindBaseUrl).replace(/\/+$/, "");
  const timeoutMs = deps.timeoutMs ?? MIND_TIMEOUT_MS;
  /** Nothing an error says may contain the key, even if MIND echoed it back. */
  const scrub = (value: string): string => value.split(apiKey).join("[key]").replace(/\s+/g, " ").trim().slice(0, 240);

  async function once(method: string, path: string, body: string | undefined, gzip: boolean): Promise<Response> {
    const headers: Record<string, string> = {
      "X-API-Key": apiKey,
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
      "User-Agent": "Signgate",
    };
    let payload: BodyInit | undefined;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      if (gzip) {
        headers["Content-Encoding"] = "gzip";
        payload = new Uint8Array(gzipSync(Buffer.from(body, "utf8")));
      } else payload = body;
    }
    // "error": a redirect could carry the key to another host.
    return send(`${base}${path}`, { method, headers, body: payload, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  }

  async function request(method: string, path: string, data?: unknown): Promise<unknown> {
    const body = data === undefined ? undefined : JSON.stringify(data);
    let res: Response;
    try {
      res = await once(method, path, body, false);
      if (body !== undefined && looksLikeEdgeBlock(res)) res = await once(method, path, body, true);
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw new MindError("unavailable", null, timedOut ? `MIND did not answer within ${Math.round(timeoutMs / 1000)} seconds.` : "MIND could not be reached.");
    }
    const raw = await res.text().catch(() => "");
    if (!res.ok) {
      const detail = /text\/html/i.test(res.headers.get("content-type") ?? "") ? "" : scrub(reasonIn(raw));
      const said = detail ? ` MIND said: ${detail}` : "";
      if (res.status === 401 || res.status === 403) throw new MindError("auth", res.status, `MIND refused the API key (${res.status}). Check that the key is current and that the account's plan includes the Developer API.${said}`);
      if (res.status === 404) throw new MindError("not_found", 404, `MIND could not find what was asked for (404).${said}`);
      if (res.status === 429) throw new MindError("rate_limited", 429, "MIND's hourly request limit was reached. It will be tried again later.");
      if (res.status === 408 || res.status >= 500) throw new MindError("unavailable", res.status, `MIND had a problem (${res.status}). It will be tried again later.`);
      throw new MindError("rejected", res.status, `MIND did not accept the request (${res.status}).${said}`);
    }
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }

  const calendarPath = (from: Date, to: Date) => `/developer/v1/life/calendar?start_date=${day(from)}&end_date=${day(to)}`;

  return {
    async testConnection() {
      await request("GET", "/developer/v1/crm/contacts");
    },
    async listContacts() {
      const answer = record(await request("GET", "/developer/v1/crm/contacts"));
      const list = Array.isArray(answer.contacts) ? answer.contacts : [];
      return list.map(toContact).filter((c): c is MindContact => c !== null);
    },
    async createContact(input) {
      const created = toContact(await request("POST", "/developer/v1/crm/contacts", input));
      if (!created) throw new MindError("unavailable", null, "MIND created the contact but did not return its id.");
      return created.id;
    },
    async updateContact(contactId, patch) {
      await request("PATCH", `/developer/v1/crm/contacts/${encodeURIComponent(contactId)}`, patch);
    },
    async logActivity(contactId, activity) {
      await request("POST", `/developer/v1/crm/contacts/${encodeURIComponent(contactId)}/activities`, activity);
    },
    async saveDocument(doc) {
      const answer = record(await request("POST", "/developer/v1/documents", doc));
      return text(answer.id, 200) ?? text(answer.document_id, 200);
    },
    async createTask(task) {
      const answer = record(
        await request("POST", "/developer/v1/tasks", {
          title: task.title,
          ...(task.description ? { description: task.description } : {}),
          ...(task.dueDate ? { due_date: task.dueDate } : {}),
          ...(task.tags?.length ? { tags: task.tags } : {}),
        }),
      );
      return text(answer.task_id, 200) ?? text(answer.id, 200);
    },
    async retrieve(query, maxContextTokens = 2000) {
      const answer = record(await request("POST", "/developer/v1/query", { query, mode: "hybrid", retrieve_only: true, max_context_tokens: maxContextTokens }));
      const sources = Array.isArray(answer.sources) ? answer.sources.map((s) => text(s, 300)).filter((s): s is string => s !== null).slice(0, 12) : [];
      return { text: text(answer.response, 12_000) ?? "", sources };
    },
    async listCalendar(from, to) {
      let answer: unknown;
      try {
        answer = await request("GET", calendarPath(from, to));
      } catch (err) {
        // The date filter is not documented. If MIND turns it down, ask for everything and filter here.
        if (!(err instanceof MindError) || err.kind !== "rejected") throw err;
        answer = await request("GET", "/developer/v1/life/calendar");
      }
      const list = Array.isArray(record(answer).events) ? (record(answer).events as unknown[]) : [];
      return list
        .map(toEvent)
        .filter((e): e is MindCalendarEvent => e !== null)
        .filter((e) => e.start.getTime() < to.getTime() && (e.end ?? e.start).getTime() >= from.getTime() - (e.allDay ? 86_400_000 : 0));
    },
    async createCalendarEvent(event) {
      const answer = toEvent(
        await request("POST", "/developer/v1/life/calendar", {
          title: event.title,
          ...(event.description ? { description: event.description } : {}),
          start_time: event.start.toISOString(),
          ...(event.end ? { end_time: event.end.toISOString() } : {}),
          ...(event.allDay ? { all_day: true } : {}),
        }),
      );
      return answer?.id ?? null;
    },
    async deleteCalendarEvent(eventId) {
      await request("DELETE", `/developer/v1/life/calendar/${encodeURIComponent(eventId)}`);
    },
  };
}
