"use client";

import Link from "next/link";
import { useState } from "react";
import type { ActionState } from "@/lib/action";
import { ActionForm, SubmitButton } from "@/components/form";
import { TextField } from "@/components/text-field";
import { Button, Notice } from "@/components/ui";
import { connectMindAction, disconnectMindAction, retryMindSyncAction, setMindCalendarAction, testMindAction } from "../actions";
import { ActionButton, ResultNotice, Section } from "../parts";

export interface MindStatusView {
  connected: boolean;
  keyHint: string | null;
  keyReadable: boolean;
  calendarAware: boolean;
  connectedAt: string | null;
  connectedBy: string | null;
  lastTestedAt: string | null;
  lastSyncAt: string | null;
  lastSyncStatus: "ok" | "failed" | null;
  lastError: string | null;
  counts: { pending: number; delivered: number; failed: number };
}

export interface MindLogRow {
  id: string;
  what: string;
  fileId: string | null;
  file: string | null;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  error: string | null;
  created: string;
  nextAttempt: string | null;
}

const STATUS_WORD: Record<MindLogRow["status"], string> = { pending: "Waiting", delivered: "In MIND", failed: "Not sent" };

function KeyForm({ replacing }: { replacing: boolean }) {
  return (
    <ActionForm action={connectMindAction} className="max-w-xl space-y-4">
      <TextField
        label={replacing ? "New MIND API key" : "MIND API key"}
        name="apiKey"
        type="password"
        autoComplete="off"
        spellCheck={false}
        required
        hint="In MIND: Settings, Developer, API Keys. The key is tried against MIND before it is saved, stored encrypted, and never shown again."
      />
      <SubmitButton pendingLabel="Checking the key with MIND…">{replacing ? "Replace the key" : "Connect MIND"}</SubmitButton>
    </ActionForm>
  );
}

