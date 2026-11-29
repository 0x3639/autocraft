// The Items page on the new core: a filtered list of items, each with its label and state line. The search box takes words and
// qualifiers (src/core/item-query.ts), kept in the URL as `q`; staff pick between the quick views (Needs you, Mine, All), the
// Filters panel holds the common searches and changes one qualifier each, and the active qualifiers show as removable chips.
// Pasted text only filters; a command goes to the selected rows through the same request call as everywhere.
import { useEffect, useId, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { FunnelIcon, XIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import {
  COMMON_SEARCHES, DEFAULT_QUERY, itemOfValue, KINDS, parseItemQuery, presetOf, QUICK_VIEWS, termValues, tokens, VIEWER_QUERY, withTerm, type Preset, type QueryKey, type QueryTerm,
} from "../../../../../src/core/item-query.ts";
import { useApi, useQuery } from "../../../api/client";
import type { ItemKey, ItemsRow, ViewLabel } from "../../../api/v2";
import type { ViewProps } from "../../../registry/types";
import { Button } from "../../../ui/atoms/Button";
import { Chip } from "../../../ui/atoms/Chip";
import { Pending } from "../../../ui/atoms/Pending";
import { Select } from "../../../ui/atoms/Select";
import { cn } from "../../../ui/cn";
import { ItemRef } from "../../../ui/molecules/ItemRef";
import { SearchField } from "../../../ui/molecules/SearchField";
import { Segmented } from "../../../ui/molecules/Segmented";
import { useIsPhone } from "../../../shell/useMedia";
import { useUser } from "../../../shell/UserContext";
import { itemPath } from "../../../lib/links";
import { ItemBody } from "./ItemV2";
import { RequestBox } from "./RequestBox";
import { labelText, StateLine } from "./StateLine";

const STATUSES: ViewLabel[] = ["Needs answer", "Working", "Waiting", "Waiting for author", "Not started", "On hold", "Backlog", "Merged", "Closed"];
const SORT_OPTIONS: [string, string][] = [
  ["updated", "Recently changed"], ["created", "Newest"], ["created-asc", "Oldest"], ["comments", "Most discussed"], ["priority", "Priority"], ["discord", "Discord mentions"],
];
const keyOf = (k: ItemKey) => `${k.repo}#${k.number}`;
/** `?open=repo#number` names the item the side panel shows. */
const openOf = (v: string | null): ItemKey | null => { const m = /^(.+)#(\d+)$/.exec(v ?? ""); return m ? { repo: m[1]!, number: Number(m[2]) } : null; };
const githubState = (r: ItemsRow) => (r.label === "Merged" ? "merged" : r.label === "Closed" ? "closed" : "open") as "open" | "merged" | "closed";

/** The quick view `q` is: the one with the most of its terms in `q`; null when none is. */
function quickOf(q: string): Preset | null {
  const have = new Set(tokens(q));
  let best: Preset | null = null;
  for (const v of QUICK_VIEWS) {
    const need = tokens(v.query);
    if (need.every((x) => have.has(x)) && (!best || need.length > tokens(best.query).length)) best = v;
  }
  return best;
}

const KEY_LABEL: Partial<Record<QueryKey, string>> = {
  type: "Type", state: "State", label: "Label", priority: "Priority", area: "Area", author: "Author", repo: "Repository", kind: "Kind", size: "Size", ci: "CI", autocraft: "AutoCraft", step: "Step",
};
const VALUE_LABEL: Record<string, string> = { issue: "Issues", pr: "Pull requests", open: "Open", closed: "Closed", merged: "Merged", green: "passed", red: "failed", pending: "running" };
const FLAG_LABEL: Record<string, string> = {
  draft: "Drafts", ready: "Ready pull requests", outside: "Outside authors", mine: "Mine", asked: "Asks me", approved: "Approved for merge", duplicate: "Duplicates",
  security: "Security", stuck: "Stuck", stale: "Unchanged for days", "outside-held": "Held outside authors",
};
const HAS_LABEL: Record<string, string> = { pr: "linked item", label: "label", priority: "priority", area: "area", kind: "classification", discord: "Discord mention", response: "maintainer reply" };

/** A term in words: "Label: bug", "No label", "Not author: eve". */
function termLabel(term: QueryTerm): string {
  const vs = term.values;
  const not = (s: string) => (term.not ? t("Not {f}", { f: s }) : s);
  switch (term.key) {
    case "flag": return not(vs.map((v) => t(FLAG_LABEL[v] ?? v)).join(", "));
    case "has": return vs.map((v) => (term.not ? t("No {f}", { f: t(HAS_LABEL[v] ?? v) }) : t("Has {f}", { f: t(HAS_LABEL[v] ?? v) }))).join(", ");
    case "discord": return not(t("On Discord"));
    case "review": return not(t("Clean review"));
    case "kind": return not(t("{key}: {value}", { key: t("Kind"), value: vs.map((v) => KINDS[v] ?? v).join(", ") }));
    case "items": return not(vs.map((v) => { const i = itemOfValue(v); return i ? `${i.owner ? `${i.owner}/` : ""}${i.repo}#${i.number}` : v; }).join(", "));
    default: return not(t("{key}: {value}", { key: t(KEY_LABEL[term.key] ?? term.key), value: vs.map((v) => t(VALUE_LABEL[v] ?? v)).join(", ") }));
  }
}

type ActiveFilter = { key: string; label: string; without: string };

/** The qualifiers of `q` as removable filters, sort and the quick view's own terms aside. */
function activeFilters(q: string, skip: readonly string[]): ActiveFilter[] {
  const toks = tokens(q);
  const out: ActiveFilter[] = [];
  toks.forEach((tok, i) => {
    if (skip.includes(tok)) return;
    const p = parseItemQuery(tok);
    const term = p.terms.length === 1 ? p.terms[0]! : null;
    if (term) out.push({ key: `${i}`, label: termLabel(term), without: toks.filter((_, j) => j !== i).join(" ") });
  });
  return out;
}

/** A filter control: its visible label above a select. */
function FilterField({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: [string, string][] }) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-ink/70">{label}</label>
      <Select id={id} value={value} onChange={(e) => onChange(e.target.value)} className="w-full">
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </Select>
    </div>
  );
}

export function ItemsV2View(_: ViewProps) {
  const [params, setParams] = useSearchParams();
  const user = useUser();
  const staff = user.role !== "viewer";
  const home = staff ? DEFAULT_QUERY : VIEWER_QUERY;
  const label = (params.get("label") as ViewLabel | null) ?? undefined;
  const q = params.get("q") ?? home;
  const phone = useIsPhone();
  const open = phone ? null : openOf(params.get("open"));
  const [text, setText] = useState(q);
  useEffect(() => setText(q), [q]);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const api = useApi();
  const filter = { ...(label ? { label } : {}), ...(q ? { q } : {}) };
  const { data, error, refetch } = useQuery(`v2:items:${label ?? ""}:${q}`, (a) => a.v2.items(filter));
  // Later pages are fetched on request and kept beside the live first page; they restart when the filter changes.
  const [more, setMore] = useState<{ rows: ItemsRow[]; next: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => { setMore(null); setPicked(new Set()); }, [label, q]);
  const next = more ? more.next : data?.next ?? null;
  const loadMore = async (all: boolean) => {
    if (!next || loading) return;
    setLoading(true);
    try {
      let rowsNow = more?.rows ?? [];
      let cursor: string | null = next;
      for (let i = 0; cursor && (all ? i < 40 : i < 1); i++) {
        const r = await api.v2.items({ ...filter, cursor });
        rowsNow = [...rowsNow, ...r.rows];
        cursor = r.next;
      }
      setMore({ rows: rowsNow, next: cursor });
      return rowsNow;
    } finally {
      setLoading(false);
    }
  };
  const selectAll = async () => {
    const extra = next ? (await loadMore(true)) ?? more?.rows ?? [] : more?.rows ?? [];
    setPicked(new Set([...(data?.rows ?? []), ...extra].map((r) => keyOf(r.item))));
  };
  const set = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) v ? next.set(k, v) : next.delete(k);
    setParams(next, { replace: true });
  };
  const rows = useMemo(() => { const first = data?.rows ?? []; const seen = new Set(first.map((r) => keyOf(r.item))); return [...first, ...(more?.rows ?? []).filter((r) => !seen.has(keyOf(r.item)))]; }, [data, more]);
  const chosen = useMemo(() => rows.filter((r) => picked.has(keyOf(r.item))).map((r) => r.item), [rows, picked]);
  if (!data) return <Pending error={error} />;
  const openHref = (p: URLSearchParams, k: string) => { const n = new URLSearchParams(p); n.set("open", k); return `?${n}`; };
  const closeHref = (() => { const n = new URLSearchParams(params); n.delete("open"); return `?${n}`; })();
  const setQ = (v: string) => set({ q: v.trim() === home ? null : v.trim() });
  const quick = staff ? quickOf(q) : null;
  const chips = activeFilters(q, quick ? tokens(quick.query) : []);
  const one = (key: QueryKey) => termValues(q, key)[0] ?? "";
  const setOne = (key: QueryKey) => (v: string) => setQ(withTerm(q, key, v ? [v] : []));
  const parsed = parseItemQuery(q);
  const sort = `${parsed.sort.by}${parsed.sort.asc ? "-asc" : ""}`;
  const any: [string, string] = ["", t("Any")];
  // Merged and closed items are not open: picking either drops the open-state term.
  const setStatus = (v: string) => set({ label: v || null, ...(v === "Merged" || v === "Closed" ? { q: withTerm(q, "state", []) || null } : {}) });
  return (
    <div className={cn("mx-auto grid w-full gap-4 px-4 py-4", open ? "max-w-7xl grid-cols-[minmax(0,1fr)_minmax(0,32rem)]" : "max-w-4xl grid-cols-1")}>
    <div className="flex min-w-0 flex-col gap-3">
      <h1 className="text-lg font-semibold">{t("Items")}</h1>
      <div className="flex flex-wrap gap-2">
        <div className="min-w-0 flex-1 basis-48">
          <SearchField label={t("Search items")} placeholder={t("Words, refs or links, or is:open label:bug")} value={text} onChange={setText} onSubmit={(v) => setQ(v)} />
        </div>
        <Button icon={FunnelIcon} aria-expanded={filtersOpen} aria-controls="items-filters" onClick={() => setFiltersOpen(!filtersOpen)} className="max-md:h-11">
          {t("Filters")}
          {chips.length + (label ? 1 : 0) > 0 && <span className="num rounded-full bg-ink/10 px-1.5 text-2xs leading-4">{chips.length + (label ? 1 : 0)}</span>}
        </Button>
      </div>
      {staff && (
        <Segmented label={t("Quick views")} value={quick?.id ?? ""} onChange={(id) => setQ(QUICK_VIEWS.find((v) => v.id === id)!.query)}
          options={QUICK_VIEWS.map((v) => ({ value: v.id, label: t(v.label), count: data.presets[v.id] ?? 0 }))} />
      )}
      {filtersOpen && (
        <div id="items-filters" role="group" aria-label={t("Filters")} className="grid grid-cols-2 gap-3 rounded border border-line bg-panel p-3 sm:grid-cols-3 lg:grid-cols-5">
          <FilterField label={t("Common searches")} value={COMMON_SEARCHES.find((c) => c === presetOf(q))?.id ?? ""}
            onChange={(id) => { const c = COMMON_SEARCHES.find((x) => x.id === id); if (c) setQ(c.query); }}
            options={[["", t("Choose")], ...COMMON_SEARCHES.map((c): [string, string] => [c.id, `${t(c.label)} (${data.presets[c.id] ?? 0})`])]} />
          <FilterField label={t("Repository")} value={one("repo")} onChange={setOne("repo")} options={[any, ...data.repos.map((r): [string, string] => [r, r])]} />
          <FilterField label={t("Type")} value={one("type")} onChange={setOne("type")} options={[any, ["issue", t("Issues")], ["pr", t("Pull requests")]]} />
          <FilterField label={t("Status")} value={label ?? ""} onChange={setStatus} options={[any, ...STATUSES.map((l): [string, string] => [l, `${labelText(l)} (${data.counts[l] ?? 0})`])]} />
          <FilterField label={t("Sort")} value={sort} onChange={(v) => setQ(withTerm(q, "sort", v === "updated" ? [] : [v]))} options={SORT_OPTIONS.map(([v, l]): [string, string] => [v, t(l)])} />
        </div>
      )}
      {(chips.length > 0 || label) && (
        <ul className="flex flex-wrap gap-1.5" aria-label={t("Active filters")}>
          {label && (
            <li><Chip aria-label={t("{filter}, remove", { filter: labelText(label) })} onClick={() => set({ label: null })} className="max-md:h-11">{labelText(label)}<XIcon aria-hidden className="text-ink/60" /></Chip></li>
          )}
          {chips.map((c) => (
            <li key={c.key}><Chip aria-label={t("{filter}, remove", { filter: c.label })} onClick={() => setQ(c.without)} className="max-md:h-11">{c.label}<XIcon aria-hidden className="text-ink/60" /></Chip></li>
          ))}
        </ul>
      )}
      {data.unknown.length > 0 && <p className="text-sm text-warn">{t("Not applied: {terms}", { terms: data.unknown.join(" ") })}</p>}
      {rows.length === 0 ? (
        <p className="py-8 text-center text-sm text-ink/60">{t("No items match.")}</p>
      ) : (
        <>
        <div className="flex items-center gap-3 text-sm">
          <button type="button" className="text-accent-ink underline" disabled={loading} onClick={() => void selectAll()}>{next ? t("Select all in this result") : t("Select all")}</button>
          {picked.size > 0 && <button type="button" className="text-ink/70 underline" onClick={() => setPicked(new Set())}>{t("Clear selection")}</button>}
        </div>
        <ul className="divide-y divide-line rounded border border-line bg-panel">
          {rows.map((r) => {
            const k = keyOf(r.item);
            return (
              <li key={k} className="relative flex items-start gap-3 px-3 py-2.5">
                <input type="checkbox" aria-label={t("Select {item}", { item: k })} checked={picked.has(k)} className="relative z-10 mt-1 size-4"
                  onChange={(e) => setPicked((p) => { const n = new Set(p); e.target.checked ? n.add(k) : n.delete(k); return n; })} />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <ItemRef repo={r.item.repo} number={r.item.number} kind={r.kind} state={githubState(r)} draft={r.draft} title={r.title} href={phone ? undefined : openHref(params, k)} />
                  <StateLine s={r} />
                </div>
              </li>
            );
          })}
        </ul>
        {next && <button type="button" disabled={loading} onClick={() => void loadMore(false)} className="h-9 self-center rounded border border-line-strong px-4 text-sm hover:bg-ink/[0.06] max-md:h-11">{loading ? t("Loading") : t("Show more")}</button>}
        </>
      )}
      <section aria-label={t("Command for selected items")} className="sticky bottom-0 border-t border-line bg-panel py-3">
        <p className="mb-2 text-xs text-ink/60">{chosen.length === 0 ? t("Select items to send them a command.") : t("{n} selected", { n: chosen.length })}</p>
        <RequestBox items={chosen} onDone={() => { setPicked(new Set()); refetch(); }} />
      </section>
    </div>
    {open && (
      <aside aria-label={t("Item")} className="sticky top-4 flex max-h-[calc(100vh-2rem)] min-w-0 flex-col gap-2 self-start overflow-y-auto rounded border border-line bg-panel p-3">
        <div className="flex items-center justify-between gap-2 text-sm">
          <Link className="underline" to={itemPath(open.repo, open.number)}>{t("Open the page")}</Link>
          <Link className="underline" to={closeHref}>{t("Close")}</Link>
        </div>
        <ItemBody repo={open.repo} number={open.number} panel />
      </aside>
    )}
    </div>
  );
}
