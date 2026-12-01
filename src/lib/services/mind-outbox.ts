/**
 * The writing half of the MIND integration: queueing an event for a company that has
 * connected MIND. Kept apart from the sending half (./mind) so the signing services can
 * import this without importing everything the sender needs.
 */
import { after } from "next/server";
import { eq } from "drizzle-orm";
import type { DbOrTx } from "@/lib/db";
import { mindConnections, mindSync } from "@/lib/db/schema";
import { newId } from "@/lib/ids";
import { cleanText, toSafeJson } from "./events";

const idOf = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

/**
 * Queue one file or agreement event for MIND, if this company has MIND connected.
 *
 * Call it with the business transaction, like a webhook: the row commits or rolls back
 * with the change it describes. It runs inside a savepoint and swallows its own
 * failures, so a problem here can never undo or block a signature. Nothing is sent
 * here; deliverPendingMindSync does that after the response.
 */
export async function enqueueMindEvent(db: DbOrTx, orgId: string, event: string, payload: Record<string, unknown>): Promise<void> {
  try {
    const queued = await db.transaction(async (sp) => {
      const [connected] = await sp.select({ orgId: mindConnections.orgId }).from(mindConnections).where(eq(mindConnections.orgId, orgId)).limit(1);
      if (!connected) return false;
      const file = payload.file && typeof payload.file === "object" ? (payload.file as Record<string, unknown>) : {};
      const now = new Date();
      await sp.insert(mindSync).values({
        id: newId("mnd"),
        orgId,
        fileId: idOf(payload.fileId) ?? idOf(file.id),
        envelopeId: idOf(payload.envelopeId),
        event: cleanText(event, 80) || "unknown",
        payload: toSafeJson(payload, { maxString: 10_000 }),
        status: "pending",
        attempts: 0,
        nextAttemptAt: now,
        createdAt: now,
      });
      return true;
    });
    if (queued) deliverMindSoon(orgId);
  } catch (err) {
    console.error("[mind] could not queue an event", err instanceof Error ? err.message : err);
  }
}

/**
 * Send this company's queued MIND events once the current response has gone out, so the
 * contact or activity shows up in MIND within seconds instead of at the next scheduled
 * run. Does nothing outside a request (tests, scripts); the scheduled job picks rows up.
 */
export function deliverMindSoon(orgId: string): void {
  try {
    after(async () => {
      try {
        const { deliverPendingMindSync } = await import("./mind");
        await deliverPendingMindSync({ orgId });
      } catch (err) {
        console.error("[mind] delivery after the response failed", err instanceof Error ? err.message : err);
      }
    });
  } catch {
    // after() only exists inside a request.
  }
}
