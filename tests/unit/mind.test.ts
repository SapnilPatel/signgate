import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deflateSync, gunzipSync } from "node:zlib";
import { and, asc, eq, like } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { getDb } from "@/lib/db";
import { envelopes, events, files, mindConnections, mindSync, orgs, templates, users, type FileRow, type Org, type Template, type User } from "@/lib/db/schema";
import { newId } from "@/lib/ids";
import type { Field, OrgSettings } from "@/lib/types";
import { MindError, mindClient, type MindCalendarEvent, type MindFetch } from "@/lib/mind/client";
import { open, seal } from "@/lib/mind/secret-box";
import { putBlob } from "@/lib/services/blobs";
import { ServiceError, type Actor } from "@/lib/services/context";
import { clearTestOutbox, getTestOutbox, setTestEmailUnconfigured } from "@/lib/services/email";
import { countersign, voidEnvelope } from "@/lib/services/envelopes";
import { describeEvent } from "@/lib/services/events";
import { createFile } from "@/lib/services/files";
import { runScheduledJobs } from "@/lib/services/jobs";
import {
  MIND_BRIEF_TTL_MS,
  MIND_DOCUMENT_TEXT_LIMIT,
  MIND_MAX_ATTEMPTS,
  buildAgreementDocument,
  calendarHold,
  connectMind,
  deliverPendingMindSync,
  disconnectMind,
  findMindContact,
  getMindBrief,
  getMindStatus,
  isMindConnected,
  listMindSync,
  mindRetryDelayMs,
  morningOf,
  pruneMindSync,
  resetMindCachesForTests,
  retryFailedMindSync,
  setMindCalendarAware,
  testMindConnection,
} from "@/lib/services/mind";
import { enqueueMindEvent } from "@/lib/services/mind-outbox";
import { declineSigning, getSigningSession, loadEnvelopeContext, submitSigning } from "@/lib/services/signing";

// ---------------------------------------------------------------------------
// A stand-in for MIND. Tests never touch the network.
// ---------------------------------------------------------------------------

const KEY = "mind_test_0123456789abcdefWXYZ";

interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
  gzip: boolean;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

class FakeMind {
  contacts: Record<string, unknown>[] = [];
  activities: { contactId: string; type: string; title: string; description?: string }[] = [];
  documents: Record<string, unknown>[] = [];
  tasks: Record<string, unknown>[] = [];
  calendar: Record<string, unknown>[] = [];
  deletedEvents: string[] = [];
  calls: Call[] = [];
  brief = "Casey signed a services agreement in 2025. Prefers email. Fee: 4,500 a month.";
  /** Return a Response to answer a call yourself (to fail it); return nothing to let the fake answer. */
  intercept: (call: Call) => Response | undefined | void = () => undefined;
  private n = 0;

  count(method: string, pathPart: string): number {
    return this.calls.filter((c) => c.method === method && c.path.includes(pathPart)).length;
  }

  fetch: MindFetch = async (url, init) => {
    const u = new URL(url);
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const gzip = headers["content-encoding"] === "gzip";
    const raw = init.body === undefined || init.body === null ? null : gzip ? gunzipSync(init.body as Uint8Array).toString("utf8") : String(init.body);
    const call: Call = { method: String(init.method), path: u.pathname + u.search, headers, body: raw ? JSON.parse(raw) : null, gzip };
    this.calls.push(call);
    if (headers["x-api-key"] !== KEY) return json(401, { detail: "Invalid API key" });
    const taken = this.intercept(call);
    if (taken) return taken;

    const path = u.pathname;
    const body = call.body ?? {};
    const contact = /^\/developer\/v1\/crm\/contacts\/([^/]+)$/.exec(path);
    const activity = /^\/developer\/v1\/crm\/contacts\/([^/]+)\/activities$/.exec(path);
    const event = /^\/developer\/v1\/life\/calendar\/([^/]+)$/.exec(path);
    if (path === "/developer/v1/crm/contacts" && call.method === "GET") return json(200, { contacts: this.contacts });
    if (path === "/developer/v1/crm/contacts" && call.method === "POST") {
      const created = { contact_id: `c_${++this.n}`, ...body };
      this.contacts.push(created);
      return json(200, created);
    }
    if (contact && call.method === "PATCH") {
      const found = this.contacts.find((c) => c.contact_id === decodeURIComponent(contact[1]));
      if (!found) return json(404, { detail: "Contact not found" });
      Object.assign(found, body);
      return json(200, found);
    }
    if (activity && call.method === "POST") {
      const contactId = decodeURIComponent(activity[1]);
      if (!this.contacts.some((c) => c.contact_id === contactId)) return json(404, { detail: "Contact not found" });
      this.activities.push({ contactId, ...(body as { type: string; title: string; description?: string }) });
      return json(200, { activity_id: `a_${++this.n}`, ...body });
    }
    if (path === "/developer/v1/documents" && call.method === "POST") {
      const doc = { id: `d_${++this.n}`, ...body };
      this.documents.push(doc);
      return json(200, doc);
    }
    if (path === "/developer/v1/tasks" && call.method === "POST") {
      const task = { task_id: `t_${++this.n}`, ...body };
      this.tasks.push(task);
      return json(200, task);
    }
    if (path === "/developer/v1/query" && call.method === "POST") return json(200, { response: this.brief, sources: ["Signed agreement: Casey"], credits_used: 0 });
    if (path === "/developer/v1/life/calendar" && call.method === "GET") return json(200, { events: this.calendar });
    if (path === "/developer/v1/life/calendar" && call.method === "POST") {
      const created = { event_id: `e_${++this.n}`, ...body };
      this.calendar.push(created);
      return json(200, created);
    }
    if (event && call.method === "DELETE") {
      const id = decodeURIComponent(event[1]);
      this.deletedEvents.push(id);
      this.calendar = this.calendar.filter((e) => e.event_id !== id);
      return json(200, {});
    }
    return json(404, { detail: "Not found" });
  };
}

// ---------------------------------------------------------------------------
// Fixtures (test data only)
// ---------------------------------------------------------------------------

function crc32(bytes: Uint8Array): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return ~crc >>> 0;
}
function pngChunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
}
function makePng(width = 40, height = 12): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const row = Buffer.alloc(1 + width * 4);
  for (let x = 0; x < width; x++) row.set([20, 30, 90, x % 3 === 0 ? 255 : 0], 1 + x * 4);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}
const SIGNATURE = `data:image/png;base64,${makePng().toString("base64")}`;

async function makePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  page.drawText("Client Services Agreement", { x: 72, y: 700, size: 16 });
  page.drawText("The client engages the company on the terms set out here for a monthly fee.", { x: 72, y: 670, size: 11 });
  return doc.save();
}

