"use server";

/**
 * What the files screens read from MIND. Both are optional extras: every failure is
 * answered with "nothing", so a page never shows an error because MIND did.
 */
import { assertActor } from "@/lib/request";
import { findMindContact, getMindBrief } from "@/lib/services/mind";

export interface MindBriefView {
  text: string;
  sources: string[];
  fetchedAt: string;
}

/** What MIND knows about this file's client, or null. */
export async function mindBriefAction(fileId: string): Promise<MindBriefView | null> {
  try {
    const { actor } = await assertActor();
    const brief = await getMindBrief(actor, fileId);
    return brief ? { text: brief.text, sources: brief.sources, fetchedAt: brief.fetchedAt.toISOString() } : null;
  } catch {
    return null;
  }
}

/** The MIND contact with this email, to fill in a new file, or null. */
export async function mindContactAction(email: string): Promise<{ name: string; company: string | null } | null> {
  try {
    const { actor } = await assertActor();
    return await findMindContact(actor, email);
  } catch {
    return null;
  }
}
