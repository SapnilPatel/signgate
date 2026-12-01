/**
 * MIND integration: a company connects its MIND account, and from then on every file
 * and agreement event is written into that account (a CRM contact, a timeline of
 * activities, the signed agreement as a document, a task when a countersignature is
 * owed), and context is read back (what MIND knows about a client, the calendar).
 *
 * Signgate does not replace MIND's own tools; it feeds them. Everything here is
 * best-effort and happens after the change it describes has committed: MIND being
 * slow, down or misconfigured can delay a sync, never a signature.
 */
import { alias } from "drizzle-orm/pg-core";
import { and, asc, count, desc, eq, gt, inArray, isNull, lt, lte, ne, notExists, or, sql, type SQL } from "drizzle-orm";
import { getDb, type Db, type DbOrTx } from "@/lib/db";
import { envelopes, events, files, mindConnections, mindSync, users, type FileRow, type MindConnection, type MindSyncRow } from "@/lib/db/schema";
import { MindError, mindClient, type MindCalendarEvent, type MindClient, type MindFetch } from "@/lib/mind/client";
import { open, seal } from "@/lib/mind/secret-box";
import { extractText } from "@/lib/pdf";
import { IMAGE_FIELD_TYPES } from "@/lib/types";
import { assertActiveActor } from "./accounts";
import { getBlob } from "./blobs";
import { ServiceError, systemActor, type Actor, type RequestMeta } from "./context";
import { cleanText, recordEvent } from "./events";
import { deliverMindSoon } from "./mind-outbox";
import { rateLimit } from "./rate-limit";
import { fileUrl, loadEnvelopeContext, orgTimeZone, verifyUrl, type EnvelopeContext } from "./signing";

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

const KEY_PURPOSE = "mind-api-key";
export const MIND_MAX_ATTEMPTS = 6;
/** How long a claimed row stays invisible to other runners; longer than one run can take. */
const CLAIM_LEASE_MS = 5 * 60_000;
/** A file's events are sent one at a time, so one run makes several passes to drain a short queue. */
const MAX_PASSES = 6;
export const MIND_BRIEF_TTL_MS = 10 * 60_000;
export const MIND_DOCUMENT_TEXT_LIMIT = 30_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** A calendar block this long (or an all-day event) means the person is away, not just busy. */
const AWAY_BLOCK_MS = 3 * HOUR_MS;
/** A reminder is held at most this many times before it is sent regardless. */
export const MAX_CALENDAR_HOLDS = 2;

export interface MindDeps {
  /** Replaces the network in tests. */
  fetch?: MindFetch;
  now?: () => Date;
}

export const MIND_EVENT_LABEL: Record<string, string> = {
  "file.created": "file opened",
  "agreement.sent": "agreement sent",
  "agreement.viewed": "agreement opened",
  "agreement.signed": "agreement signed",
  "agreement.completed": "agreement completed",
  "agreement.declined": "agreement declined",
  "agreement.voided": "agreement voided",
  "agreement.expired": "agreement expired",
};