let seq = 0;
const next = () => ++seq;
function field(id: string, type: Field["type"], role: Field["role"], required: boolean, extra: Partial<Field> = {}): Field {
  const n = next();
  return { id, page: 0, x: 0.1, y: 0.2 + (n % 12) * 0.05, w: 0.3, h: 0.04, type, role, required, label: id.replace(/_/g, " "), source: "manual", ...extra };
}
const fieldsFor = (company: boolean): Field[] => [
  field("p_name", "text", "prefill", false, { mergeKey: "client_name", label: "Client name" }),
  field("c_sig", "signature", "client", true, { label: "Client signature" }),
  field("c_note", "text", "client", false, { label: "Monthly fee" }),
  field("c_agree", "checkbox", "client", false, { label: "I agree to the fee schedule" }),
  field("c_date", "date_signed", "client", true, { label: "Client signing date" }),
  ...(company ? [field("k_sig", "signature", "company", true, { label: "Company signature" }), field("k_date", "date_signed", "company", true)] : []),
];

interface World {
  org: Org;
  owner: User;
  actor: Actor;
  template: Template;
}
const actorFor = (user: User): Actor => ({ type: "user", orgId: user.orgId, userId: user.id, role: user.role, label: `${user.name} (${user.email})` });

async function addUser(orgId: string, role: User["role"]): Promise<User> {
  const db = await getDb();
  const n = next();
  const [user] = await db
    .insert(users)
    .values({ id: newId("usr"), orgId, email: `team${n}@company.test`, name: `Team Member ${n}`, title: "Director", passwordHash: "not-a-real-hash", role, emailVerifiedAt: new Date() })
    .returning();
  return user;
}

async function makeWorld(opts: { company?: boolean; settings?: OrgSettings } = {}): Promise<World> {
  const db = await getDb();
  const n = next();
  const [org] = await db
    .insert(orgs)
    .values({ id: newId("org"), name: `Northwind Test ${n}`, legalName: `Northwind Test ${n} Ltd`, slug: `northwind-mind-${n}`, settings: { timeZone: "UTC", ...(opts.settings ?? {}) } })
    .returning();
  const owner = await addUser(org.id, "owner");
  const blob = await putBlob(db, { orgId: org.id, bytes: await makePdf(), contentType: "application/pdf", filename: "agreement.pdf" });
  const [template] = await db
    .insert(templates)
    .values({ id: newId("tpl"), orgId: org.id, name: "Client Services Agreement", status: "active", isDefault: true, pdfBlobId: blob.id, pages: [{ width: 612, height: 792 }], fields: fieldsFor(opts.company !== false), version: 1, createdBy: owner.id })
    .returning();
  return { org, owner, actor: actorFor(owner), template };
}

/** A company with MIND connected to the given fake. */
async function connected(fake: FakeMind, opts: { company?: boolean; settings?: OrgSettings } = {}): Promise<World> {
  const world = await makeWorld(opts);
  await connectMind(world.actor, { apiKey: KEY }, undefined, { fetch: fake.fetch });
  fake.calls.length = 0;
  return world;
}

async function openFile(world: World, extra: Record<string, unknown> = {}) {
  const n = next();
  const made = await createFile(world.actor, { clientName: `Casey Example ${n}`, clientEmail: `client${n}@client.test`, clientCompany: "Example Holdings", send: true, ...extra });
  const db = await getDb();
  const [envelope] = await db.select().from(envelopes).where(eq(envelopes.fileId, made.file.id));
  const signingUrl = made.agreement.signingUrl ?? "";
  return { file: made.file, envelopeId: envelope?.id ?? "", secret: signingUrl.split("/sign/")[1] ?? "" };
}

const sign = (secret: string, values: Record<string, unknown> = {}) =>
  submitSigning(secret, { values: { c_sig: SIGNATURE, c_note: "4,500 a month", c_agree: true, ...values }, consent: true }, { ip: "203.0.113.9", userAgent: "TestBrowser/1.0" });

const deliver = (fake: FakeMind, at?: Date) => deliverPendingMindSync({ fetch: fake.fetch, ...(at ? { now: () => at } : {}) });
const later = (ms: number) => new Date(Date.now() + ms);

async function syncRows(orgId: string) {
  const db = await getDb();
  return db.select().from(mindSync).where(eq(mindSync.orgId, orgId)).orderBy(asc(mindSync.seq));
}
async function fileRow(id: string): Promise<FileRow> {
  const db = await getDb();
  const [row] = await db.select().from(files).where(eq(files.id, id));
  return row;
}
async function mindEvents(fileId: string) {
  const db = await getDb();
  return db.select().from(events).where(and(eq(events.fileId, fileId), like(events.type, "mind.%"))).orderBy(asc(events.createdAt), asc(events.id));
}
async function expectServiceError(promise: Promise<unknown>, code: ServiceError["code"]): Promise<ServiceError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, `expected a ServiceError(${code}) but the call succeeded`).toBeInstanceOf(ServiceError);
  expect((err as ServiceError).code).toBe(code);
  return err as ServiceError;
}

