// The item page on the new core: the state line, the open question with its answer box, the parts, the chat box that sends a request, and the history.
import { Link } from "react-router-dom";
import { t } from "../../../../../src/i18n/index.ts";
import { useQuery } from "../../../api/client";
import type { ViewProps } from "../../../registry/types";
import { GithubLinkButton } from "../../../ui/atoms/GithubButton";
import { Pending } from "../../../ui/atoms/Pending";
import { TimeAgo } from "../../../ui/atoms/TimeAgo";
import { ItemRef } from "../../../ui/molecules/ItemRef";
import { itemPath } from "../../../lib/links";
import { QuestionBox } from "./QuestionBox";
import { RequestBox } from "./RequestBox";
import { StateLine } from "./StateLine";

export function ItemV2View({ params }: ViewProps) {
  const repo = params.repo!;
  const number = Number(params.number);
  const { data: d, error, refetch } = useQuery(`v2:item:${repo}#${number}`, (a) => a.v2.item(repo, number));
  if (!d || d.item.repo !== repo || d.item.number !== number) return <Pending error={error} />;
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-4">
      <header className="flex flex-col gap-2">
        <div className="flex items-start gap-2">
          <h1 className="min-w-0 flex-1 text-lg font-semibold">
            <ItemRef repo={repo} number={number} kind={d.kind} state={d.label === "Merged" ? "merged" : d.label === "Closed" ? "closed" : "open"} draft={d.draft} title={d.title} github={false} href={itemPath(repo, number)} />
          </h1>
          {d.url && <GithubLinkButton href={d.url} />}
        </div>
        <StateLine s={d} />
        {d.link && <p className="text-sm text-ink/70">{d.kind === "issue" ? t("Implementation") : t("Fixes")}: <Link className="underline" to={itemPath(d.link.repo, d.link.number)}>{d.link.repo}#{d.link.number}</Link></p>}
      </header>
      {d.question && <QuestionBox item={d.item} q={d.question} canAct={d.canAct} head={d.head} onDone={refetch} />}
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
          <RequestBox items={[d.item]} head={d.head} onDone={refetch} />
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
            {d.tasks.map((k) => <li key={k.id}>{k.kind}{k.scope ? ` (${k.scope})` : ""}: {k.state}{k.outcome ? `, ${k.outcome}` : ""}{k.runs.length > 1 ? `, ${k.runs.length} tries` : ""}</li>)}
          </ul>
        </section>
      )}
    </div>
  );
}