/** Wait before retry number `attempts + 1`: 1 min, 4 min, 16 min, about 1 h, about 4 h. */
export function mindRetryDelayMs(attempts: number): number {
  const n = Math.max(1, Math.min(Math.floor(attempts) || 1, MIND_MAX_ATTEMPTS));
  return 60_000 * 4 ** (n - 1);
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

export interface MindStatus {
  connected: boolean;
  /** Last four characters of the key, so the right one can be recognised. Never the key. */
  keyHint: string | null;
  /** False when the stored key can no longer be read (APP_SECRET was changed): it has to be entered again. */
  keyReadable: boolean;
  calendarAware: boolean;
  connectedAt: Date | null;
  connectedBy: string | null;
  lastTestedAt: Date | null;
  lastSyncAt: Date | null;
  lastSyncStatus: "ok" | "failed" | null;
  lastError: string | null;
  counts: { pending: number; delivered: number; failed: number };
}

const DISCONNECTED: MindStatus = {
  connected: false,
  keyHint: null,
  keyReadable: false,
  calendarAware: true,
  connectedAt: null,
  connectedBy: null,
  lastTestedAt: null,
  lastSyncAt: null,
  lastSyncStatus: null,
  lastError: null,
  counts: { pending: 0, delivered: 0, failed: 0 },
};

async function loadConnection(db: DbOrTx, orgId: string): Promise<MindConnection | null> {
  const [row] = await db.select().from(mindConnections).where(eq(mindConnections.orgId, orgId)).limit(1);
  return row ?? null;
}

/** A client for this company's MIND account, or null when it is not connected or the key cannot be read. */
async function clientFor(db: DbOrTx, orgId: string, deps: MindDeps): Promise<{ client: MindClient; connection: MindConnection } | null> {
  const connection = await loadConnection(db, orgId);
  if (!connection) return null;
  const key = open(connection.apiKeyEnc, KEY_PURPOSE);
  if (!key) return null;
  return { client: mindClient(key, { fetch: deps.fetch }), connection };
}

/** Whether this company has MIND connected. Cheap; safe to call from any page. */
export async function isMindConnected(orgId: string, db?: DbOrTx): Promise<boolean> {
  if (typeof orgId !== "string" || !orgId) return false;
  return (await loadConnection(db ?? (await getDb()), orgId)) !== null;
}

export async function getMindStatus(actor: Actor): Promise<MindStatus> {
  const db = await getDb();
  await assertActiveActor(db, actor, "manage");
  const connection = await loadConnection(db, actor.orgId);
  if (!connection) return DISCONNECTED;
  const rows = await db.select({ status: mindSync.status, n: count() }).from(mindSync).where(eq(mindSync.orgId, actor.orgId)).groupBy(mindSync.status);
  const counts = { pending: 0, delivered: 0, failed: 0 };
  for (const row of rows) counts[row.status] = row.n;
  const [by] = connection.connectedBy
    ? await db.select({ name: users.name }).from(users).where(and(eq(users.id, connection.connectedBy), eq(users.orgId, actor.orgId))).limit(1)
    : [];
  return {
    connected: true,
    keyHint: connection.keyHint,
    keyReadable: open(connection.apiKeyEnc, KEY_PURPOSE) !== null,
    calendarAware: connection.calendarAware,
    connectedAt: connection.connectedAt,
    connectedBy: by?.name ?? null,
    lastTestedAt: connection.lastTestedAt,
    lastSyncAt: connection.lastSyncAt,
    lastSyncStatus: connection.lastSyncStatus,
    lastError: connection.lastError,
    counts,
  };
}

function cleanKey(value: unknown): string {
  const key = typeof value === "string" ? value.trim() : "";
  if (!key) throw new ServiceError("invalid", "Paste your MIND API key. You create one in MIND under Settings, Developer, API Keys.");
  if (key.length < 12 || key.length > 300 || !/^[A-Za-z0-9._~+/=-]+$/.test(key)) {
    throw new ServiceError("invalid", "That does not look like a MIND API key. Copy the whole key from MIND (it starts with mind_) with no spaces or line breaks.");
  }
  return key;
}

function explain(err: unknown): string {
  if (err instanceof MindError) return err.message;
  return "Something unexpected went wrong while talking to MIND.";
}

/**
 * Connect (or replace the key of) this company's MIND account. The key is tried
 * against MIND first; a key that does not work is not saved.
 */
export async function connectMind(actor: Actor, input: { apiKey: unknown }, meta?: RequestMeta, deps: MindDeps = {}): Promise<MindStatus> {
  const db = await getDb();
  const me = await assertActiveActor(db, actor, "manage");
  const key = cleanKey(input?.apiKey);
  const limit = await rateLimit(`mind:connect:${actor.orgId}`, 10, 3600);
  if (!limit.ok) throw new ServiceError("rate_limited", "Too many attempts to connect MIND in the last hour. Wait a while and try again.");
  try {
    await mindClient(key, { fetch: deps.fetch }).testConnection();
  } catch (err) {
    throw new ServiceError("invalid", `MIND was not connected. ${explain(err)}`);
  }
  const now = deps.now?.() ?? new Date();
  const values = {
    apiKeyEnc: seal(key, KEY_PURPOSE),
    keyHint: key.slice(-4),
    connectedBy: me?.id ?? null,
    connectedAt: now,
    lastTestedAt: now,
    lastSyncStatus: null,
    lastError: null,
  };
  await db.transaction(async (tx) => {
    await tx.insert(mindConnections).values({ orgId: actor.orgId, ...values }).onConflictDoUpdate({ target: mindConnections.orgId, set: values });
    await recordEvent(tx, { orgId: actor.orgId, type: "mind.connected", actor, meta, data: { ending: values.keyHint } });
  });
  return getMindStatus(actor);
}

/** Disconnect MIND. Anything still waiting to be sent is marked as not sent; nothing already in MIND is removed. */
export async function disconnectMind(actor: Actor, meta?: RequestMeta): Promise<void> {
  const db = await getDb();
  await assertActiveActor(db, actor, "manage");
  await db.transaction(async (tx) => {
    const removed = await tx.delete(mindConnections).where(eq(mindConnections.orgId, actor.orgId)).returning({ orgId: mindConnections.orgId });
    if (removed.length === 0) return;
    await tx
      .update(mindSync)
      .set({ status: "failed", nextAttemptAt: null, lastError: "MIND was disconnected before this could be sent." })
      .where(and(eq(mindSync.orgId, actor.orgId), eq(mindSync.status, "pending")));
    await recordEvent(tx, { orgId: actor.orgId, type: "mind.disconnected", actor, meta });
  });
}

export interface MindTestResult {
  ok: boolean;
  error: string | null;
}

/** Try the stored key against MIND now and record the outcome. */
export async function testMindConnection(actor: Actor, deps: MindDeps = {}): Promise<MindTestResult> {
  const db = await getDb();
  await assertActiveActor(db, actor, "manage");
  const connection = await loadConnection(db, actor.orgId);
  if (!connection) throw new ServiceError("not_found", "MIND is not connected. Paste an API key to connect it.");
  const limit = await rateLimit(`mind:test:${actor.orgId}`, 20, 3600);
  if (!limit.ok) throw new ServiceError("rate_limited", "The connection was tested many times in the last hour. Wait a while and try again.");
  const now = deps.now?.() ?? new Date();
  const key = open(connection.apiKeyEnc, KEY_PURPOSE);
  let error: string | null = null;
  if (!key) error = "The saved key can no longer be read. Paste the key again to reconnect.";
  else {
    try {
      await mindClient(key, { fetch: deps.fetch }).testConnection();
    } catch (err) {
      error = explain(err);
    }
  }
  await db
    .update(mindConnections)
    .set({ lastTestedAt: now, ...(error ? { lastSyncStatus: "failed" as const, lastError: cleanText(error, 500) } : { lastError: null, ...(connection.lastSyncStatus === "failed" ? { lastSyncStatus: null } : {}) }) })
    .where(eq(mindConnections.orgId, actor.orgId));
  return { ok: error === null, error };
}

export async function setMindCalendarAware(actor: Actor, enabled: boolean): Promise<void> {
  const db = await getDb();
  await assertActiveActor(db, actor, "manage");
  const updated = await db.update(mindConnections).set({ calendarAware: enabled === true }).where(eq(mindConnections.orgId, actor.orgId)).returning({ orgId: mindConnections.orgId });
  if (updated.length === 0) throw new ServiceError("not_found", "MIND is not connected. Paste an API key to connect it.");
}

/** Put everything that failed back in the queue, for after a key or plan problem has been fixed. Returns how many. */
export async function retryFailedMindSync(actor: Actor): Promise<number> {
  const db = await getDb();
  await assertActiveActor(db, actor, "manage");
  if (!(await loadConnection(db, actor.orgId))) throw new ServiceError("not_found", "MIND is not connected. Paste an API key to connect it.");
  const again = await db
    .update(mindSync)
    .set({ status: "pending", attempts: 0, nextAttemptAt: new Date(), lastError: null })
    .where(and(eq(mindSync.orgId, actor.orgId), eq(mindSync.status, "failed")))
    .returning({ id: mindSync.id });
  if (again.length > 0) deliverMindSoon(actor.orgId);
  return again.length;
}

export interface MindSyncEntry {
  id: string;
  event: string;
  fileId: string | null;
  fileReference: string | null;
  clientName: string | null;
  status: MindSyncRow["status"];
  attempts: number;
  error: string | null;
  createdAt: Date;
  nextAttemptAt: Date | null;
}

/** Recent sync activity for the settings page. Payloads hold client details and are not returned. */
export async function listMindSync(actor: Actor, opts: { limit?: number } = {}): Promise<MindSyncEntry[]> {
  const db = await getDb();
  await assertActiveActor(db, actor, "manage");
  const limit = Math.max(1, Math.min(Math.floor(Number(opts.limit)) || 20, 100));
  const rows = await db
    .select({ sync: mindSync, reference: files.reference, clientName: files.clientName })
    .from(mindSync)
    .leftJoin(files, and(eq(files.id, mindSync.fileId), eq(files.orgId, actor.orgId)))
    .where(eq(mindSync.orgId, actor.orgId))
    .orderBy(desc(mindSync.seq))
    .limit(limit);
  return rows.map(({ sync, reference, clientName }) => ({
    id: sync.id,
    event: sync.event,
    fileId: sync.fileId,
    fileReference: reference,
    clientName,
    status: sync.status,
    attempts: sync.attempts,
    error: sync.lastError,
    createdAt: sync.createdAt,
    nextAttemptAt: sync.status === "pending" ? sync.nextAttemptAt : null,
  }));
}

// ---------------------------------------------------------------------------
// What each event writes to MIND
// ---------------------------------------------------------------------------

type Progress = Record<string, string>;

interface SyncRun {
  db: Db;
  client: MindClient;
  connection: MindConnection;
  row: MindSyncRow;
  progress: Progress;
  now: Date;
}

/** Runs one MIND call unless an earlier attempt already made it, and remembers that it is done. */
async function once(run: SyncRun, step: string, work: () => Promise<string | null | void>): Promise<void> {
  if (run.progress[step] !== undefined) return;
  const result = await work();
  run.progress[step] = typeof result === "string" && result ? result : "done";
  await run.db.update(mindSync).set({ progress: run.progress }).where(eq(mindSync.id, run.row.id));
}

async function loadFile(db: DbOrTx, orgId: string, fileId: string | null): Promise<FileRow | null> {
  if (!fileId) return null;
  const [file] = await db.select().from(files).where(and(eq(files.id, fileId), eq(files.orgId, orgId))).limit(1);
  return file ?? null;
}

/**
 * The MIND contact for a file's client: the one already linked, one this company
 * already linked for the same email on another file, an existing MIND contact with
 * that email, or a new one. The id is saved on the file so later events do not search.
 */
async function ensureContact(run: SyncRun, file: FileRow): Promise<string> {
  if (run.progress.contactId) return run.progress.contactId;
  let contactId = file.mindContactId;
  const email = file.clientEmail.trim().toLowerCase();
  if (!contactId) {
    const [sibling] = await run.db
      .select({ id: files.mindContactId })
      .from(files)
      .where(and(eq(files.orgId, file.orgId), sql`lower(${files.clientEmail}) = ${email}`, sql`${files.mindContactId} is not null`))
      .limit(1);
    contactId = sibling?.id ?? null;
  }
  if (!contactId) {
    const existing = (await run.client.listContacts()).find((c) => c.email === email);
    contactId =
      existing?.id ??
      (await run.client.createContact({
        name: file.clientName,
        email,
        ...(file.clientCompany ? { company: file.clientCompany } : {}),
        type: "prospect",
        stage: "new",
        source: "Signgate",
        notes: `Client on file ${file.reference} in Signgate: ${fileUrl(file.id)}`,
      }));
  }
  if (file.mindContactId !== contactId) {
    await run.db.update(files).set({ mindContactId: contactId }).where(and(eq(files.id, file.id), eq(files.orgId, file.orgId)));
    file.mindContactId = contactId;
  }
  run.progress.contactId = contactId;
  await run.db.update(mindSync).set({ progress: run.progress }).where(eq(mindSync.id, run.row.id));
  return contactId;
}

/** Runs a call against the file's contact; if MIND no longer has that contact, links a fresh one and tries once more. */
async function withContact(run: SyncRun, file: FileRow, work: (contactId: string) => Promise<void>): Promise<void> {
  const contactId = await ensureContact(run, file);
  try {
    await work(contactId);
  } catch (err) {
    if (!(err instanceof MindError) || err.kind !== "not_found") throw err;
    // Forget the stale id everywhere it is held for this email, so the search starts clean.
    await run.db.update(files).set({ mindContactId: null }).where(and(eq(files.orgId, file.orgId), eq(files.mindContactId, contactId)));
    file.mindContactId = null;
    delete run.progress.contactId;
    await work(await ensureContact(run, file));
  }
}

/** True when another file of this company, for the same MIND contact, already holds a signed agreement. */
async function isAlreadyCustomer(run: SyncRun, file: FileRow): Promise<boolean> {
  const contactId = await ensureContact(run, file);
  const [signed] = await run.db
    .select({ id: files.id })
    .from(files)
    .where(and(eq(files.orgId, file.orgId), eq(files.mindContactId, contactId), eq(files.agreementStatus, "signed"), ne(files.id, file.id)))
    .limit(1);
  return Boolean(signed);
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const obj = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

function activityText(file: FileRow, agreementName: string, extra?: string): string {
  return [agreementName ? `Agreement: ${agreementName}` : "", `File ${file.reference} in Signgate: ${fileUrl(file.id)}`, extra ?? ""].filter(Boolean).join("\n");
}

function localDay(at: Date, timeZone: string | null): string {
  try {
    // en-CA formats a date as YYYY-MM-DD.
    return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  } catch {
    return at.toISOString().slice(0, 10);
  }
}

/** The expiry reminder this envelope put on the MIND calendar, if any. */
async function calendarEventOf(db: DbOrTx, orgId: string, envelopeId: string | null): Promise<string | null> {
  if (!envelopeId) return null;
  const rows = await db
    .select({ progress: mindSync.progress })
    .from(mindSync)
    .where(and(eq(mindSync.orgId, orgId), eq(mindSync.envelopeId, envelopeId), eq(mindSync.event, "agreement.sent")));
  for (const row of rows) {
    const id = row.progress?.calendarEventId;
    if (id && id !== "done") return id;
  }
  return null;
}

/** The agreement is no longer waiting, so its expiry date comes off the calendar. A miss here is not worth a retry. */
async function removeExpiryFromCalendar(run: SyncRun): Promise<void> {
  await once(run, "calendarRemoved", async () => {
    const eventId = await calendarEventOf(run.db, run.row.orgId, run.row.envelopeId);
    if (!eventId) return;
    try {
      await run.client.deleteCalendarEvent(eventId);
    } catch (err) {
      if (err instanceof MindError && (err.kind === "not_found" || err.kind === "rejected")) return;
      throw err;
    }
  });
}

/**
 * The signed agreement as a document MIND can answer questions from: who agreed to
 * what, the values that were filled in, when each party signed, how to verify the
 * sealed copy, and the agreement's own wording.
 */
export function buildAgreementDocument(ctx: EnvelopeContext, agreementText: string | null): { title: string; content: string } {
  const { envelope, file, org, signers } = ctx;
  const company = org.legalName || org.name;
  const client = signers.find((s) => s.role === "client");
  const clientName = client?.name ?? file.clientName;
  const lines: string[] = [];
  lines.push(`# Signed agreement: ${envelope.templateName}`, "");
  lines.push(`Between ${company} and ${clientName}${file.clientCompany ? ` (${file.clientCompany})` : ""}.`);
  lines.push(`Client email: ${client?.email ?? file.clientEmail}`);
  lines.push(`File: ${file.reference} (${fileUrl(file.id)})`);
  if (envelope.completedAt) lines.push(`Completed: ${envelope.completedAt.toISOString()}`);
  lines.push("", "## Who signed");
  for (const signer of signers) {
    const party = signer.role === "client" ? "Client" : `For ${company}`;
    lines.push(`- ${party}: ${signer.name} (${signer.email}), ${signer.signedAt ? `signed ${signer.signedAt.toISOString()}` : "not signed"}`);
  }

  const values: string[] = [];
  for (const field of envelope.fields) {
    if (IMAGE_FIELD_TYPES.includes(field.type)) continue;
    const signer = signers.find((s) => s.role === field.role);
    const raw = field.role === "prefill" ? envelope.prefill?.[field.id] : signer?.values?.[field.id];
    const value = typeof raw === "boolean" ? (raw ? "Yes" : "No") : typeof raw === "string" ? raw.trim() : "";
    if (!value || value.startsWith("data:")) continue;
    values.push(`- ${field.label || "Value"}: ${value.slice(0, 500)}`);
  }
  if (values.length) lines.push("", "## Values filled in", ...values);

  lines.push("", "## Record");
  if (envelope.finalSha256) lines.push(`Sealed PDF SHA-256: ${envelope.finalSha256}`);
  lines.push(`Check a copy of the signed PDF at ${verifyUrl()}`);

  const wording = (agreementText ?? "").replace(/\u0000/g, "").trim();
  if (wording) {
    const cut = wording.length > MIND_DOCUMENT_TEXT_LIMIT;
    lines.push("", "## Agreement text", cut ? `${wording.slice(0, MIND_DOCUMENT_TEXT_LIMIT)}\n[The text continues in the signed PDF.]` : wording);
  } else {
    lines.push("", "The agreement is a scan with no readable text; see the signed PDF for its wording.");
  }
  return { title: `Signed agreement: ${clientName}, ${envelope.templateName}`.slice(0, 250), content: lines.join("\n") };
}

async function agreementText(ctx: EnvelopeContext): Promise<string | null> {
  try {
    const blob = await getBlob(ctx.org.id, ctx.envelope.pdfBlobId);
    if (!blob) return null;
    const extracted = await extractText(new Uint8Array(blob.bytes));
    return extracted.scanned ? null : extracted.pageText.join("\n\n");
  } catch {
    // The wording is a bonus; the rest of the record is still worth saving.
    return null;
  }
}

async function syncEvent(run: SyncRun): Promise<void> {
  const { row, client, db } = run;
  const file = await loadFile(db, row.orgId, row.fileId);
  // The file was deleted after the event was queued: there is nobody to write about.
  if (!file) return;
  const payload = obj(row.payload);
  const agreementName = str(payload.agreementName);
  const clientName = str(obj(payload.client).name) || file.clientName;

  const note = (title: string, extra?: string, type: "note" | "email" = "note") =>
    once(run, "activity", () => withContact(run, file, (id) => client.logActivity(id, { type, title: `Signgate: ${title}`.slice(0, 200), description: activityText(file, agreementName, extra) })));
  const stage = (value: "proposal" | "closed" | "lost", type?: "customer") =>
    once(run, "stage", async () => {
      // Someone who has already signed an agreement with this company stays a customer,
      // whatever happens to a later one.
      if (value !== "closed" && (await isAlreadyCustomer(run, file))) return;
      await withContact(run, file, (id) => client.updateContact(id, { stage: value, ...(type ? { type } : {}) }));
    });

  switch (row.event) {
    case "file.created":
      await ensureContact(run, file);
      return;

    case "agreement.sent": {
      await stage("proposal");
      await note(`Agreement sent to ${clientName}`, undefined, "email");
      if (run.connection.calendarAware && row.envelopeId) {
        await once(run, "calendarEventId", async () => {
          const [envelope] = await db
            .select({ expiresAt: envelopes.expiresAt, status: envelopes.status })
            .from(envelopes)
            .where(and(eq(envelopes.id, row.envelopeId as string), eq(envelopes.orgId, row.orgId)))
            .limit(1);
          // Only while it is still out: there is nothing to watch for once it is signed or cancelled.
          // "draft" counts: that is an agreement whose link works but whose email did not go out.
          if (!envelope?.expiresAt || envelope.expiresAt.getTime() <= run.now.getTime() || !["draft", "sent", "viewed", "client_signed"].includes(envelope.status)) return null;
          return client.createCalendarEvent({
            title: `Agreement expires: ${clientName} (${file.reference})`,
            description: activityText(file, agreementName, "If it is still unsigned on this day, the signing link stops working."),
            start: envelope.expiresAt,
            allDay: true,
          });
        });
      }
      return;
    }

    case "agreement.viewed":
      await note(`Agreement opened by ${clientName}`);
      return;

    case "agreement.signed": {
      await note(`Agreement signed by ${clientName}`);
      await once(run, "task", async () => {
        const ctx = row.envelopeId ? await loadEnvelopeContext(db, row.envelopeId) : null;
        // A countersignature is owed only while the envelope is still waiting on the company.
        const waiting = ctx && ctx.org.id === row.orgId && ctx.envelope.status === "client_signed" ? ctx.signers.find((s) => s.role === "company" && s.status !== "signed") : null;
        if (!ctx || !waiting) return null;
        return client.createTask({
          title: `Countersign ${clientName}'s agreement`.slice(0, 200),
          description: activityText(file, agreementName, `${waiting.name} is asked to sign for ${ctx.org.name}.`),
          dueDate: localDay(new Date(run.now.getTime() + 2 * DAY_MS), orgTimeZone(ctx.org)),
          tags: ["signgate"],
        });
      });
      return;
    }

    case "agreement.completed": {
      await stage("closed", "customer");
      await note("Agreement completed: all parties signed");
      await once(run, "document", async () => {
        const ctx = row.envelopeId ? await loadEnvelopeContext(db, row.envelopeId) : null;
        if (!ctx || ctx.org.id !== row.orgId || ctx.envelope.status !== "completed") return null;
        const doc = buildAgreementDocument(ctx, await agreementText(ctx));
        return client.saveDocument({ ...doc, source: "Signgate", tags: ["signgate", "agreement", "signed"], folder: "Signgate/Agreements" });
      });
      await removeExpiryFromCalendar(run);
      return;
    }

    case "agreement.declined": {
      const reason = cleanText(payload.reason, 500);
      await stage("lost");
      await note(`Agreement declined by ${clientName}`, reason ? `Reason given: ${reason}` : undefined);
      await removeExpiryFromCalendar(run);
      return;
    }

    case "agreement.voided": {
      const reason = cleanText(payload.reason, 500);
      await note("Agreement voided", reason ? `Reason: ${reason}` : undefined);
      await removeExpiryFromCalendar(run);
      return;
    }

    case "agreement.expired":
      await note(`Agreement expired before ${clientName} signed`);
      return;

    default:
      // An event this version does not send to MIND.
      return;
  }
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

type Outcome = { ok: true } | { ok: false; error: string; retry: boolean; quota?: boolean };

/** How long to leave MIND alone after it says the hourly request limit is used up. */
const QUOTA_WAIT_MS = 15 * 60_000;

async function settle(db: Db, row: MindSyncRow, outcome: Outcome, now: Date): Promise<"delivered" | "failed" | "pending"> {
  // Running out of MIND's hourly quota says nothing about this row, so it does not use up one of its attempts.
  const quota = !outcome.ok && outcome.quota === true;
  const giveUp = !outcome.ok && !quota && (!outcome.retry || row.attempts >= MIND_MAX_ATTEMPTS);
  const status = outcome.ok ? "delivered" : giveUp ? "failed" : "pending";
  const claimed = and(eq(mindSync.id, row.id), eq(mindSync.status, "pending"), eq(mindSync.attempts, row.attempts));
  const error = outcome.ok ? null : cleanText(outcome.error, 500) || "The sync failed.";
  await db.transaction(async (tx) => {
    const [mine] = await tx
      .update(mindSync)
      .set(
        outcome.ok
          ? { status, lastError: null, nextAttemptAt: null, deliveredAt: now }
          : quota
            ? { status, lastError: error, attempts: Math.max(0, row.attempts - 1), nextAttemptAt: new Date(now.getTime() + QUOTA_WAIT_MS) }
            : { status, lastError: error, nextAttemptAt: giveUp ? null : new Date(now.getTime() + mindRetryDelayMs(row.attempts)) },
      )
      .where(claimed)
      .returning({ id: mindSync.id });
    // Someone else settled it (the lease ran out while this runner was slow): leave their result alone.
    if (!mine) return;
    await tx
      .update(mindConnections)
      .set(outcome.ok ? { lastSyncAt: now, lastSyncStatus: "ok", lastError: null } : { lastSyncStatus: "failed", lastError: error })
      .where(eq(mindConnections.orgId, row.orgId));
    // On the file's timeline, not the envelope's: the signing certificate lists envelope events only.
    if (row.fileId && (outcome.ok || giveUp)) {
      await recordEvent(tx, {
        orgId: row.orgId,
        fileId: row.fileId,
        type: outcome.ok ? "mind.synced" : "mind.sync_failed",
        actor: systemActor(row.orgId),
        data: { event: row.event, ...(outcome.ok ? {} : { reason: error }) },
      });
    }
  });
  return status;
}

/**
 * Send queued MIND events that are due. Safe to run from several places at once: each
 * row is claimed by one runner. A file's events go in the order they happened, so a
 * row waits while an earlier row for the same file is still pending.
 */
export async function deliverPendingMindSync(opts: { orgId?: string; limit?: number; budgetMs?: number } & MindDeps = {}): Promise<{ delivered: number; failed: number }> {
  const db = await getDb();
  const clock = opts.now ?? (() => new Date());
  const started = Date.now();
  const budget = Math.max(1_000, Math.min(Number(opts.budgetMs) || 25_000, 50_000));
  const limit = Math.max(1, Math.min(Math.floor(Number(opts.limit)) || 20, 100));
  const earlier = alias(mindSync, "earlier");
  const totals = { delivered: 0, failed: 0 };

  for (let pass = 0; pass < MAX_PASSES && Date.now() - started < budget; pass++) {
    const now = clock();
    const due: SQL[] = [
      eq(mindSync.status, "pending"),
      or(isNull(mindSync.nextAttemptAt), lte(mindSync.nextAttemptAt, now)) as SQL,
      notExists(
        db
          .select({ one: sql`1` })
          .from(earlier)
          .where(and(eq(earlier.orgId, mindSync.orgId), eq(earlier.fileId, mindSync.fileId), eq(earlier.status, "pending"), lt(earlier.seq, mindSync.seq))),
      ),
    ];
    if (typeof opts.orgId === "string" && opts.orgId) due.push(eq(mindSync.orgId, opts.orgId));

    // Claiming counts the attempt and pushes the row past the lease; see deliverPendingWebhooks for why it is two statements.
    const claimed = await db.transaction(async (tx) => {
      const picked = await tx.select({ id: mindSync.id }).from(mindSync).where(and(...due)).orderBy(asc(mindSync.seq)).limit(limit).for("update", { skipLocked: true });
      if (picked.length === 0) return [];
      return tx
        .update(mindSync)
        .set({ attempts: sql`${mindSync.attempts} + 1`, nextAttemptAt: new Date(now.getTime() + CLAIM_LEASE_MS) })
        .where(and(inArray(mindSync.id, picked.map((p) => p.id)), eq(mindSync.status, "pending")))
        .returning();
    });
    if (claimed.length === 0) break;
    claimed.sort((a, b) => a.seq - b.seq);

    const clients = new Map<string, Awaited<ReturnType<typeof clientFor>>>();
    /** Companies whose key or quota failed in this pass: their other rows would fail the same way. */
    const blocked = new Map<string, { error: string; quota: boolean }>();
    for (const row of claimed) {
      let outcome: Outcome;
      try {
        if (!clients.has(row.orgId)) clients.set(row.orgId, await clientFor(db, row.orgId, opts));
        const access = clients.get(row.orgId);
        const stopped = blocked.get(row.orgId);
        if (row.attempts > MIND_MAX_ATTEMPTS) outcome = { ok: false, error: `Gave up after ${MIND_MAX_ATTEMPTS} attempts.`, retry: false };
        else if (!access) outcome = { ok: false, error: "MIND is not connected, or the saved key can no longer be read.", retry: false };
        else if (stopped) outcome = { ok: false, error: stopped.error, retry: true, quota: stopped.quota };
        else {
          await syncEvent({ db, client: access.client, connection: access.connection, row, progress: { ...(row.progress ?? {}) }, now: clock() });
          outcome = { ok: true };
        }
      } catch (err) {
        if (err instanceof MindError) {
          const quota = err.kind === "rate_limited";
          outcome = { ok: false, error: err.message, retry: err.retryable, quota };
          if (err.kind === "auth" || quota) blocked.set(row.orgId, { error: err.message, quota });
        } else {
          console.error("[mind] sync failed unexpectedly", err instanceof Error ? err.message : err);
          outcome = { ok: false, error: "Something unexpected went wrong while preparing this for MIND.", retry: true };
        }
      }
      try {
        const status = await settle(db, row, outcome, clock());
        if (status === "delivered") totals.delivered++;
        else totals.failed++;
      } catch {
        // Could not record the outcome. The lease will run out and the row is tried again;
        // the steps already made are remembered in its progress, so nothing is written twice.
        totals.failed++;
      }
    }
  }
  return totals;
}

/** Delete finished rows older than `olderThanDays`. Returns how many were removed. */
export async function pruneMindSync(olderThanDays = 30, now: Date = new Date()): Promise<number> {
  const days = Number.isFinite(olderThanDays) && olderThanDays >= 1 ? olderThanDays : 30;
  const db = await getDb();
  const removed = await db
    .delete(mindSync)
    .where(and(ne(mindSync.status, "pending"), lt(mindSync.createdAt, new Date(now.getTime() - days * DAY_MS))))
    .returning({ id: mindSync.id });
  return removed.length;
}

// ---------------------------------------------------------------------------
// Reading from MIND
// ---------------------------------------------------------------------------

export interface MindBrief {
  text: string;
  sources: string[];
  fetchedAt: Date;
}

/**
 * What MIND knows about a file's client, for the "From MIND" card. Asked at most once
 * every ten minutes per file. Returns null when MIND is not connected, has nothing to
 * say, or cannot be reached: the card is simply not shown.
 */
export async function getMindBrief(actor: Actor, fileId: string, deps: MindDeps = {}): Promise<MindBrief | null> {
  const db = await getDb();
  await assertActiveActor(db, actor, "read");
  const file = await loadFile(db, actor.orgId, typeof fileId === "string" ? fileId : null);
  if (!file) throw new ServiceError("not_found", "That file does not exist, or belongs to a different company account.");
  const now = deps.now?.() ?? new Date();
  const fresh = file.mindBriefAt && now.getTime() - file.mindBriefAt.getTime() < MIND_BRIEF_TTL_MS;
  const cached = (): MindBrief | null => (file.mindBrief?.text && file.mindBriefAt ? { text: file.mindBrief.text, sources: file.mindBrief.sources ?? [], fetchedAt: file.mindBriefAt } : null);
  if (fresh) return cached();

  const access = await clientFor(db, actor.orgId, deps);
  if (!access) return null;
  try {
    const who = file.clientCompany ? `${file.clientName} at ${file.clientCompany}` : file.clientName;
    const answer = await access.client.retrieve(`What do we know about ${who}? Past agreements, terms, notes.`, 2000);
    const brief = { text: answer.text.trim().slice(0, 6000), sources: answer.sources };
    await db.update(files).set({ mindBrief: brief, mindBriefAt: now }).where(and(eq(files.id, file.id), eq(files.orgId, actor.orgId)));
    return brief.text ? { ...brief, fetchedAt: now } : null;
  } catch {
    // Remember the miss as well, so a MIND outage is not asked about on every page view.
    await db.update(files).set({ mindBriefAt: now }).where(and(eq(files.id, file.id), eq(files.orgId, actor.orgId))).catch(() => undefined);
    return cached();
  }
}

const contactCache = new Map<string, { at: number; contacts: { email: string | null; name: string; company: string | null }[] }>();
const CONTACT_CACHE_MS = 60_000;

/**
 * A MIND contact with this email, to fill in a new file's name and company. Null when
 * there is none, MIND is not connected, or MIND cannot be reached.
 */
export async function findMindContact(actor: Actor, email: unknown, deps: MindDeps = {}): Promise<{ name: string; company: string | null } | null> {
  const db = await getDb();
  await assertActiveActor(db, actor, "read");
  const wanted = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!wanted || wanted.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(wanted)) return null;
  const now = (deps.now?.() ?? new Date()).getTime();
  let entry = contactCache.get(actor.orgId);
  if (!entry || now - entry.at > CONTACT_CACHE_MS) {
    const access = await clientFor(db, actor.orgId, deps);
    if (!access) return null;
    // MIND allows a limited number of calls an hour; a form must not be able to spend them all.
    if (!(await rateLimit(`mind:lookup:${actor.orgId}`, 30, 3600)).ok) return null;
    try {
      entry = { at: now, contacts: await access.client.listContacts() };
      contactCache.set(actor.orgId, entry);
    } catch {
      return null;
    }
  }
  const match = entry.contacts.find((c) => c.email === wanted);
  return match && match.name ? { name: match.name, company: match.company } : null;
}

/** For tests: forget cached contact lists. */
export function resetMindCachesForTests(): void {
  contactCache.clear();
}

// ---------------------------------------------------------------------------
// Calendar-aware countersign reminders
// ---------------------------------------------------------------------------

function offsetMs(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - Math.floor(at.getTime() / 1000) * 1000;
}

/** 09:00 on the given local day (YYYY-MM-DD) in a time zone, as an instant. */
export function morningOf(day: string, timeZone: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, 9, 0, 0);
  let zone = "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    zone = timeZone;
  } catch {
    // An unknown zone falls back to UTC.
  }
  const first = guess - offsetMs(new Date(guess), zone);
  // Once more with the offset in force at the answer, which differs across a clock change.
  return new Date(guess - offsetMs(new Date(first), zone));
}