beforeEach(async () => {
  clearTestOutbox();
  resetMindCachesForTests();
  // Delivery and the scheduler work across every company, so each test starts with nothing queued.
  const db = await getDb();
  await db.delete(mindSync);
  await db.delete(envelopes);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------

describe("the stored key", () => {
  it("round-trips, and cannot be read with a different purpose or after tampering", () => {
    const sealed = seal(KEY, "mind-api-key");
    expect(sealed).not.toContain(KEY);
    expect(open(sealed, "mind-api-key")).toBe(KEY);
    expect(open(sealed, "something-else")).toBeNull();
    const parts = sealed.split(".");
    parts[2] = parts[2].slice(0, -2) + (parts[2].endsWith("AA") ? "BB" : "AA");
    expect(open(parts.join("."), "mind-api-key")).toBeNull();
    for (const bad of ["", "v1.a.b", "v2.a.b.c", null, 42, "not sealed"]) expect(open(bad, "mind-api-key")).toBeNull();
    // A fresh nonce every time: the same key never seals to the same text.
    expect(seal(KEY, "mind-api-key")).not.toBe(sealed);
  });
});

describe("the MIND client", () => {
  it("sends the key in headers only, to the configured host", async () => {
    const fake = new FakeMind();
    await mindClient(KEY, { fetch: fake.fetch, baseUrl: "https://mind.example" }).testConnection();
    const [call] = fake.calls;
    expect(call.headers["x-api-key"]).toBe(KEY);
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(call.path).toBe("/developer/v1/crm/contacts");
    expect(call.path).not.toContain(KEY);
  });

  it("sorts failures by whether trying again could help, and never repeats the key", async () => {
    const answer = (res: Response) => mindClient(KEY, { fetch: async () => res }).testConnection().then(() => null, (e: unknown) => e as MindError);
    const cases: [Response, MindError["kind"], boolean][] = [
      [json(401, { detail: `Invalid or revoked API key ${KEY}.` }), "auth", true],
      [json(403, { detail: "plan" }), "auth", true],
      [json(404, {}), "not_found", false],
      [json(429, {}), "rate_limited", true],
      [json(500, {}), "unavailable", true],
      [json(503, {}), "unavailable", true],
      [json(400, { detail: "stage must be one of" }), "rejected", false],
      [json(422, {}), "rejected", false],
    ];
    for (const [res, kind, retryable] of cases) {
      const err = await answer(res);
      expect(err, String(res.status)).toBeInstanceOf(MindError);
      expect(err!.kind).toBe(kind);
      expect(err!.retryable).toBe(retryable);
      expect(err!.message).not.toContain(KEY);
    }
    const network = await mindClient(KEY, { fetch: async () => { throw new TypeError("fetch failed"); } }).testConnection().then(() => null, (e: unknown) => e as MindError);
    expect(network!.kind).toBe("unavailable");
    const slow = await mindClient(KEY, { timeoutMs: 20, fetch: (_u, init) => new Promise((_res, rej) => init.signal!.addEventListener("abort", () => rej(Object.assign(new Error("timed out"), { name: "TimeoutError" })))) })
      .testConnection()
      .then(() => null, (e: unknown) => e as MindError);
    expect(slow!.kind).toBe("unavailable");
    expect(slow!.message).toMatch(/did not answer/);
  });

  it("retries a body the gateway blocked, gzipped", async () => {
    const fake = new FakeMind();
    let blockedOnce = false;
    fake.intercept = (call) => {
      if (call.path === "/developer/v1/documents" && !call.gzip) {
        blockedOnce = true;
        return new Response("<html>blocked</html>", { status: 403, headers: { "content-type": "text/html" } });
      }
    };
    const id = await mindClient(KEY, { fetch: fake.fetch }).saveDocument({ title: "T", content: "select * from clients; ../../etc" });
    expect(blockedOnce).toBe(true);
    expect(id).toMatch(/^d_/);
    expect(fake.documents[0].content).toBe("select * from clients; ../../etc");
  });

  it("reads answers defensively", async () => {
    const client = mindClient(KEY, { fetch: async () => json(200, { contacts: [{ contact_id: "c1", name: "A", email: "A@Example.com" }, { name: "no id" }, null, "junk"], events: [{ event_id: "e1", start_time: "nonsense" }] }) });
    expect(await client.listContacts()).toEqual([{ id: "c1", name: "A", email: "a@example.com", company: null, stage: null }]);
    expect(await client.listCalendar(new Date(), later(86_400_000))).toEqual([]);
    const empty = mindClient(KEY, { fetch: async () => new Response("not json", { status: 200 }) });
    expect(await empty.listContacts()).toEqual([]);
    expect(await empty.saveDocument({ title: "t", content: "c" })).toBeNull();
    await expect(empty.createContact({ name: "x" })).rejects.toBeInstanceOf(MindError);
  });
});

describe("connecting MIND", () => {
  it("tries the key first, stores it encrypted, and shows only its ending", async () => {
    const fake = new FakeMind();
    const world = await makeWorld();
    expect(await isMindConnected(world.org.id)).toBe(false);
    expect((await getMindStatus(world.actor)).connected).toBe(false);

    const status = await connectMind(world.actor, { apiKey: `  ${KEY}  ` }, undefined, { fetch: fake.fetch });
    expect(status).toMatchObject({ connected: true, keyHint: "WXYZ", keyReadable: true, calendarAware: true, connectedBy: world.owner.name });
    expect(JSON.stringify(status)).not.toContain(KEY);
    const db = await getDb();
    const [row] = await db.select().from(mindConnections).where(eq(mindConnections.orgId, world.org.id));
    expect(row.apiKeyEnc).not.toContain(KEY);
    expect(open(row.apiKeyEnc, "mind-api-key")).toBe(KEY);
    expect(await isMindConnected(world.org.id)).toBe(true);

    // Another company sees nothing of it.
    const other = await makeWorld();
    expect((await getMindStatus(other.actor)).connected).toBe(false);
    expect(await listMindSync(other.actor)).toEqual([]);
  });

  it("does not save a key MIND refuses, a malformed key, or anything while MIND is down", async () => {
    const fake = new FakeMind();
    const world = await makeWorld();
    for (const bad of ["", "   ", "short", "has spaces in the key 123", "x".repeat(400), null, 42]) await expectServiceError(connectMind(world.actor, { apiKey: bad }, undefined, { fetch: fake.fetch }), "invalid");
    const refused = await expectServiceError(connectMind(world.actor, { apiKey: "mind_wrong_key_0123456789" }, undefined, { fetch: fake.fetch }), "invalid");
    expect(refused.message).toMatch(/refused the API key/);
    expect(refused.message).not.toContain("mind_wrong_key_0123456789");
    await expectServiceError(connectMind(world.actor, { apiKey: KEY }, undefined, { fetch: async () => json(503, {}) }), "invalid");
    expect(await isMindConnected(world.org.id)).toBe(false);
  });

  it("is for owners and admins only", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    const member = actorFor(await addUser(world.org.id, "member"));
    await expectServiceError(connectMind(member, { apiKey: KEY }, undefined, { fetch: fake.fetch }), "forbidden");
    await expectServiceError(getMindStatus(member), "forbidden");
    await expectServiceError(listMindSync(member), "forbidden");
    await expectServiceError(disconnectMind(member), "forbidden");
    await expectServiceError(testMindConnection(member, { fetch: fake.fetch }), "forbidden");
    await expectServiceError(setMindCalendarAware(member, false), "forbidden");
    await expectServiceError(retryFailedMindSync(member), "forbidden");
    expect(await isMindConnected(world.org.id)).toBe(true);
  });

  it("tests the stored key and records what happened", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    expect(await testMindConnection(world.actor, { fetch: fake.fetch })).toEqual({ ok: true, error: null });
    const failed = await testMindConnection(world.actor, { fetch: async () => json(401, {}) });
    expect(failed.ok).toBe(false);
    expect(failed.error).toMatch(/refused the API key/);
    expect(await getMindStatus(world.actor)).toMatchObject({ lastSyncStatus: "failed" });
    expect((await testMindConnection(world.actor, { fetch: fake.fetch })).ok).toBe(true);
    expect((await getMindStatus(world.actor)).lastError).toBeNull();
    await expectServiceError(testMindConnection((await makeWorld()).actor, { fetch: fake.fetch }), "not_found");
  });

  it("disconnecting stops everything that was waiting", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    await openFile(world);
    expect((await syncRows(world.org.id)).every((r) => r.status === "pending")).toBe(true);
    await disconnectMind(world.actor);
    expect(await isMindConnected(world.org.id)).toBe(false);
    const rows = await syncRows(world.org.id);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.status === "failed" && /disconnected/.test(r.lastError ?? ""))).toBe(true);
    expect(await deliver(fake)).toEqual({ delivered: 0, failed: 0 });
    expect(fake.calls).toHaveLength(0);
    // Nothing more is queued once disconnected.
    await openFile(world);
    expect(await syncRows(world.org.id)).toHaveLength(rows.length);
  });
});

