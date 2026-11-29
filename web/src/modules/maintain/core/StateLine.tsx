// The state label and the one state sentence every surface shows (design 8.3): the label as a badge, then the line, marked when the wait is past its bound.
import { t } from "../../../../../src/i18n/index.ts";
import type { StateFields, ViewLabel } from "../../../api/v2";
import { Badge, type Tone } from "../../../ui/atoms/Badge";
import { cn } from "../../../ui/cn";

const TONE: Record<ViewLabel, Tone> = {
  "Not started": "neutral", Working: "accent", "Waiting for author": "warn", Waiting: "warn", "Needs answer": "bad", "On hold": "neutral", Backlog: "neutral", Merged: "merged", Closed: "neutral",
};

/** The label's text in the reader's language; the label itself is the key. */
export const labelText = (l: ViewLabel): string => t(l);

export function StateLabel({ label, className }: { label: ViewLabel; className?: string }) {
  return <Badge tone={TONE[label]} className={className}>{labelText(label)}</Badge>;
}

export function StateLine({ s, className }: { s: Pick<StateFields, "label" | "line" | "delayed">; className?: string }) {
  return (
    <p className={cn("flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm", className)}>
      <StateLabel label={s.label} />
      <span className="min-w-0 break-words text-ink/80">{s.line}</span>
      {s.delayed && <Badge tone="warn">{t("Delayed")}</Badge>}
    </p>
  );
}
