import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import {
  getGetMarketRateFeedbackCasesQueryKey,
  getGetMarketRatesQueryKey,
  reviewMarketRateFeedback,
  useGetMarketRateFeedbackCases,
} from "@workspace/api-client-react";
import type { GetMarketRateFeedbackCasesStatus, MarketRateFeedbackCase } from "@workspace/api-client-react";
import { AlertTriangle, ArrowLeft, Check, CheckCheck, Clock3, Loader2, X } from "lucide-react";
import { FeedbackButton } from "@/components/feedback-button";

const STATUS_OPTIONS: { value: GetMarketRateFeedbackCasesStatus | "all"; label: string }[] = [
  { value: "pending", label: "Pending" },
  { value: "all", label: "All cases" },
  { value: "approved", label: "Approved" },
  { value: "rejected", label: "Rejected" },
];
const FIELD_LABELS = {
  leaseRateHigh: "Lease Rate High",
  leaseRateLow: "Lease Rate Low",
  marketValue: "Market Value",
} as const;
const display = (value: unknown) => value == null || value === "" ? "—" : String(value);
const date = (value: string | Date) => new Date(value).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
const errorText = (error: unknown) => {
  const value = error as { data?: { error?: unknown }; message?: unknown };
  return typeof value?.data?.error === "string" ? value.data.error :
    typeof value?.message === "string" ? value.message : "The case could not be updated. Please try again.";
};
const formatValue = (value: number | null | undefined) => value == null ? "—" : value.toLocaleString("en-GB", { maximumFractionDigits: 3 });