describe("queueing", () => {
  it("queues nothing for a company that has not connected MIND", async () => {
    const world = await makeWorld();
    await openFile(world);
    expect(await syncRows(world.org.id)).toEqual([]);
  });

  it("queues each event with its file and envelope, in order", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    const { file, envelopeId, secret } = await openFile(world);
    await getSigningSession(secret);
    const rows = await syncRows(world.org.id);
    expect(rows.map((r) => r.event)).toEqual(["file.created", "agreement.sent", "agreement.viewed"]);
    expect(rows.every((r) => r.fileId === file.id && r.status === "pending" && r.attempts === 0)).toBe(true);
    expect(rows.slice(1).every((r) => r.envelopeId === envelopeId)).toBe(true);
    expect(rows.map((r) => r.seq)).toEqual([...rows.map((r) => r.seq)].sort((a, b) => a - b));
  });

  it("cannot undo the change it rides on: a failure inside is contained", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    const db = await getDb();
    await db.transaction(async (tx) => {
      // A file id that does not exist breaks the insert's foreign key.
      await enqueueMindEvent(tx, world.org.id, "agreement.sent", { fileId: "file_does_not_exist" });
      // The surrounding transaction is still usable and commits.
      await tx.update(orgs).set({ legalName: "Still Committed Ltd" }).where(eq(orgs.id, world.org.id));
    });
    const [org] = await db.select().from(orgs).where(eq(orgs.id, world.org.id));
    expect(org.legalName).toBe("Still Committed Ltd");
    expect(await syncRows(world.org.id)).toEqual([]);
  });
});

