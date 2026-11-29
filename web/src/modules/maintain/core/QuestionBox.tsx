// An open question: its text, what a yes runs, and the box that answers it. The answer is words (yes, or something else), the same as on GitHub and Discord.
import { t } from "../../../../../src/i18n/index.ts";
import type { ItemKey, QuestionShape } from "../../../api/v2";
import { RequestBox } from "./RequestBox";

export function QuestionBox({ item, q, canAct, head, onDone }: { item: ItemKey; q: QuestionShape; canAct: boolean; head?: string | null; onDone?: () => void }) {
  return (
    <section aria-label={t("Question")} className="rounded border border-line-strong bg-raised p-3">
      <p className="text-sm font-medium">{q.text}</p>
      <p className="mt-1 text-sm text-ink/80"><span className="font-medium">{t("A yes runs")}:</span> {q.yesLine}</p>
      {q.options.length > 0 && (
        <ul className="mt-2 list-disc pl-5 text-sm text-ink/70">{q.options.map((o) => <li key={o.label}>{o.label}</li>)}</ul>
      )}
      {canAct && <div className="mt-3"><RequestBox items={[item]} head={head} questionId={q.id} label={t("Answer")} placeholder={t("Yes, or say what to do instead")} onDone={() => onDone?.()} /></div>}
    </section>
  );
}
