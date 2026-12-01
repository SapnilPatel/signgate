"use client";

import { useEffect, useState } from "react";
import { mindBriefAction, type MindBriefView } from "../mind-actions";

/**
 * "From MIND": what the company's MIND account already knows about this client.
 * Asked for after the page has rendered, so a slow MIND never slows the file down,
 * and removed entirely when MIND has nothing to say or cannot be reached.
 */
export function MindBriefCard({ fileId, clientName }: { fileId: string; clientName: string }) {
  const [state, setState] = useState<{ status: "loading" } | { status: "none" } | { status: "ready"; brief: MindBriefView }>({ status: "loading" });

  useEffect(() => {
    let live = true;
    mindBriefAction(fileId)
      .then((brief) => live && setState(brief ? { status: "ready", brief } : { status: "none" }))
      .catch(() => live && setState({ status: "none" }));
    return () => {
      live = false;
    };
  }, [fileId]);

  if (state.status === "none") return null;
  return (
    <section aria-labelledby="mind-brief-title" className="rounded-lg border border-rule bg-paper p-4">
      <h2 id="mind-brief-title" className="mb-1 text-base font-semibold text-ink">
        From MIND
      </h2>
      {state.status === "loading" ? (
        <p className="text-sm text-ink-soft" role="status">
          Asking MIND what it knows about {clientName}…
        </p>
      ) : (
        <details open className="text-sm">
          <summary className="cursor-pointer text-ink-soft hover:text-ink">What your MIND account knows about {clientName}</summary>
          <div className="mt-2 max-h-80 overflow-y-auto rounded-md bg-desk p-3 break-words whitespace-pre-wrap text-ink">{state.brief.text}</div>
          {state.brief.sources.length > 0 ? (
            <p className="mt-2 text-[13px] text-ink-soft">
              <span className="font-semibold">Sources:</span> {state.brief.sources.slice(0, 6).join("; ")}
            </p>
          ) : null}
        </details>
      )}
    </section>
  );
}