describe("what reaches MIND over an agreement's life", () => {
  it("writes the contact, each step, a countersign task, and the signed agreement", async () => {
    const fake = new FakeMind();
    const world = await connected(fake, { company: true });
    const { file, envelopeId, secret } = await openFile(world);

    // File opened and agreement sent.
    expect(await deliver(fake)).toEqual({ delivered: 2, failed: 0 });
    expect(fake.contacts).toHaveLength(1);
    expect(fake.contacts[0]).toMatchObject({ name: file.clientName, email: file.clientEmail, company: "Example Holdings", type: "prospect", stage: "proposal", source: "Signgate" });
    const contactId = fake.contacts[0].contact_id as string;
    expect((await fileRow(file.id)).mindContactId).toBe(contactId);
    expect(fake.activities.map((a) => [a.type, a.title])).toEqual([["email", `Signgate: Agreement sent to ${file.clientName}`]]);
    expect(fake.activities[0].description).toContain(`/files/${file.id}`);
    expect(fake.activities[0].description).toContain("Client Services Agreement");
    // The expiry date goes on the calendar while the agreement is out.
    expect(fake.calendar).toHaveLength(1);
    expect(fake.calendar[0]).toMatchObject({ all_day: true });
    expect(String(fake.calendar[0].title)).toContain(file.reference);

    // Opened, then signed by the client: the company's signature is now owed.
    await getSigningSession(secret);
    await sign(secret);
    expect(await deliver(fake)).toEqual({ delivered: 2, failed: 0 });
    expect(fake.activities.map((a) => a.title).slice(1)).toEqual([`Signgate: Agreement opened by ${file.clientName}`, `Signgate: Agreement signed by ${file.clientName}`]);
    expect(fake.tasks).toHaveLength(1);
    expect(fake.tasks[0].title).toBe(`Countersign ${file.clientName}'s agreement`);
    expect(String(fake.tasks[0].due_date)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(fake.documents).toHaveLength(0);

    // Countersigned and sealed.
    expect((await countersign(world.actor, envelopeId, { signature: SIGNATURE })).completed).toBe(true);
    expect(await deliver(fake)).toEqual({ delivered: 1, failed: 0 });
    expect(fake.contacts[0]).toMatchObject({ stage: "closed", type: "customer" });
    expect(fake.activities.at(-1)!.title).toBe("Signgate: Agreement completed: all parties signed");
    expect(fake.activities.every((a) => a.contactId === contactId)).toBe(true);
    expect(fake.documents).toHaveLength(1);
    const doc = fake.documents[0];
    const ctx = (await loadEnvelopeContext(await getDb(), envelopeId))!;
    expect(doc).toMatchObject({ source: "Signgate", tags: ["signgate", "agreement", "signed"], folder: "Signgate/Agreements" });
    expect(String(doc.title)).toContain(file.clientName);
    const content = String(doc.content);
    for (const expected of [file.clientName, world.org.legalName!, file.reference, "Client Services Agreement", ctx.envelope.finalSha256!, "/verify", "Monthly fee: 4,500 a month", "I agree to the fee schedule: Yes", "monthly fee."]) {
      expect(content, expected).toContain(expected);
    }
    // Signature images are never sent.
    expect(content).not.toContain("data:image");
    // The expiry reminder comes off the calendar once nothing is waiting.
    expect(fake.deletedEvents).toHaveLength(1);
    expect(fake.calendar).toHaveLength(0);
    // One contact for the whole life of the file, found once.
    expect(fake.count("POST", "/crm/contacts")).toBe(1 + fake.activities.length);
    expect(fake.count("GET", "/crm/contacts")).toBe(1);

    // The file's timeline shows each sync; the signing certificate (envelope events) does not.
    const trail = await mindEvents(file.id);
    expect(trail.map((e) => e.type)).toEqual(Array(5).fill("mind.synced"));
    expect(trail.every((e) => e.envelopeId === null)).toBe(true);
    expect(describeEvent(trail.at(-1)!)).toBe("Synced to MIND: agreement completed and saved as a document");
    expect(await getMindStatus(world.actor)).toMatchObject({ lastSyncStatus: "ok", counts: { pending: 0, delivered: 5, failed: 0 } });
    const log = await listMindSync(world.actor);
    expect(log).toHaveLength(5);
    expect(log[0]).toMatchObject({ event: "agreement.completed", status: "delivered", fileReference: file.reference });

    // Running again writes nothing twice.
    const before = fake.calls.length;
    expect(await deliver(fake)).toEqual({ delivered: 0, failed: 0 });
    expect(fake.calls.length).toBe(before);

    // The key appears nowhere it could be read back.
    const db = await getDb();
    const everything = JSON.stringify([await syncRows(world.org.id), await db.select().from(events).where(eq(events.orgId, world.org.id)), await getMindStatus(world.actor), log]);
    expect(everything).not.toContain(KEY);
  });

  it("creates no task when nobody has to countersign", async () => {
    const fake = new FakeMind();
    const world = await connected(fake, { company: false });
    const { secret } = await openFile(world);
    await sign(secret);
    await runScheduledJobsWith(fake);
    await deliver(fake);
    expect(fake.tasks).toHaveLength(0);
    expect(fake.documents).toHaveLength(1);
    expect(fake.contacts[0]).toMatchObject({ stage: "closed" });
  });

  it("reuses a MIND contact with the same email, and the link another file already made", async () => {
    const fake = new FakeMind();
    fake.contacts.push({ contact_id: "existing_1", name: "Casey E.", email: "Returning@Client.Test", stage: "qualified" });
    const world = await connected(fake);
    const first = await openFile(world, { clientEmail: "returning@client.test" });
    await deliver(fake);
    expect(fake.contacts).toHaveLength(1);
    expect((await fileRow(first.file.id)).mindContactId).toBe("existing_1");
    expect(fake.count("GET", "/crm/contacts")).toBe(1);

    const second = await openFile(world, { clientEmail: "RETURNING@client.test" });
    await deliver(fake);
    expect((await fileRow(second.file.id)).mindContactId).toBe("existing_1");
    // The second file did not need to search MIND again.
    expect(fake.count("GET", "/crm/contacts")).toBe(1);
    expect(fake.contacts).toHaveLength(1);
  });

  it("does not link a contact across companies", async () => {
    const fake = new FakeMind();
    const a = await connected(fake);
    const b = await connected(fake);
    await openFile(a, { clientEmail: "shared@client.test" });
    await deliver(fake);
    fake.contacts.length = 0; // company B's MIND account knows nobody
    const inB = await openFile(b, { clientEmail: "shared@client.test" });
    await deliver(fake);
    // B searched and created its own contact; it did not borrow A's link.
    expect(fake.contacts).toHaveLength(1);
    expect((await fileRow(inB.file.id)).mindContactId).toBe(fake.contacts[0].contact_id);
  });

  it("records a decline with its reason, and a void", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    const declined = await openFile(world);
    await declineSigning(declined.secret, "The fee is too high");
    const voided = await openFile(world);
    await voidEnvelope(world.actor, voided.envelopeId, "Sent by mistake");
    await deliver(fake);
    await deliver(fake);
    const titles = fake.activities.map((a) => a.title);
    expect(titles).toContain(`Signgate: Agreement declined by ${declined.file.clientName}`);
    expect(titles).toContain("Signgate: Agreement voided");
    expect(fake.activities.find((a) => a.title.includes("declined"))!.description).toContain("The fee is too high");
    expect(fake.activities.find((a) => a.title.includes("voided"))!.description).toContain("Sent by mistake");
    expect(fake.contacts.find((c) => c.email === declined.file.clientEmail)).toMatchObject({ stage: "lost" });
    expect(fake.contacts.find((c) => c.email === voided.file.clientEmail)).toMatchObject({ stage: "proposal" });
    // Both expiry reminders came off the calendar.
    expect(fake.calendar).toHaveLength(0);
  });

  it("keeps a signed client a customer when a later agreement is sent or declined", async () => {
    const fake = new FakeMind();
    const world = await connected(fake, { company: false });
    const first = await openFile(world, { clientEmail: "loyal@client.test" });
    await sign(first.secret);
    await runScheduledJobsWith(fake);
    await deliver(fake);
    expect(fake.contacts[0]).toMatchObject({ stage: "closed", type: "customer" });
    const second = await openFile(world, { clientEmail: "loyal@client.test" });
    await declineSigning(second.secret, "Not this time");
    await deliver(fake);
    await deliver(fake);
    expect(fake.contacts).toHaveLength(1);
    expect(fake.contacts[0]).toMatchObject({ stage: "closed", type: "customer" });
    expect(fake.activities.at(-1)!.title).toContain("declined");
  });

  it("uses the calendar only while that option is on", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    await setMindCalendarAware(world.actor, false);
    await openFile(world);
    await deliver(fake);
    expect(fake.calendar).toHaveLength(0);
    expect(fake.count("POST", "/life/calendar")).toBe(0);
  });
});

