// The item pane's body: AutoCraft · GitHub tabs, each panel scrolling inside the pane. The AutoCraft tab holds the open question
// with its answer box, the parts, the chat box that sends a request, the history and the tasks; the GitHub tab the item's text
// and conversation. `tab=github` in the URL opens the GitHub tab.
import { useSearchParams } from "react-router-dom";
import { t } from "../../../../../src/i18n/index.ts";
import type { ItemResponse } from "../../../api/v2";
import { TimeAgo } from "../../../ui/atoms/TimeAgo";
import { cn } from "../../../ui/cn";
import { Tabs } from "../../../ui/molecules/Tabs";
import { GithubTab } from "./GithubTab";
import { QuestionBox } from "./QuestionBox";
import { RequestBox } from "./RequestBox";

type Tab = "autocraft" | "github";

export function ItemBody({ d, wide, onChange }: { d: ItemResponse; /** Full page on desktop: the text keeps a readable width. */ wide: boolean; onChange: () => void }) {
  const [params, setParams] = useSearchParams();
  const tab: Tab = params.get("tab") === "github" ? "github" : "autocraft";
  const setTab = (v: Tab) => {
    const n = new URLSearchParams(params);
    v === "github" ? n.set("tab", v) : n.delete("tab");
    setParams(n, { replace: true });
  };
  const { repo, number } = d.item;
  const inner = cn("flex flex-col gap-4 px-4 py-4", wide && "mx-auto max-w-3xl lg:px-6");
  return (
    <div className="flex h-full min-h-0 flex-col">
      <Tabs idBase="item" label={t("Item")} value={tab} onChange={setTab} className={cn("shrink-0 px-4 pt-2", wide && "lg:px-6")}
        options={[{ value: "autocraft", label: t("AutoCraft") }, { value: "github", label: t("GitHub") }]} />
      {tab === "github" ? (
        <div id="item-panel-github" role="tabpanel" aria-labelledby="item-tab-github" tabIndex={0} className="min-h-0 flex-1 overflow-y-auto">
          <div className={inner}><GithubTab repo={repo} number={number} /></div>
        </div>
      ) : (
        <div id="item-panel-autocraft" role="tabpanel" aria-labelledby="item-tab-autocraft" tabIndex={0} className="min-h-0 flex-1 overflow-y-auto">
          <div className={inner}>
            {d.question && <QuestionBox item={d.item} q={d.question} canAct={d.canAct} head={d.head} onDone={onChange} />}
            {d.parts.length > 0 && (
              <section aria-labelledby="parts-h">
                <h2 id="parts-h" className="mb-1 text-sm font-semibold">{t("Parts")}</h2>
                <ol className="list-decimal pl-5 text-sm">
                  {d.parts.map((p) => <li key={p.n}>{p.title}{p.blocking ? ` (${t("blocks the merge")})` : ""} <span className="text-ink/50">({p.state})</span></li>)}
                </ol>
              </section>
            )}
            {d.canAct && (
              <section aria-labelledby="chat-h">
                <h2 id="chat-h" className="mb-1 text-sm font-semibold">{t("Tell AutoCraft")}</h2>
                <RequestBox items={[d.item]} head={d.head} onDone={onChange} />
              </section>
            )}
            <section aria-labelledby="hist-h">
              <h2 id="hist-h" className="mb-1 text-sm font-semibold">{t("History")}</h2>
              {d.history.length === 0 ? <p className="text-sm text-ink/60">{t("Nothing yet.")}</p> : (
                <ol className="flex flex-col gap-1 text-sm">
                  {d.history.map((h, i) => <li key={i} className="flex gap-2"><TimeAgo iso={h.at} className="w-24 shrink-0 text-ink/50" /><span className="min-w-0 break-words">{h.line}</span></li>)}
                </ol>
              )}
            </section>
            {d.tasks.length > 0 && (
              <section aria-labelledby="tasks-h">
                <h2 id="tasks-h" className="mb-1 text-sm font-semibold">{t("Tasks")}</h2>
                <ul className="flex flex-col gap-1 text-sm">
                  {d.tasks.map((k) => (
                    <li key={k.id}>
                      {k.kind}{k.scope ? ` (${k.scope})` : ""}: {k.state}{k.outcome ? `, ${k.outcome}` : ""}{k.runs.length > 1 ? `, ${k.runs.length} tries` : ""}
                      {k.conflicts.length > 0 && (
                        <ul aria-label={t("Goes against what maintainers said")} className="ml-4 list-disc">
                          {k.conflicts.map((c, i) => <li key={i} className="break-words">{c.reason}<span className="block text-ink/70">{t("Goes against: {statement}", { statement: c.statement })}</span></li>)}
                        </ul>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
