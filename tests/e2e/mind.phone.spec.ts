import http from "node:http";
import { gunzipSync } from "node:zlib";
import { FAKE_MIND_PORT } from "../../playwright.config";
import {
  activate,
  addAgreementFile,
  agreeToSignElectronically,
  drawSignature,
  expect,
  go,
  hrefOf,
  openToSign,
  ready,
  signUp,
  test,
  twoPartyPdf,
  typeSignature,
} from "./support";

/**
 * A stand-in for the MIND API, speaking the routes Signgate calls. The app under test
 * is started with MIND_BASE_URL pointing here, so this journey exercises the real
 * settings screen, the real outbox and the real HTTP client, and no real MIND account.
 */
const KEY = "mind_e2e_key_0123456789";
type Row = Record<string, unknown>;
const mind = {
  contacts: [] as Row[],
  activities: [] as Row[],
  documents: [] as Row[],
  tasks: [] as Row[],
  calendar: [] as Row[],
  queries: [] as Row[],
  /** Every key any request arrived with, to prove the right one is sent and nothing else is. */
  keysSeen: new Set<string>(),
  n: 0,
};

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const key = String(req.headers["x-api-key"] ?? "");
    mind.keysSeen.add(key);
    if (key !== KEY) return send(401, { detail: "Invalid API key" });
    const raw = Buffer.concat(chunks);
    const text = req.headers["content-encoding"] === "gzip" ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
    const body: Row = text ? JSON.parse(text) : {};
    const url = new URL(req.url ?? "/", "http://mind.test");
    const path = url.pathname;
    const contact = /^\/developer\/v1\/crm\/contacts\/([^/]+)$/.exec(path);
    const activity = /^\/developer\/v1\/crm\/contacts\/([^/]+)\/activities$/.exec(path);
    const event = /^\/developer\/v1\/life\/calendar\/([^/]+)$/.exec(path);
    if (path === "/developer/v1/crm/contacts" && req.method === "GET") return send(200, { contacts: mind.contacts });
    if (path === "/developer/v1/crm/contacts" && req.method === "POST") {
      const created = { contact_id: `c_${++mind.n}`, ...body };
      mind.contacts.push(created);
      return send(200, created);
    }
    if (contact && req.method === "PATCH") {
      const found = mind.contacts.find((c) => c.contact_id === contact[1]);
      if (!found) return send(404, {});
      Object.assign(found, body);
      return send(200, found);
    }
    if (activity && req.method === "POST") {
      mind.activities.push({ contactId: activity[1], ...body });
      return send(200, { activity_id: `a_${++mind.n}` });
    }
    if (path === "/developer/v1/documents" && req.method === "POST") {
      mind.documents.push(body);
      return send(200, { id: `d_${++mind.n}` });
    }
    if (path === "/developer/v1/tasks" && req.method === "POST") {
      mind.tasks.push(body);
      return send(200, { task_id: `t_${++mind.n}` });
    }
    if (path === "/developer/v1/query" && req.method === "POST") {
      mind.queries.push(body);
      return send(200, { response: "Morgan Reyes runs Reyes Studio. Met at the spring trade fair; wants monthly invoicing.", sources: ["Notes: spring trade fair"] });
    }
    if (path === "/developer/v1/life/calendar" && req.method === "GET") return send(200, { events: mind.calendar });
    if (path === "/developer/v1/life/calendar" && req.method === "POST") {
      const created = { event_id: `e_${++mind.n}`, ...body };
      mind.calendar.push(created);
      return send(200, created);
    }
    if (event && req.method === "DELETE") {
      mind.calendar = mind.calendar.filter((e) => e.event_id !== event[1]);
      return send(200, {});
    }
    return send(404, { detail: "Not found" });
  });
});

