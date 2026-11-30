// The chat box: sends the typed text as one request for the named items and shows the confirmation line, or what was understood when nothing ran.
// Every surface sends the same request (design 7.3); this box has no logic of its own.
import { useId, useState, type FormEvent, type KeyboardEvent } from "react";
import { PaperPlaneRightIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import { useApi } from "../../../api/client";
import type { ItemKey, ItemResponse, RequestResult } from "../../../api/v2";
import { Button } from "../../../ui/atoms/Button";
import { Textarea } from "../../../ui/atoms/Textarea";

/** The sentence people read for a request's result. */
export function resultLine(r: RequestResult): string {
  if (r.kind === "applied") return r.items.map((i) => i.line).join("\n");
  return r.line;
}

/** `head` is the pull request head the page showed and `questionId` the question it showed; the server refuses an answer to a question that has moved on. */
export function RequestBox({ items, placeholder, label, head, questionId, onDone }: { items: ItemKey[]; placeholder?: string; label?: string; head?: string | null; questionId?: number; onDone?: (view: ItemResponse | null) => void }) {
  const api = useApi();
  const id = useId();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<{ line: string; ok: boolean } | null>(null);

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    const body = text.trim();
    if (!body || busy || items.length === 0) return;
    setBusy(true);
    try {
      const r = await api.v2.request({ items, text: body, ...(head ? { head } : {}), ...(questionId !== undefined ? { questionId } : {}) });
      // A message waiting for its reading and a note were taken: their reply or delivery follows on the item.
      const ok = r.result.kind === "waiting" || r.result.kind === "noted" || (r.result.kind === "applied" && r.result.items.every((i) => i.ok));
      setReply({ line: resultLine(r.result), ok });
      if (ok) setText("");
      onDone?.(r.item);
    } catch (err) {
      setReply({ line: (err as Error).message, ok: false });
    } finally {
      setBusy(false);
    }
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send();
  };
  return (
    <form onSubmit={send} className="flex flex-col gap-2">
      <label htmlFor={id} className="sr-only">{label ?? t("Tell AutoCraft")}</label>
      <div className="flex items-end gap-2">
        <Textarea id={id} rows={2} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} placeholder={placeholder ?? t("Review, fix-up, merge, hold, or ask")} className="flex-1" />
        <Button type="submit" variant="primary" icon={PaperPlaneRightIcon} loading={busy} disabled={!text.trim() || items.length === 0} aria-label={t("Send")}>{t("Send")}</Button>
      </div>
      <div role="status" aria-live="polite" className={reply?.ok ? "whitespace-pre-line text-sm text-ink/80" : "whitespace-pre-line text-sm text-warn"}>{reply?.line ?? ""}</div>
    </form>
  );
}