export function MindPanel({ status, log }: { status: MindStatusView; log: MindLogRow[] }) {
  const [result, setResult] = useState<ActionState>(null);
  const [replacing, setReplacing] = useState(false);

  return (
    <>
      <Section
        id="mind"
        title="MIND"
        description="Connect your company's MIND account and Signgate keeps it up to date: every client becomes a contact, every step of an agreement is logged on that contact, and each signed agreement is saved as a document your AI tools can answer questions from."
      >
        {!status.connected ? (
          <KeyForm replacing={false} />
        ) : (
          <div className="space-y-5">
            {!status.keyReadable ? (
              <Notice tone="error" title="The saved key can no longer be read">
                Paste the key again below to reconnect. Nothing is sent to MIND until you do.
              </Notice>
            ) : status.lastSyncStatus === "failed" && status.lastError ? (
              <Notice tone="error" title="The last attempt to reach MIND failed">
                {status.lastError}
              </Notice>
            ) : (
              <Notice tone="success" title="Connected">
                {status.lastSyncAt ? `Last written to MIND ${status.lastSyncAt}.` : "Nothing has been written yet. Open a file or send an agreement and it appears in MIND within a few seconds."}
              </Notice>
            )}

            <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-sm">
              <dt className="text-ink-soft">API key</dt>
              <dd className="font-mono text-ink">ends in {status.keyHint}</dd>
              <dt className="text-ink-soft">Connected</dt>
              <dd className="text-ink">
                {status.connectedAt}
                {status.connectedBy ? ` by ${status.connectedBy}` : ""}
              </dd>
              <dt className="text-ink-soft">Last tested</dt>
              <dd className="text-ink">{status.lastTestedAt ?? "Not yet"}</dd>
              <dt className="text-ink-soft">Written to MIND</dt>
              <dd className="tabular text-ink">
                {status.counts.delivered} sent, {status.counts.pending} waiting, {status.counts.failed} not sent
              </dd>
            </dl>

            <div className="flex flex-wrap gap-2">
              <ActionButton action={testMindAction} pendingLabel="Testing…" onResult={setResult}>
                Test connection
              </ActionButton>
              {status.counts.failed > 0 ? (
                <ActionButton action={retryMindSyncAction} pendingLabel="Queueing…" onResult={setResult}>
                  Send the {status.counts.failed} that failed again
                </ActionButton>
              ) : null}
              <Button variant="quiet" size="sm" aria-expanded={replacing} onClick={() => setReplacing((v) => !v)}>
                {replacing ? "Keep the current key" : "Replace the key"}
              </Button>
              <ActionButton
                action={disconnectMindAction}
                pendingLabel="Disconnecting…"
                variant="danger"
                onResult={setResult}
                confirm={{
                  title: "Disconnect MIND?",
                  body: "Signgate stops writing to MIND and forgets the key. Contacts, activities and documents already in MIND stay there.",
                  confirmLabel: "Disconnect",
                  danger: true,
                }}
              >
                Disconnect
              </ActionButton>
            </div>
            <ResultNotice result={result} />
            {replacing || !status.keyReadable ? <KeyForm replacing /> : null}
          </div>
        )}
      </Section>

      <Section
        id="mind-data"
        title="What Signgate writes to MIND, and reads from it"
        description="Only for your own company's files, and only after you connect. Disconnecting stops it at once."
      >
        <ul className="max-w-[70ch] list-disc space-y-1.5 pl-5 text-sm text-ink-soft">
          <li>
            <span className="font-semibold text-ink">A contact for each client:</span> name, email and company. An existing MIND contact with the same email is reused.
            Its stage moves to proposal when an agreement is sent, closed when it is signed, and lost if the client declines.
          </li>
          <li>
            <span className="font-semibold text-ink">An activity for each step:</span> sent, opened, signed, completed, declined, voided, expired, with a link back to the file.
          </li>
          <li>
            <span className="font-semibold text-ink">The signed agreement as a document</span> in the folder Signgate/Agreements: the parties, the values filled in, who signed
            and when, the fingerprint of the sealed PDF, and the agreement&rsquo;s wording. Signatures themselves are not sent.
          </li>
          <li>
            <span className="font-semibold text-ink">A task</span> when a client has signed and your countersignature is due.
          </li>
          <li>
            <span className="font-semibold text-ink">Read back:</span> what MIND knows about a client is shown on their file, and a new file&rsquo;s name and company are
            filled in when the email matches a MIND contact.
          </li>
        </ul>
        <p className="mt-4 max-w-[70ch] text-sm text-ink-soft">
          Signing never waits on MIND. If MIND is unreachable, the update is tried again over the next few hours and shows below until it goes through.
        </p>
      </Section>

      {status.connected ? (
        <Section
          id="mind-calendar"
          title="Calendar"
          description="Uses the calendar of the MIND account you connected."
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="max-w-[60ch] text-sm text-ink-soft">
              {status.calendarAware
                ? "On. Each agreement's expiry date is put on the calendar while it is out for signature. A countersign reminder waits for the next free morning when the calendar shows an all-day event or a block of three hours or more."
                : "Off. Nothing is put on the calendar, and countersign reminders go out on their normal schedule."}
            </p>
            <ActionButton action={() => setMindCalendarAction(!status.calendarAware)} pendingLabel="Saving…" onResult={setResult}>
              {status.calendarAware ? "Stop using the calendar" : "Use the calendar"}
            </ActionButton>
          </div>
        </Section>
      ) : null}

      {status.connected || log.length > 0 ? (
        <Section id="mind-log" title="Recent activity" description="The last 20 things Signgate sent, or is waiting to send, to MIND.">
          {log.length === 0 ? (
            <p className="text-sm text-ink-soft">Nothing yet.</p>
          ) : (
            <ul className="divide-y divide-rule-soft text-sm">
              {log.map((row) => (
                <li key={row.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 py-2.5">
                  <span className="min-w-0 flex-1 basis-56 text-ink">
                    <span className="font-semibold first-letter:uppercase">{row.what}</span>
                    {row.file ? (
                      <>
                        {" · "}
                        {row.fileId ? (
                          <Link href={`/files/${row.fileId}`} className="underline hover:text-ink">
                            {row.file}
                          </Link>
                        ) : (
                          row.file
                        )}
                      </>
                    ) : null}
                    {row.status !== "delivered" && row.error ? <span className="mt-0.5 block text-[13px] text-ink-soft">{row.error}</span> : null}
                    {row.nextAttempt && row.attempts > 0 ? <span className="mt-0.5 block text-[13px] text-ink-soft">Next attempt {row.nextAttempt}</span> : null}
                  </span>
                  <span className="text-[13px] text-ink-soft">{row.created}</span>
                  <span
                    className={
                      "rounded-sm px-2 py-0.5 text-xs font-semibold " +
                      (row.status === "delivered" ? "bg-signed-soft text-signed" : row.status === "failed" ? "bg-stop-soft text-stop" : "bg-rule-soft text-ink-soft")
                    }
                  >
                    {STATUS_WORD[row.status]}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Section>
      ) : null}
    </>
  );
}