function awayBlocks(eventsList: MindCalendarEvent[]): { start: number; end: number }[] {
  const blocks: { start: number; end: number }[] = [];
  for (const event of eventsList) {
    const start = event.start.getTime();
    const end = event.end && event.end.getTime() > start ? event.end.getTime() : start + (event.allDay ? DAY_MS : 0);
    if (event.allDay) blocks.push({ start, end: Math.max(end, start + DAY_MS) });
    else if (end - start >= AWAY_BLOCK_MS) blocks.push({ start, end });
  }
  return blocks;
}

/**
 * Decides whether a countersign reminder due now should wait. It waits when the MIND
 * calendar shows an all-day event or a block of three hours or more in the next 24
 * hours, and it waits until 09:00 (company time) on the next day with no such block,
 * looking up to three days ahead. Pure, so the rule can be tested without a network.
 */
export function calendarHold(eventsList: MindCalendarEvent[], now: Date, timeZone: string): { until: Date; reason: string } | null {
  const blocks = awayBlocks(eventsList);
  const overlaps = (from: number, to: number) => blocks.find((b) => b.start < to && b.end > from);
  const today = overlaps(now.getTime(), now.getTime() + DAY_MS);
  if (!today) return null;
  for (let ahead = 1; ahead <= 3; ahead++) {
    const morning = morningOf(localDay(new Date(now.getTime() + ahead * DAY_MS), timeZone), timeZone);
    if (morning.getTime() <= now.getTime()) continue;
    if (!overlaps(morning.getTime(), morning.getTime() + HOUR_MS)) {
      const allDay = today.end - today.start >= DAY_MS;
      return { until: morning, reason: allDay ? "the MIND calendar shows an all-day event" : "the MIND calendar shows a block of three hours or more" };
    }
  }
  // Away for days: a reminder that never arrives helps nobody.
  return null;
}

