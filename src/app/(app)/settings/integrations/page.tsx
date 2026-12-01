import type { Metadata } from "next";
import { getMindStatus, listMindSync, MIND_EVENT_LABEL } from "@/lib/services/mind";
import { formatDate } from "@/components/ui";
import { settingsContext } from "../guard";
import { MindPanel } from "./mind-panel";

export const metadata: Metadata = { title: "Integrations" };

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export default async function IntegrationsSettingsPage() {
  const ctx = await settingsContext();
  if (!ctx) return null;
  const { actor, viewer } = ctx;
  const timeZone = viewer.org.settings?.timeZone;
  const [status, log] = await Promise.all([getMindStatus(actor), listMindSync(actor, { limit: 20 })]);
  const stamp = (date: Date | null) => (date ? formatDate(date, { time: true, timeZone }) : null);

  return (
    <MindPanel
      status={{
        connected: status.connected,
        keyHint: status.keyHint,
        keyReadable: status.keyReadable,
        calendarAware: status.calendarAware,
        connectedAt: stamp(status.connectedAt),
        connectedBy: status.connectedBy,
        lastTestedAt: stamp(status.lastTestedAt),
        lastSyncAt: stamp(status.lastSyncAt),
        lastSyncStatus: status.lastSyncStatus,
        lastError: status.lastError,
        counts: status.counts,
      }}
      // The log names the file and what happened; what was sent holds client details and stays on the server.
      log={log.map((entry) => ({
        id: entry.id,
        what: capitalize(MIND_EVENT_LABEL[entry.event] ?? entry.event),
        fileId: entry.fileId,
        file: entry.fileReference ? `${entry.fileReference}, ${entry.clientName ?? ""}`.replace(/, $/, "") : null,
        status: entry.status,
        attempts: entry.attempts,
        error: entry.error,
        created: stamp(entry.createdAt) ?? "",
        nextAttempt: stamp(entry.nextAttemptAt),
      }))}
    />
  );
}