/** The scheduler seals client-only agreements; MIND calls it makes go to the fake. */
async function runScheduledJobsWith(fake: FakeMind, at?: Date) {
  vi.stubGlobal("fetch", ((url: string, init: RequestInit) => fake.fetch(String(url), init)) as unknown as typeof fetch);
  try {
    return await runScheduledJobs(at);
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("when MIND fails", () => {
  it("keeps a file's events in order and resumes without writing anything twice", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    const { file, secret } = await openFile(world);
    await getSigningSession(secret);
    // MIND accepts the contact, then fails on the first activity.
    let failing = true;
    fake.intercept = (call) => (failing && call.path.endsWith("/activities") ? json(500, {}) : undefined);

    expect(await deliver(fake)).toEqual({ delivered: 1, failed: 1 });
    let rows = await syncRows(world.org.id);
    expect(rows.map((r) => [r.event, r.status, r.attempts])).toEqual([
      ["file.created", "delivered", 1],
      ["agreement.sent", "pending", 1],
      ["agreement.viewed", "pending", 0], // not attempted: it must not overtake "sent"
    ]);
    expect(rows[1].lastError).toMatch(/MIND had a problem \(500\)/);
    expect(rows[1].nextAttemptAt!.getTime()).toBeGreaterThan(Date.now() + 50_000);
    expect(rows[1].progress).toMatchObject({ stage: "done" });
    expect(fake.activities).toHaveLength(0);
    expect(await getMindStatus(world.actor)).toMatchObject({ lastSyncStatus: "failed" });

    // Too early: nothing is due.
    expect(await deliver(fake)).toEqual({ delivered: 0, failed: 0 });

    failing = false;
    const patchesBefore = fake.count("PATCH", "/crm/contacts/");
    expect(await deliver(fake, later(61_000))).toEqual({ delivered: 2, failed: 0 });
    rows = await syncRows(world.org.id);
    expect(rows.every((r) => r.status === "delivered")).toBe(true);
    expect(fake.activities.map((a) => a.title)).toEqual([`Signgate: Agreement sent to ${file.clientName}`, `Signgate: Agreement opened by ${file.clientName}`]);
    // The stage was already set on the first attempt and is not set again; one contact, one calendar entry.
    expect(fake.count("PATCH", "/crm/contacts/")).toBe(patchesBefore);
    expect(fake.contacts).toHaveLength(1);
    expect(fake.calendar).toHaveLength(1);
    expect(await getMindStatus(world.actor)).toMatchObject({ lastSyncStatus: "ok", lastError: null });
  });

  it("retries on the schedule, then gives up and says so on the file", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    const db = await getDb();
    const { file } = await openFile(world);
    await db.delete(mindSync).where(and(eq(mindSync.orgId, world.org.id), eq(mindSync.event, "agreement.sent")));
    fake.intercept = () => json(503, {});
    expect([1, 2, 3, 4, 5, 6, 9].map(mindRetryDelayMs)).toEqual([60_000, 240_000, 960_000, 3_840_000, 15_360_000, 61_440_000, 61_440_000]);

    let at = Date.now();
    for (let attempt = 1; attempt <= MIND_MAX_ATTEMPTS; attempt++) {
      expect(await deliver(fake, new Date(at))).toEqual({ delivered: 0, failed: 1 });
      const [row] = await syncRows(world.org.id);
      expect(row.attempts).toBe(attempt);
      expect(row.status).toBe(attempt < MIND_MAX_ATTEMPTS ? "pending" : "failed");
      at += mindRetryDelayMs(attempt) + 1_000;
    }
    expect(await deliver(fake, new Date(at))).toEqual({ delivered: 0, failed: 0 });
    const trail = await mindEvents(file.id);
    expect(trail.map((e) => e.type)).toEqual(["mind.sync_failed"]);
    expect(describeEvent(trail[0])).toMatch(/^MIND sync failed: file opened: MIND had a problem \(503\)/);

    // Once the problem is fixed, the owner can send what failed again.
    fake.intercept = () => undefined;
    expect(await retryFailedMindSync(world.actor)).toBe(1);
    expect(await deliver(fake, new Date(at))).toEqual({ delivered: 1, failed: 0 });
    expect(fake.contacts).toHaveLength(1);
    expect(await retryFailedMindSync(world.actor)).toBe(0);
  });

  it("does not retry a request MIND rejected outright", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    await openFile(world);
    fake.intercept = (call) => (call.method === "POST" && call.path === "/developer/v1/crm/contacts" ? json(422, { detail: "name too long" }) : undefined);
    await deliver(fake);
    const rows = await syncRows(world.org.id);
    expect(rows[0]).toMatchObject({ event: "file.created", status: "failed", attempts: 1, nextAttemptAt: null });
    expect(rows[0].lastError).toMatch(/did not accept the request \(422\)/);
  });

  it("stops calling MIND for a company whose key is refused, without touching other companies", async () => {
    const fake = new FakeMind();
    const blocked = await connected(fake);
    const fine = await connected(fake);
    await openFile(blocked);
    await openFile(blocked);
    await openFile(fine);
    const badOrg = new Set<string>();
    const db = await getDb();
    // The fake cannot tell companies apart by key, so refuse by which contact is being written.
    const blockedEmails = (await db.select().from(files).where(eq(files.orgId, blocked.org.id))).map((f) => f.clientEmail);
    let refusals = 0;
    fake.intercept = (call) => {
      if (call.method === "GET" && call.path === "/developer/v1/crm/contacts" && badOrg.size === 0 && refusals === 0) {
        refusals++;
        badOrg.add(blocked.org.id);
        return json(401, { detail: "revoked" });
      }
      if (call.body && blockedEmails.includes(String(call.body.email))) return json(401, {});
    };
    await deliverPendingMindSync({ orgId: blocked.org.id, fetch: fake.fetch });
    // One refused call, and the rest of that company's rows were not sent in this pass.
    expect(fake.calls).toHaveLength(1);
    const rows = await syncRows(blocked.org.id);
    expect(rows.filter((r) => r.attempts === 1).every((r) => r.status === "pending" && /refused the API key/.test(r.lastError ?? ""))).toBe(true);
    fake.intercept = () => undefined;
    await deliverPendingMindSync({ orgId: fine.org.id, fetch: fake.fetch });
    expect((await syncRows(fine.org.id)).every((r) => r.status === "delivered")).toBe(true);
  });

  it("waits out MIND's hourly limit without using up a row's attempts", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    await openFile(world);
    await openFile(world);
    fake.intercept = () => json(429, { detail: "Rate limit exceeded" });
    const t0 = new Date();
    for (let round = 0; round < 8; round++) await deliver(fake, new Date(t0.getTime() + round * 16 * 60_000));
    const rows = await syncRows(world.org.id);
    // Eight rounds against a closed door: nothing gave up, no attempt was spent, and MIND was asked once per round.
    expect(rows.every((r) => r.status === "pending" && r.attempts === 0)).toBe(true);
    // The first event of each file was tried and says why it is waiting; later ones wait their turn behind it.
    expect(rows.filter((r) => r.event === "file.created").every((r) => /hourly request limit/.test(r.lastError ?? ""))).toBe(true);
    expect(fake.calls).toHaveLength(8);
    fake.intercept = () => undefined;
    await deliver(fake, new Date(t0.getTime() + 9 * 16 * 60_000));
    await deliver(fake, new Date(t0.getTime() + 9 * 16 * 60_000));
    expect((await syncRows(world.org.id)).every((r) => r.status === "delivered")).toBe(true);
    expect(fake.contacts).toHaveLength(2);
  });

  it("puts the expiry date on the calendar for an agreement whose email did not go out", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    setTestEmailUnconfigured(true);
    try {
      const { envelopeId } = await openFile(world);
      const db = await getDb();
      const [envelope] = await db.select().from(envelopes).where(eq(envelopes.id, envelopeId));
      // Link only: the envelope stays a draft, but its link works and it still expires.
      expect(envelope.status).toBe("draft");
      await deliver(fake);
      expect(fake.calendar).toHaveLength(1);
    } finally {
      setTestEmailUnconfigured(false);
    }
  });

  it("links a fresh contact when MIND no longer has the one on file", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    const { file, secret } = await openFile(world);
    await deliver(fake);
    const stale = (await fileRow(file.id)).mindContactId;
    fake.contacts.length = 0; // the contact was deleted in MIND
    await getSigningSession(secret);
    expect(await deliver(fake)).toEqual({ delivered: 1, failed: 0 });
    const fresh = (await fileRow(file.id)).mindContactId;
    expect(fresh).not.toBe(stale);
    expect(fake.contacts).toHaveLength(1);
    expect(fake.activities.at(-1)).toMatchObject({ contactId: fresh, title: `Signgate: Agreement opened by ${file.clientName}` });
  });

  it("never lets a MIND outage touch signing", async () => {
    const fake = new FakeMind();
    const world = await connected(fake, { company: true });
    fake.intercept = () => json(500, {});
    vi.stubGlobal("fetch", (async () => { throw new TypeError("network down"); }) as unknown as typeof fetch);
    const { envelopeId, secret, file } = await openFile(world);
    await getSigningSession(secret);
    await sign(secret);
    expect((await countersign(world.actor, envelopeId, { signature: SIGNATURE })).completed).toBe(true);
    expect((await fileRow(file.id)).agreementStatus).toBe("signed");
    expect(getTestOutbox().some((m) => m.kind === "completed")).toBe(true);
    const summary = await runScheduledJobs();
    expect(summary.errors).toEqual([]);
    expect((await syncRows(world.org.id)).some((r) => r.status === "pending")).toBe(true);
  });

  it("gives up cleanly when the stored key can no longer be read", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    await openFile(world);
    const db = await getDb();
    await db.update(mindConnections).set({ apiKeyEnc: "v1.garbage.garbage.garbage" }).where(eq(mindConnections.orgId, world.org.id));
    await deliver(fake);
    expect(fake.calls).toHaveLength(0);
    expect((await syncRows(world.org.id))[0]).toMatchObject({ status: "failed" });
    expect((await getMindStatus(world.actor)).keyReadable).toBe(false);
    expect((await testMindConnection(world.actor, { fetch: fake.fetch })).error).toMatch(/can no longer be read/);
  });

  it("removes old finished rows and keeps pending ones", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    await openFile(world);
    await deliver(fake);
    await openFile(world);
    const db = await getDb();
    await db.update(mindSync).set({ createdAt: new Date(Date.now() - 40 * 86_400_000) }).where(eq(mindSync.orgId, world.org.id));
    const before = await syncRows(world.org.id);
    expect(await pruneMindSync(30)).toBe(before.filter((r) => r.status !== "pending").length);
    expect((await syncRows(world.org.id)).every((r) => r.status === "pending")).toBe(true);
  });
});