/**
 * For the scheduled job: whether to hold a countersign reminder that is due, and until
 * when. Never throws and never holds when MIND is not connected, the calendar option
 * is off, MIND cannot be reached, or this reminder has already been held twice.
 */
export async function countersignReminderHold(
  input: { orgId: string; fileId: string; envelopeId: string; lastReminderAt: Date | null; timeZone: string | null },
  now: Date,
  deps: MindDeps = {},
): Promise<{ until: Date; reason: string } | null> {
  try {
    const db = await getDb();
    const access = await clientFor(db, input.orgId, deps);
    if (!access || !access.connection.calendarAware) return null;
    const since = input.lastReminderAt ?? new Date(0);
    const [held] = await db
      .select({ n: count() })
      .from(events)
      .where(and(eq(events.orgId, input.orgId), eq(events.fileId, input.fileId), eq(events.type, "countersign.reminder_held"), gt(events.createdAt, since), sql`${events.data}->>'envelopeId' = ${input.envelopeId}`));
    if ((held?.n ?? 0) >= MAX_CALENDAR_HOLDS) return null;
    const upcoming = await access.client.listCalendar(now, new Date(now.getTime() + 5 * DAY_MS));
    return calendarHold(upcoming, now, input.timeZone ?? "UTC");
  } catch {
    return null;
  }
}