export default function MarketRateFeedbackPage() {
  const qc = useQueryClient();
  const [status, setStatus] = useState<GetMarketRateFeedbackCasesStatus | "all">("pending");
  const params = status === "all" ? undefined : { status };
  const query = useGetMarketRateFeedbackCases(params, {
    query: { queryKey: getGetMarketRateFeedbackCasesQueryKey(params), staleTime: 0, refetchOnWindowFocus: true },
  });
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const decide = async (item: MarketRateFeedbackCase, decision: "approve" | "reject") => {
    if (busyId !== null) return;
    setBusyId(item.id);
    setError("");
    setMessage("");
    try {
      await reviewMarketRateFeedback(item.id, {
        decision,
        ...(notes[item.id]?.trim() ? { reviewNote: notes[item.id].trim() } : {}),
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: getGetMarketRateFeedbackCasesQueryKey() }),
        qc.invalidateQueries({ queryKey: getGetMarketRatesQueryKey() }),
      ]);
      setMessage(decision === "approve"
        ? "Feedback approved. The valuation table now uses the accepted values."
        : "Suggestion rejected. The valuation table was not changed.");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <main className="min-h-[calc(100dvh-56px)] bg-background p-3 text-foreground sm:p-5">
      <div className="mx-auto max-w-6xl space-y-4">
        <div className="flex flex-wrap items-start gap-3">
          <div className="mr-auto">
            <Link href="/market-value-lease-rates" data-testid="link-back-market-rates" className="mb-2 inline-flex items-center gap-1 text-[12px] text-muted-foreground hover:text-primary">
              <ArrowLeft className="h-3.5 w-3.5" /> Market Value / Lease Rates
            </Link>
            <h1 className="text-xl font-semibold tracking-tight">Market-rate feedback review</h1>
            <p className="mt-1 max-w-2xl text-[12px] text-muted-foreground">Review suggestions before they affect valuation records. Approved values override the imported snapshot; the source file remains unchanged.</p>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
            <div className="rounded border border-primary/30 bg-primary/10 px-3 py-2 text-right">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-primary">{status === "pending" ? "Pending cases shown" : "Cases shown"}</div>
              <div data-testid="text-market-feedback-count" className="text-lg font-semibold tabular-nums">{query.data?.cases.length ?? "—"}</div>
            </div>
            <div className="w-full sm:w-40"><FeedbackButton defaultModule="Market Value / Lease Rates" showReport={false} /></div>
          </div>
        </div>

        <div className="flex flex-wrap gap-1 border-b border-border" role="tablist" aria-label="Market-rate feedback status">
          {STATUS_OPTIONS.map(option => (
            <button key={option.value} type="button" role="tab" aria-selected={status === option.value} data-testid={`tab-market-feedback-${option.value}`} onClick={() => { setStatus(option.value); setError(""); setMessage(""); }}
              className={`border-b-2 px-3 py-2 text-[12px] font-medium transition-colors ${status === option.value ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
              {option.label}
            </button>
          ))}
        </div>

        {error && <div role="alert" data-testid="status-market-review-error" className="flex items-center gap-2 rounded border border-destructive/40 bg-destructive/10 p-3 text-[12px]"><AlertTriangle className="h-4 w-4 shrink-0" />{error}</div>}
        {message && <div role="status" data-testid="status-market-review-success" className="flex items-center gap-2 rounded border border-primary/30 bg-primary/10 p-3 text-[12px] text-primary"><Check className="h-4 w-4 shrink-0" />{message}</div>}
        {query.isError ? (
          <div className="panel rounded border border-border bg-card p-8 text-center">
            <AlertTriangle className="mx-auto mb-2 h-5 w-5 text-destructive" />
            <div className="text-sm font-semibold">Feedback cases could not be loaded</div>
            <button type="button" onClick={() => void query.refetch()} className="mt-3 rounded bg-primary px-3 py-1.5 text-[12px] text-primary-foreground">Try again</button>
          </div>
        ) : query.isLoading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-[13px] text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />Loading cases…</div>
        ) : !query.data?.cases.length ? (
          <div className="panel rounded border border-dashed border-border bg-card px-6 py-14 text-center">
            <CheckCheck className="mx-auto mb-2 h-6 w-6 text-primary" />
            <div className="text-[14px] font-semibold">No {status === "all" ? "" : status + " "}cases found</div>
            <p className="mt-1 text-[12px] text-muted-foreground">Suggestions submitted from the valuation table will appear here for internal review.</p>
          </div>
        ) : (
          <div className="space-y-3">
            {query.data.cases.map(item => <FeedbackCaseCard
              key={item.id}
              item={item}
              note={notes[item.id] ?? ""}
              onNoteChange={note => setNotes(current => ({ ...current, [item.id]: note }))}
              busy={busyId === item.id}
              anyBusy={busyId !== null}
              onApprove={() => void decide(item, "approve")}
              onReject={() => void decide(item, "reject")}
            />)}
            {query.data.cases.length >= 200 && <p className="text-center text-[11px] text-muted-foreground">Showing the latest 200 cases. Filter by status to narrow the list.</p>}
          </div>
        )}
      </div>
    </main>
  );
}

function FeedbackCaseCard({ item, note, onNoteChange, busy, anyBusy, onApprove, onReject }: {
  item: MarketRateFeedbackCase;
  note: string;
  onNoteChange: (value: string) => void;
  busy: boolean;
  anyBusy: boolean;
  onApprove: () => void;
  onReject: () => void;
}) {
  const changes = Object.entries(item.proposedValues) as [keyof typeof FIELD_LABELS, number | null | undefined][];
  return (
    <article className="panel overflow-hidden rounded border border-border bg-card" data-testid={`market-feedback-case-${item.id}`}>
      <header className="flex flex-wrap items-start gap-3 border-b border-border bg-card/70 px-3 py-2.5">
        <div className="mr-auto min-w-0">
          <h2 className="truncate text-[13px] font-semibold">
            {item.aircraft.manufacturer} {item.aircraft.aircraftType} · {item.aircraft.vintage}
            {item.aircraft.icao1 || item.aircraft.icao2 ? ` · ICAO ${item.aircraft.icao1 || item.aircraft.icao2}` : ""}
          </h2>
          <p className="mt-0.5 text-[11px] text-muted-foreground">Case #{item.id} · Submitted {date(item.submittedAt)}</p>
        </div>
        <span className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[10px] font-semibold uppercase tracking-wide ${item.status === "pending" ? "bg-amber-500/15 text-amber-300" : item.status === "approved" ? "bg-primary/15 text-primary" : "bg-foreground/10 text-muted-foreground"}`}>
          {item.status === "pending" ? <Clock3 className="h-3 w-3" /> : item.status === "approved" ? <Check className="h-3 w-3" /> : <X className="h-3 w-3" />}{item.status}
        </span>
      </header>
      <div className="space-y-3 p-3">
        <div className="overflow-x-auto rounded border border-border">
          <table className="w-full min-w-[440px] text-left text-[11px]">
            <thead className="bg-foreground/5 text-muted-foreground">
              <tr><th className="px-2 py-1.5 font-medium">Field</th><th className="px-2 py-1.5 font-medium">Current value</th><th className="px-2 py-1.5 font-medium">Suggested value</th></tr>
            </thead>
            <tbody>
              {changes.map(([field, value], index) => <tr key={field} className={`ae-data-row ${index % 2 ? "ae-data-row-odd" : "ae-data-row-even"}`}>
                <th className="px-2 py-1.5 font-medium">{FIELD_LABELS[field]}</th>
                <td className="px-2 py-1.5 text-muted-foreground">{formatValue(item.originalValues[field])}</td>
                <td className="px-2 py-1.5 font-semibold text-primary">{formatValue(value)}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
        <div className="rounded border border-border bg-background/40 px-3 py-2">
          <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Submitter’s explanation</div>
          <p className="mt-1 whitespace-pre-wrap text-[12px] leading-relaxed">{item.rationale}</p>
        </div>
        {item.evidence.length > 0 && <div className="rounded border border-border bg-background/40 px-3 py-2" data-testid={`market-feedback-evidence-${item.id}`}>
          <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Evidence</div>
          <ul className="mt-1 space-y-1">
            {item.evidence.map((file, index) => (
              <li key={`${file.objectPath}-${index}`}>
                <a
                  href={`/api/market-value-lease-rates/feedback/${item.id}/evidence/${index}`}
                  data-testid={`link-market-feedback-evidence-${item.id}-${index}`}
                  className="inline-flex max-w-full items-center gap-2 text-[11px] text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
                >
                  <span className="truncate">{file.name}</span>
                  <span className="shrink-0 text-muted-foreground">{(file.size / (1024 * 1024)).toFixed(1)} MB</span>
                </a>
              </li>
            ))}
          </ul>
        </div>}
        {item.status !== "pending" && <div className="text-[11px] text-muted-foreground">Reviewed {item.reviewedAt ? date(item.reviewedAt) : ""}{item.reviewNote ? ` · ${item.reviewNote}` : ""}</div>}
        {item.status === "pending" && <>
          <label className="block space-y-1 text-[11px] font-medium">
            <span>Internal review note <span className="font-normal text-muted-foreground">(optional)</span></span>
            <input data-testid={`input-market-review-note-${item.id}`} value={note} maxLength={2000} onChange={event => onNoteChange(event.target.value)} placeholder="Add a short note for the case record…" className="h-8 w-full rounded border border-input bg-background px-2 text-[12px] font-normal focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" />
          </label>
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" data-testid={`button-market-reject-${item.id}`} onClick={onReject} disabled={anyBusy} className="inline-flex items-center gap-1 rounded border border-border px-3 py-1.5 text-[11px] font-semibold hover:bg-accent disabled:opacity-50">
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />} Reject
            </button>
            <button type="button" data-testid={`button-market-approve-${item.id}`} onClick={onApprove} disabled={anyBusy} className="inline-flex items-center gap-1 rounded bg-primary px-3 py-1.5 text-[11px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50">
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />} Approve and update table
            </button>
          </div>
        </>}
      </div>
    </article>
  );
}
