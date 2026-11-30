// The item chat's composer: one box for commands, answers and questions, the same text as on every other surface. A status row
// says when no Task Runner can read free text or when runners are busy; under the box a live line says what plain commands run
// (read by the parser the server runs) or that free text needs a Task Runner. Plain commands run without one.
import { useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { PaperPlaneRightIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import { describe, parse } from "../../../../../src/commands/parse.ts";
import type { QuestionShape } from "../../../api/v2";
import { Button } from "../../../ui/atoms/Button";
import { Textarea } from "../../../ui/atoms/Textarea";
import { cn } from "../../../ui/cn";

/**
 * Whether a model can read what this reader writes here now: their own Task Runner, one that opted in, all busy (`ahead`: calls
 * before theirs), or none. Plain commands run in every state.
 */
export type ComposerTalk = { state: "own" | "opted-in" | "busy" | "none"; ahead?: number };

/** What a plain command runs, as the parser reads it; null for text a model has to read. */
export function plainReading(text: string, question: QuestionShape | null): string | null {
  const body = text.trim();
  if (!body) return null;
  const p = parse(body);
  if (p.kind === "yes") return question ? question.yesLine : t("yes");
  if (p.kind === "commands") return describe(p.parts, p.items);
  return null;
}

export function Composer({ draft, onDraft, question, talk = { state: "own" }, onSend }: {
  draft: string;
  onDraft: (text: string) => void;
  question: QuestionShape | null;
  talk?: ComposerTalk;
  /** Sends the text; resolves false when it was not sent, and the text goes back in the box. */
  onSend: (text: string) => Promise<boolean>;
}) {
  const id = useId();
  const box = useRef<HTMLTextAreaElement>(null);
  const [busy, setBusy] = useState(false);
  const plain = plainReading(draft, question);
  const free = !!draft.trim() && plain === null;
  const blocked = free && talk.state === "none";
  const status = !draft.trim() ? ""
    : plain !== null ? t("Runs: {cmd}", { cmd: plain })
    : blocked ? t("Needs a Task Runner to read. Commands such as merge or hold run without one.")
    : talk.state === "busy" ? t("Read when a Task Runner frees up.")
    : "";
  const label = question ? t("Answer: yes, or say what to do instead") : t("Message AutoCraft");

  const send = async () => {
    const body = draft.trim();
    if (!body || busy || blocked) return;
    setBusy(true);
    onDraft("");
    const ok = await onSend(body);
    setBusy(false);
    if (!ok) onDraft(body);
    box.current?.focus();
  };

  return (
    <form onSubmit={(e) => { e.preventDefault(); void send(); }} className="shrink-0 border-t border-line bg-panel px-4 pb-3 pt-2.5">
      {(talk.state === "none" || talk.state === "busy") && (
        <p className="mb-2 flex flex-wrap items-center gap-x-2 text-sm">
          <span aria-hidden className={cn("size-2 shrink-0 rounded-full", talk.state === "none" ? "bg-bad" : "bg-warn")} />
          {talk.state === "none" ? (
            <>
              <span>{t("No Task Runner can read messages")}</span>
              <Link to="/runner" className="font-medium text-accent-ink underline max-md:inline-flex max-md:min-h-11 max-md:items-center">{t("Set up a Task Runner")}</Link>
            </>
          ) : (
            <span>{talk.ahead ? t("Task Runners are busy: {n} calls ahead of yours", { n: talk.ahead }) : t("Task Runners are busy")}</span>
          )}
        </p>
      )}
      <label htmlFor={id} className="sr-only">{label}</label>
      <div className="flex items-end gap-2">
        <Textarea ref={box} id={id} rows={2} value={draft} onChange={(e) => onDraft(e.target.value)} placeholder={label}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }}
          className="min-w-0 flex-1 resize-none" />
        <Button type="submit" variant="primary" icon={PaperPlaneRightIcon} loading={busy} disabled={!draft.trim() || blocked} className="max-md:h-11">{t("Send")}</Button>
      </div>
      <p role="status" aria-live="polite" className={cn("mt-1 min-h-4 text-xs", blocked ? "text-warn" : "text-ink/65")}>{status}</p>
    </form>
  );
}
