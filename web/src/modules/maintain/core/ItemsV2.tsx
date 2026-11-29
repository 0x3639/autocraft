// The Items page on the new core: a filtered list of items, each with its label and state line. Quick views are the few labels people look at most;
// every other label is in the filter menu. Pasted text only filters; a command goes to the selected rows through the same request call as everywhere.
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { t } from "../../../../../src/i18n/index.ts";
import { useQuery } from "../../../api/client";
import type { ItemKey, ItemsRow, ViewLabel } from "../../../api/v2";
import type { ViewProps } from "../../../registry/types";
import { Pending } from "../../../ui/atoms/Pending";
import { cn } from "../../../ui/cn";
import { ItemRef } from "../../../ui/molecules/ItemRef";
import { SearchField } from "../../../ui/molecules/SearchField";
import { RequestBox } from "./RequestBox";
import { labelText, StateLine } from "./StateLine";

const QUICK: ViewLabel[] = ["Needs answer", "Working", "Waiting", "Not started"];
const MORE: ViewLabel[] = ["Waiting for author", "On hold", "Backlog", "Merged", "Closed"];
const keyOf = (k: ItemKey) => `${k.repo}#${k.number}`;
const githubState = (r: ItemsRow) => (r.label === "Merged" ? "merged" : r.label === "Closed" ? "closed" : "open") as "open" | "merged" | "closed";

export function ItemsV2View(_: ViewProps) {
  const [params, setParams] = useSearchParams();
  const label = (params.get("label") as ViewLabel | null) ?? undefined;
  const q = params.get("q") ?? "";
  const [text, setText] = useState(q);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const { data, error, refetch } = useQuery(`v2:items:${label ?? ""}:${q}`, (a) => a.v2.items({ ...(label ? { label } : {}), ...(q ? { q } : {}) }));
  const set = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) v ? next.set(k, v) : next.delete(k);
    setParams(next, { replace: true });
  };
  const rows = data?.rows ?? [];
  const chosen = useMemo(() => rows.filter((r) => picked.has(keyOf(r.item))).map((r) => r.item), [rows, picked]);
  if (!data) return <Pending error={error} />;
  const chip = (l: ViewLabel) => (
    <button key={l} type="button" aria-pressed={label === l} onClick={() => set({ label: label === l ? null : l })}
      className={cn("inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-sm max-md:h-11", label === l ? "border-accent bg-accent/10 text-accent-ink" : "border-line-strong text-ink/80 hover:bg-ink/[0.06]")}>
      {labelText(l)}<span className="text-ink/50">{data.counts[l] ?? 0}</span>
    </button>
  );
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-3 px-4 py-4">
      <h1 className="text-lg font-semibold">{t("Items")}</h1>
      <SearchField label={t("Search items")} placeholder={t("Search items")} value={text} onChange={setText} onSubmit={(v) => set({ q: v.trim() || null })} />
      <div role="group" aria-label={t("Quick views")} className="flex flex-wrap items-center gap-2">
        {QUICK.map(chip)}
        <label className="flex items-center gap-1.5 text-sm text-ink/70">
          <span>{t("More")}</span>
          <select aria-label={t("More filters")} value={label && MORE.includes(label) ? label : ""} onChange={(e) => set({ label: e.target.value || null })} className="h-8 rounded border border-line bg-sunken px-2 text-sm max-md:h-11 max-md:text-[16px]">
            <option value="">{t("All")}</option>
            {MORE.map((l) => <option key={l} value={l}>{labelText(l)} ({data.counts[l] ?? 0})</option>)}
          </select>
        </label>
      </div>
      {rows.length === 0 ? (
        <p className="py-8 text-center text-sm text-ink/60">{t("No items match.")}</p>
      ) : (
        <ul className="divide-y divide-line rounded border border-line bg-panel">
          {rows.map((r) => {
            const k = keyOf(r.item);
            return (
              <li key={k} className="relative flex items-start gap-3 px-3 py-2.5">
                <input type="checkbox" aria-label={t("Select {item}", { item: k })} checked={picked.has(k)} className="relative z-10 mt-1 size-4"
                  onChange={(e) => setPicked((p) => { const n = new Set(p); e.target.checked ? n.add(k) : n.delete(k); return n; })} />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <ItemRef repo={r.item.repo} number={r.item.number} kind={r.kind} state={githubState(r)} draft={r.draft} title={r.title} />
                  <StateLine s={r} />
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <section aria-label={t("Command for selected items")} className="sticky bottom-0 border-t border-line bg-panel py-3">
        <p className="mb-2 text-xs text-ink/60">{chosen.length === 0 ? t("Select items to send them a command.") : t("{n} selected", { n: chosen.length })}</p>
        <RequestBox items={chosen} onDone={() => { setPicked(new Set()); refetch(); }} />
      </section>
    </div>
  );
}
