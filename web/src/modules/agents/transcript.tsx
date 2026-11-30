// The full transcript of one attempt of a model call as a thread (thread.tsx): the model's text in full, tool calls with their
// results, thinking and events folded to a line each. A run's
// page (`/agents/<run>/transcript`) shows its newest stored transcript, or, until one is stored, the events its Task Runner
// sent while the call ran, following them as they come.
import { DownloadSimpleIcon } from "@phosphor-icons/react";
import { t } from "../../../../src/i18n/index.ts";
import { useQuery } from "../../api/client";
import type { AgentRunTranscript, RunTranscriptView, TranscriptView } from "../../api/types";
import type { ViewProps } from "../../registry/types";
import { num } from "../../lib/format";
import { Badge } from "../../ui/atoms/Badge";
import { ErrorLine } from "../../ui/atoms/ErrorLine";
import { HostFrame, Page } from "../../ui/organisms/Page";
import { TranscriptThread } from "./thread";

const OUTCOME: Record<AgentRunTranscript["outcome"], { label: string; tone: "ok" | "bad" | "warn" }> = {
  done: { label: "Done", tone: "ok" },
  failed: { label: "Failed", tone: "bad" },
  refused: { label: "Refused", tone: "warn" },
};
const kib = (n: number) => (n < 1024 * 1024 ? `${num(Math.max(1, Math.round(n / 1024)))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function TranscriptBody({ v }: { v: TranscriptView }) {
  const x = v.transcript;
  return (
    <>
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
        <span className="num font-medium">
          {t("Run")} {v.runId}
        </span>
        <span>
          {t("Attempt")} {x.attempt + 1}
        </span>
        <Badge tone={OUTCOME[x.outcome].tone}>{t(OUTCOME[x.outcome].label)}</Badge>
        <span className="num text-ink/65">
          {num(x.lines)} {t("events")} · {num(x.toolCount)} {t("tool calls")} · {kib(x.rawBytes)}
        </span>
        <a
          href={`/api/agents/${v.runId}/transcripts/${x.id}/download`}
          download
          className="inline-flex h-9 items-center gap-1.5 rounded border border-line px-3 text-sm font-medium hover:bg-ink/[0.04] max-md:h-11 md:ml-auto"
        >
          <DownloadSimpleIcon aria-hidden />
          {t("Download JSONL")}
        </a>
      </div>
      <TranscriptThread entries={v.entries} />
      {v.omitted > 0 && (
        <p className="mt-2 text-sm text-ink/60">
          {num(v.omitted)} {t("more entries in the download")}
        </p>
      )}
    </>
  );
}

/** The live events of a run that has no stored transcript yet. The status line announces only the entry count, politely. */
function LiveBody({ v }: { v: RunTranscriptView & { live: NonNullable<RunTranscriptView["live"]> } }) {
  const x = v.live;
  return (
    <>
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
        <span className="num font-medium">
          {t("Run")} {v.runId}
        </span>
        <Badge tone={v.running ? "accent" : "neutral"}>{v.running ? t("Running") : t("Ended")}</Badge>
        <span className="num text-ink/65" role="status" aria-live="polite">
          {num(x.events)} {t("events")}
        </span>
      </div>
      {x.earlier > 0 && (
        <p className="mt-2 text-sm text-ink/60">
          {num(x.earlier)} {t("earlier entries not shown")}
        </p>
      )}
      <TranscriptThread entries={x.entries} base={x.earlier} live={v.running} />
    </>
  );
}

function StoredTranscript({ runId, id }: { runId: number; id: number }) {
  const q = useQuery<TranscriptView>(`transcript-${runId}-${id}`, (a) => a.agents.transcript(runId, id));
  if (q.error) return <ErrorLine error={q.error.message} className="mt-3" />;
  return q.data ? <TranscriptBody v={q.data} /> : <p className="mt-3 text-sm text-ink/50">{t("Loading.")}</p>;
}

export function RunTranscriptPage({ params }: ViewProps) {
  const runId = Number(params.id);
  const q = useQuery<RunTranscriptView>(`run-transcript:${runId}`, (a) => a.agents.runTranscript(runId));
  const v = q.data;
  return (
    <HostFrame.Provider value={{ title: t("Transcript"), back: { to: "/agents", label: t("Agents") } }}>
      <Page title={t("Transcript")}>
        {q.error && <ErrorLine error={q.error.message} className="mt-3" />}
        {!v && !q.error && <p className="mt-3 text-sm text-ink/50">{t("Loading.")}</p>}
        {v?.transcript && <StoredTranscript runId={runId} id={v.transcript.id} />}
        {v && !v.transcript && v.live && <LiveBody v={{ ...v, live: v.live }} />}
        {v && !v.transcript && !v.live && (
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
            <span className="num font-medium">
              {t("Run")} {v.runId}
            </span>
            <Badge tone={v.running ? "accent" : "neutral"}>{v.running ? t("Running") : t("Ended")}</Badge>
            <span className="text-ink/65">{v.running ? t("No events yet.") : t("This run has no transcript.")}</span>
          </div>
        )}
      </Page>
    </HostFrame.Provider>
  );
}

export function TranscriptPage({ params }: ViewProps) {
  const runId = Number(params.id), id = Number(params.tid);
  const q = useQuery<TranscriptView>(`transcript-${runId}-${id}`, (a) => a.agents.transcript(runId, id));
  return (
    <HostFrame.Provider value={{ title: t("Transcript"), back: { to: "/agents", label: t("Agents") } }}>
      <Page title={t("Transcript")}>
        {q.error && <ErrorLine error={q.error.message} className="mt-3" />}
        {!q.data && !q.error && <p className="mt-3 text-sm text-ink/50">{t("Loading.")}</p>}
        {q.data && <TranscriptBody v={q.data} />}
      </Page>
    </HostFrame.Provider>
  );
}