test.beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(FAKE_MIND_PORT, "127.0.0.1", resolve));
});
test.afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test("a company connects MIND, and a file's whole life shows up there", async ({ office, phone }) => {
  const company = await signUp(office, "Juniper Legal");
  // MIND already knows this person, under a contact the company made by hand.
  mind.contacts.push({ contact_id: "c_existing", name: "Morgan Reyes", email: "morgan@reyes.test", company: "Reyes Studio", stage: "qualified" });

  // Connect: a wrong key is refused and not saved; the right one connects.
  await go(office, "/settings/integrations");
  await expect(office.getByRole("heading", { name: "MIND", exact: true })).toBeVisible();
  await office.getByLabel("MIND API key").fill("mind_wrong_key_000000000");
  await office.getByRole("button", { name: "Connect MIND" }).click();
  await expect(office.getByText(/MIND was not connected\. MIND refused the API key/)).toBeVisible();
  await office.getByLabel("MIND API key").fill(KEY);
  await office.getByRole("button", { name: "Connect MIND" }).click();
  await expect(office.getByRole("status").getByText("Connected", { exact: true })).toBeVisible();
  await expect(office.getByText("ends in 6789")).toBeVisible();
  // The key is never sent back to the browser.
  expect(await office.content()).not.toContain(KEY);
  await ready(office);
  await office.getByRole("button", { name: "Test connection" }).click();
  await expect(office.getByText("The connection works: MIND accepted the key.")).toBeVisible();

  await addAgreementFile(office, { name: "client-services-agreement.pdf", mimeType: "application/pdf", buffer: await twoPartyPdf() });
  await activate(office);

  // A new file: the email matches a MIND contact, so the name and company fill themselves in.
  await go(office, "/files/new");
  await office.getByLabel("Client email").fill("morgan@reyes.test");
  await office.getByLabel("Client email").blur();
  await expect(office.getByLabel("Client name")).toHaveValue("Morgan Reyes");
  await expect(office.getByLabel("Company")).toHaveValue("Reyes Studio");
  await expect(office.getByText(/Filled in the name and company from your MIND contact/)).toBeVisible();
  await office.getByRole("button", { name: "Create file and send agreement" }).click();
  await expect(office.getByRole("heading", { name: /^File .+ was created$/ })).toBeVisible({ timeout: 60_000 });
  const signingUrl = await office.getByLabel("Signing link for Morgan Reyes").inputValue();
  const fileUrl = await hrefOf(office.getByRole("link", { name: "Open the file" }));

  // Within seconds, with nobody doing anything: the existing contact is reused and moved on.
  await expect.poll(() => mind.activities.map((a) => a.title), { timeout: 30_000 }).toEqual(["Signgate: Agreement sent to Morgan Reyes"]);
  expect(mind.contacts).toHaveLength(1);
  expect(mind.contacts[0]).toMatchObject({ contact_id: "c_existing", stage: "proposal" });
  await expect.poll(() => mind.calendar.length, { timeout: 30_000 }).toBe(1);
  expect(String(mind.calendar[0].title)).toMatch(/^Agreement expires: Morgan Reyes/);

  // The file page shows what MIND knows about the client.
  await go(office, fileUrl);
  const card = office.getByRole("region", { name: "From MIND" });
  await expect(card.getByText(/Met at the spring trade fair/)).toBeVisible({ timeout: 30_000 });
  await expect(card.getByText(/Notes: spring trade fair/)).toBeVisible();
  expect(mind.queries[0]).toMatchObject({ retrieve_only: true });
  expect(String(mind.queries[0].query)).toContain("Morgan Reyes at Reyes Studio");

  // The client opens and signs on a phone.
  await openToSign(phone, signingUrl);
  await agreeToSignElectronically(phone);
  await phone.getByRole("button", { name: /^Client signature \(required\)/ }).click();
  await drawSignature(phone);
  await phone.getByRole("button", { name: "Finish and sign" }).click();
  await expect(phone.getByRole("heading", { level: 1, name: "Thank you. You have signed." })).toBeVisible();
  await expect
    .poll(() => mind.activities.map((a) => a.title), { timeout: 30_000 })
    .toEqual(["Signgate: Agreement sent to Morgan Reyes", "Signgate: Agreement opened by Morgan Reyes", "Signgate: Agreement signed by Morgan Reyes"]);
  // The company's signature is now owed, so MIND has a task for it.
  await expect.poll(() => mind.tasks.map((t) => t.title), { timeout: 30_000 }).toEqual(["Countersign Morgan Reyes's agreement"]);
  expect(mind.documents).toHaveLength(0);

  // The company countersigns.
  await go(office, fileUrl);
  await office.getByRole("button", { name: `Sign for ${company.name}` }).click();
  await office.waitForURL(/\/sign\//);
  await expect(office.getByRole("button", { name: "Finish and sign" })).toBeVisible();
  await ready(office);
  await agreeToSignElectronically(office);
  await office.getByRole("button", { name: /^Company signature \(required\)/ }).click();
  await typeSignature(office, company.ownerName);
  await office.getByRole("button", { name: "Finish and sign" }).click();
  await expect(office.getByRole("heading", { level: 1 })).toContainText(/signed/i);

  // The signed agreement is in MIND as a document, and the contact is a customer.
  await expect.poll(() => mind.documents.length, { timeout: 30_000 }).toBe(1);
  const doc = mind.documents[0];
  expect(doc).toMatchObject({ source: "Signgate", folder: "Signgate/Agreements", tags: ["signgate", "agreement", "signed"] });
  expect(String(doc.title)).toContain("Morgan Reyes");
  const content = String(doc.content);
  for (const expected of ["Morgan Reyes", "Reyes Studio", company.name, company.ownerName, "Sealed PDF SHA-256:", "/verify", "Client Services Agreement"]) {
    expect(content, expected).toContain(expected);
  }
  expect(content).not.toContain("data:image");
  await expect.poll(() => mind.contacts[0].stage, { timeout: 30_000 }).toBe("closed");
  expect(mind.contacts[0]).toMatchObject({ type: "customer" });
  expect(mind.activities.at(-1)).toMatchObject({ title: "Signgate: Agreement completed: all parties signed", contactId: "c_existing" });
  // Nothing is waiting any more, so the expiry date came off the calendar.
  await expect.poll(() => mind.calendar.length, { timeout: 30_000 }).toBe(0);
  // Still one contact: nothing was duplicated along the way.
  expect(mind.contacts).toHaveLength(1);

  // The file's timeline says what was synced, and settings shows the log.
  await go(office, fileUrl);
  await expect(office.getByRole("heading", { level: 1 })).toContainText("Signed");
  await expect(office.getByText("Synced to MIND: agreement completed and saved as a document")).toBeVisible();
  await expect(office.getByText("Synced to MIND: agreement signed")).toBeVisible();
  await go(office, "/settings/integrations");
  await expect(office.getByText(/5 sent, 0 waiting, 0 not sent/)).toBeVisible();
  const log = office.getByRole("region", { name: "Recent activity" });
  await expect(log.getByText("Agreement completed")).toBeVisible();
  await expect(log.getByText("In MIND")).toHaveCount(5);

  // Only the company's own key ever reached MIND (plus the wrong one typed above).
  expect([...mind.keysSeen].sort()).toEqual([KEY, "mind_wrong_key_000000000"].sort());

  // Disconnecting forgets the key and stops the writing.
  await office.getByRole("button", { name: "Disconnect" }).click();
  await office.getByRole("dialog").getByRole("button", { name: "Disconnect" }).click();
  await expect(office.getByLabel("MIND API key")).toBeVisible();
  const before = mind.activities.length;
  await go(office, "/files/new");
  await office.getByLabel("Client name").fill("Second Client");
  await office.getByLabel("Client email").fill("second@client.test");
  await office.getByRole("button", { name: "Create file and send agreement" }).click();
  await expect(office.getByRole("heading", { name: /^File .+ was created$/ })).toBeVisible({ timeout: 60_000 });
  await office.waitForTimeout(3000);
  expect(mind.activities.length).toBe(before);
  expect(mind.contacts).toHaveLength(1);
});

test("the MIND settings are reachable from the settings list", async ({ office }) => {
  await signUp(office, "Juniper Members");
  await go(office, "/settings/integrations");
  await expect(office.getByLabel("MIND API key")).toBeVisible();
  await expect(office.getByRole("navigation", { name: "Settings sections" }).getByRole("link", { name: "Integrations" })).toHaveAttribute("aria-current", "page");
});