describe("the signed agreement document", () => {
  it("caps long wording and says when there is none", async () => {
    const fake = new FakeMind();
    const world = await connected(fake, { company: false });
    const { envelopeId, secret } = await openFile(world);
    await sign(secret);
    await runScheduledJobsWith(fake);
    const ctx = (await loadEnvelopeContext(await getDb(), envelopeId))!;
    const long = buildAgreementDocument(ctx, "x".repeat(MIND_DOCUMENT_TEXT_LIMIT + 500));
    expect(long.content).toContain("[The text continues in the signed PDF.]");
    expect(long.content.length).toBeLessThan(MIND_DOCUMENT_TEXT_LIMIT + 2500);
    expect(buildAgreementDocument(ctx, null).content).toContain("a scan with no readable text");
    expect(long.title.length).toBeLessThanOrEqual(250);
  });
});

describe("reading from MIND", () => {
  it("shows what MIND knows about a client, asking at most once every ten minutes", async () => {
    const fake = new FakeMind();
    const world = await connected(fake);
    const { file } = await openFile(world);
    const t0 = new Date();
    const brief = await getMindBrief(world.actor, file.id, { fetch: fake.fetch, now: () => t0 });
    expect(brief).toMatchObject({ text: fake.brief, sources: ["Signed agreement: Casey"] });
    const query = fake.calls.find((c) => c.path === "/developer/v1/query")!;
    expect(query.body).toMatchObject({ retrieve_only: true, mode: "hybrid" });
    expect(String(query.body!.query)).toContain(file.clientName);

    fake.brief = "Something newer";
    expect((await getMindBrief(world.actor, file.id, { fetch: fake.fetch, now: () => new Date(t0.getTime() + MIND_BRIEF_TTL_MS - 1000) }))!.text).not.toBe("Something newer");
    expect(fake.count("POST", "/developer/v1/query")).toBe(1);
    expect((await getMindBrief(world.actor, file.id, { fetch: fake.fetch, now: () => new Date(t0.getTime() + MIND_BRIEF_TTL_MS + 1000) }))!.text).toBe("Something newer");
    expect(fake.count("POST", "/developer/v1/query")).toBe(2);
  });

  it("shows nothing when MIND is not connected, has nothing, or is down, and does not hammer it", async () => {
    const fake = new FakeMind();
    const plain = await makeWorld();
    const unconnected = await openFile(plain);
    expect(await getMindBrief(plain.actor, unconnected.file.id, { fetch: fake.fetch })).toBeNull();
    expect(fake.calls).toHaveLength(0);

    const world = await connected(fake);
    const { file } = await openFile(world);
    fake.brief = "   ";
    expect(await getMindBrief(world.actor, file.id, { fetch: fake.fetch })).toBeNull();

    const other = await openFile(world);
    const down: MindFetch = async () => json(503, {});
    let asked = 0;
    const counting: MindFetch = (u, i) => (asked++, down(u, i));
    expect(await getMindBrief(world.actor, other.file.id, { fetch: counting })).toBeNull();
    expect(await getMindBrief(world.actor, other.file.id, { fetch: counting })).toBeNull();
    expect(asked).toBe(1);
  });

  it("refuses a file that belongs to another company", async () => {
    const fake = new FakeMind();
    const mine = await connected(fake);
    const theirs = await connected(fake);
    const { file } = await openFile(theirs);
    await expectServiceError(getMindBrief(mine.actor, file.id, { fetch: fake.fetch }), "not_found");
    expect(fake.count("POST", "/developer/v1/query")).toBe(0);
  });

  it("finds a contact by email to fill in a new file", async () => {
    const fake = new FakeMind();
    fake.contacts.push({ contact_id: "c9", name: "Morgan Reyes", email: "morgan@reyes.test", company: "Reyes Studio" }, { contact_id: "c10", name: "", email: "noname@reyes.test" });
    const world = await connected(fake);
    expect(await findMindContact(world.actor, " Morgan@Reyes.test ", { fetch: fake.fetch })).toEqual({ name: "Morgan Reyes", company: "Reyes Studio" });
    expect(await findMindContact(world.actor, "nobody@reyes.test", { fetch: fake.fetch })).toBeNull();
    expect(await findMindContact(world.actor, "noname@reyes.test", { fetch: fake.fetch })).toBeNull();
    // One list call served all three lookups.
    expect(fake.count("GET", "/crm/contacts")).toBe(1);
    for (const bad of ["", "not-an-email", null, 42, "a@b"]) expect(await findMindContact(world.actor, bad, { fetch: fake.fetch })).toBeNull();
    expect(await findMindContact((await makeWorld()).actor, "morgan@reyes.test", { fetch: fake.fetch })).toBeNull();
    resetMindCachesForTests();
    expect(await findMindContact(world.actor, "morgan@reyes.test", { fetch: async () => json(500, {}) })).toBeNull();
  });
});

describe("calendar-aware countersign reminders", () => {
  const at = (iso: string) => new Date(iso);
  const event = (start: string, end: string | null, allDay = false): MindCalendarEvent => ({ id: "e", title: "x", start: at(start), end: end ? at(end) : null, allDay });

  it("works out 09:00 in the company's time zone, across clock changes", () => {
    expect(morningOf("2026-11-20", "UTC").toISOString()).toBe("2026-11-20T09:00:00.000Z");
    expect(morningOf("2026-11-20", "America/Los_Angeles").toISOString()).toBe("2026-11-20T17:00:00.000Z");
    expect(morningOf("2026-07-20", "America/Los_Angeles").toISOString()).toBe("2026-07-20T16:00:00.000Z");
    expect(morningOf("2026-07-20", "Asia/Kolkata").toISOString()).toBe("2026-07-20T03:30:00.000Z");
    expect(morningOf("2026-07-20", "Not/AZone").toISOString()).toBe("2026-07-20T09:00:00.000Z");
  });

  it("holds for an all-day event or a long block, until the next free morning", () => {
    const now = at("2026-11-17T15:00:00Z");
    expect(calendarHold([], now, "UTC")).toBeNull();
    // A two-hour meeting is busy, not away.
    expect(calendarHold([event("2026-11-17T16:00:00Z", "2026-11-17T18:00:00Z")], now, "UTC")).toBeNull();
    // Something long, but more than a day off.
    expect(calendarHold([event("2026-11-19T08:00:00Z", "2026-11-19T18:00:00Z")], now, "UTC")).toBeNull();

    const offsite = calendarHold([event("2026-11-17T16:00:00Z", "2026-11-17T20:00:00Z")], now, "UTC");
    expect(offsite?.until.toISOString()).toBe("2026-11-18T09:00:00.000Z");
    expect(offsite?.reason).toMatch(/three hours or more/);

    const travel = calendarHold([event("2026-11-17T00:00:00Z", null, true), event("2026-11-18T00:00:00Z", null, true)], now, "UTC");
    expect(travel?.until.toISOString()).toBe("2026-11-19T09:00:00.000Z");
    expect(travel?.reason).toMatch(/all-day event/);

    // Away for days: send anyway rather than wait indefinitely.
    const week = ["17", "18", "19", "20", "21"].map((d) => event(`2026-11-${d}T00:00:00Z`, null, true));
    expect(calendarHold(week, now, "UTC")).toBeNull();
  });

  it("moves a due reminder to the free morning, at most twice, then sends it", async () => {
    const fake = new FakeMind();
    const world = await connected(fake, { company: true, settings: { reminderEveryDays: 1, maxReminders: 5 } });
    const { file, envelopeId, secret } = await openFile(world);
    await sign(secret);
    const db = await getDb();
    const due = async () => (await db.select().from(envelopes).where(eq(envelopes.id, envelopeId)))[0];
    const start = (await due()).nextReminderAt!;
    expect(start).toBeTruthy();
    const mailsToOwner = () => getTestOutbox().filter((m) => m.to === world.owner.email && m.kind === "countersign_request").length;
    const baseline = mailsToOwner();

    // The calendar shows the account away, every day it is asked.
    const awayOn = (now: Date) => {
      const day = now.toISOString().slice(0, 10);
      fake.calendar = [{ event_id: "trip", title: "Offsite", start_time: `${day}T00:00:00Z`, all_day: true }];
    };

    let now = new Date(start.getTime() + 60_000);
    awayOn(now);
    const first = await runScheduledJobsWith(fake, now);
    expect(first.errors).toEqual([]);
    expect(first.countersign).toEqual({ reminded: 0, failed: 0, escalated: 0, held: 1 });
    let envelope = await due();
    expect(envelope.reminderCount).toBe(0);
    expect(envelope.nextReminderAt!.getTime()).toBeGreaterThan(now.getTime());
    expect(envelope.nextReminderAt!.toISOString()).toMatch(/T09:00:00\.000Z$/);
    expect(mailsToOwner()).toBe(baseline);

    now = new Date(envelope.nextReminderAt!.getTime() + 60_000);
    awayOn(now);
    expect((await runScheduledJobsWith(fake, now)).countersign.held).toBe(1);
    envelope = await due();

    // Held twice already: the third time it goes out whatever the calendar says.
    now = new Date(envelope.nextReminderAt!.getTime() + 60_000);
    awayOn(now);
    const third = await runScheduledJobsWith(fake, now);
    expect(third.countersign).toMatchObject({ reminded: 1, held: 0 });
    expect(mailsToOwner()).toBe(baseline + 1);
    expect((await due()).reminderCount).toBe(1);

    const held = await db.select().from(events).where(and(eq(events.fileId, file.id), eq(events.type, "countersign.reminder_held")));
    expect(held).toHaveLength(2);
    // Kept off the envelope's trail, so it never reaches the signing certificate.
    expect(held.every((e) => e.envelopeId === null)).toBe(true);
    expect(describeEvent(held[0])).toMatch(/^Countersign reminder to .+ held until \d{4}-\d{2}-\d{2} 09:00 UTC: the MIND calendar shows an all-day event$/);
  });

  it("sends on schedule when the calendar is free, the option is off, or MIND is down", async () => {
    for (const mode of ["free", "off", "down"] as const) {
      const fake = new FakeMind();
      const world = await connected(fake, { company: true, settings: { reminderEveryDays: 1, maxReminders: 5 } });
      const { envelopeId, secret } = await openFile(world);
      await sign(secret);
      const db = await getDb();
      const [envelope] = await db.select().from(envelopes).where(eq(envelopes.id, envelopeId));
      const now = new Date(envelope.nextReminderAt!.getTime() + 60_000);
      if (mode !== "free") fake.calendar = [{ event_id: "trip", title: "Offsite", start_time: `${now.toISOString().slice(0, 10)}T00:00:00Z`, all_day: true }];
      if (mode === "off") await setMindCalendarAware(world.actor, false);
      if (mode === "down") fake.intercept = (call) => (call.path.includes("/life/calendar") ? json(503, {}) : undefined);
      const summary = await runScheduledJobsWith(fake, now);
      expect(summary.countersign, mode).toMatchObject({ reminded: 1, held: 0 });
      await db.delete(envelopes);
      await db.delete(mindSync);
    }
  });
});
