import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getGetMarketRateFeedbackCasesQueryKey, submitMarketRateFeedback } from "@workspace/api-client-react";
import type { MarketRateFeedbackValues, MarketRateRecord } from "@workspace/api-client-react";
import { AlertTriangle, ArrowDown, ArrowUp, Check, Download, Loader2, PencilLine, Search } from "lucide-react";
import { Link } from "wouter";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { downloadCSV, nf } from "@/lib/deliveries";
import { f2, isReversed } from "@/lib/market-rates";

type K = keyof MarketRateRecord;
const COLS: { k: K; l: string; num?: boolean; w: number }[] = [
  { k: "vintage", l: "Vintage", num: true, w: 64 },
  { k: "manufacturer", l: "Manufacturer", w: 110 },
  { k: "aircraftType", l: "Aircraft Type", w: 110 },
  { k: "aircraftRole", l: "Aircraft Role", w: 100 },
  { k: "marketGroup", l: "Aircraft Market Group", w: 150 },
  { k: "family", l: "Family", w: 90 },
  { k: "icao1", l: "ICAO code 1", w: 80 },
  { k: "icao2", l: "ICAO code 2", w: 80 },
  { k: "leaseRateHigh", l: "Lease Rate High", num: true, w: 104 },
  { k: "leaseRateLow", l: "Lease Rate Low", num: true, w: 100 },
  { k: "marketValue", l: "Market Value", num: true, w: 96 },
  { k: "technology", l: "Technology", w: 140 },
];
const FEEDBACK_FIELDS: { key: keyof MarketRateFeedbackValues; label: string }[] = [
  { key: "leaseRateHigh", label: "Lease Rate High" },
  { key: "leaseRateLow", label: "Lease Rate Low" },
  { key: "marketValue", label: "Market Value" },
];
const errorText = (error: unknown) => {
  const value = error as { data?: { error?: unknown }; message?: unknown };
  return typeof value?.data?.error === "string" ? value.data.error :
    typeof value?.message === "string" ? value.message : "The suggestion could not be submitted. Please try again.";
};

export function MarketTable({ rows, loading }: { rows: MarketRateRecord[]; loading: boolean }) {
  const qc = useQueryClient();
  const [sort, setSort] = useState<{ k: K; dir: 1 | -1 }>({ k: "marketValue", dir: 1 });
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<MarketRateRecord | null>(null);
  const [values, setValues] = useState<Record<keyof MarketRateFeedbackValues, string>>({ leaseRateHigh: "", leaseRateLow: "", marketValue: "" });
  const [rationale, setRationale] = useState("");
  const [submitError, setSubmitError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitSuccess, setSubmitSuccess] = useState("");
  const view = useMemo(() => {
    const s = search.trim().toLowerCase();
    const r = s ? rows.filter((x) => COLS.some((c) => String(x[c.k] ?? "").toLowerCase().includes(s))) : rows.slice();
    return r.sort((a, b) => {
      const av = a[sort.k], bv = b[sort.k];
      let c: number;
      if (av == null || bv == null) c = av == null && bv == null ? 0 : av == null ? 1 : -1;
      else c = (typeof av === "number" ? av - (bv as number) : String(av).localeCompare(String(bv))) * sort.dir;
      return c || a.id - b.id;
    });
  }, [rows, search, sort]);
  const changedValues = useMemo<MarketRateFeedbackValues>(() => {
    if (!selected) return {};
    const changes: MarketRateFeedbackValues = {};
    for (const field of FEEDBACK_FIELDS) {
      const raw = values[field.key].trim();
      const next = raw === "" ? null : Number(raw);
      if (raw !== "" && !Number.isFinite(next)) continue;
      if (next !== selected[field.key]) changes[field.key] = next;
    }
    return changes;
  }, [selected, values]);
  const hasInvalidValue = FEEDBACK_FIELDS.some(field => values[field.key].trim() !== "" && !Number.isFinite(Number(values[field.key])));
  const openFeedback = (row: MarketRateRecord) => {
    setSelected(row);
    setValues({
      leaseRateHigh: row.leaseRateHigh == null ? "" : String(row.leaseRateHigh),
      leaseRateLow: row.leaseRateLow == null ? "" : String(row.leaseRateLow),
      marketValue: row.marketValue == null ? "" : String(row.marketValue),
    });
    setRationale("");
    setSubmitError("");
  };
  const submitFeedback = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selected || !Object.keys(changedValues).length || hasInvalidValue || rationale.trim().length < 3 || submitting) return;
    setSubmitting(true);
    setSubmitError("");
    try {
      await submitMarketRateFeedback({
        recordId: selected.id,
        proposedValues: changedValues,
        rationale: rationale.trim(),
      });
      await qc.invalidateQueries({ queryKey: getGetMarketRateFeedbackCasesQueryKey() });
      setSelected(null);
      setSubmitSuccess("Feedback sent for internal review.");
      window.setTimeout(() => setSubmitSuccess(""), 5000);
    } catch (error) {
      setSubmitError(errorText(error));
    } finally {
      setSubmitting(false);
    }
  };
  const csv = () => downloadCSV("market-value-lease-rates-filtered.csv", view.map((r) => ({ vintage: r.vintage, manufacturer: r.manufacturer, aircraft_type: r.aircraftType, aircraft_role: r.aircraftRole, aircraft_market_group: r.marketGroup, family: r.family, icao_code_1: r.icao1, icao_code_2: r.icao2, lease_rate_high_usd_m: r.leaseRateHigh ?? "", lease_rate_low_usd_m: r.leaseRateLow ?? "", market_value_usd_m: r.marketValue ?? "", technology: r.technology, reversed_lease_bounds: isReversed(r) ? "yes" : "" })));
  return (
    <section className="panel flex min-w-0 flex-col rounded-[3px] bg-card">
      <div className="flex items-center gap-2 px-2 pb-1 pt-1.5">
        <h2 className="mr-auto text-[12px] font-semibold">Valuation records <span className="font-normal text-muted-foreground">(USD M; lease rates monthly)</span></h2>
        <div className="flex h-[22px] items-center gap-1 rounded-[3px] border border-input px-1.5 print:hidden">
          <Search className="h-3 w-3 opacity-60" />
          <input data-testid="input-table-search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search rows" className="w-28 bg-transparent text-[11px] outline-none sm:w-40" />
        </div>
        <Link href="/market-rate-feedback" data-testid="link-market-rate-review" className="flex h-[22px] items-center whitespace-nowrap rounded-[3px] border border-primary/45 bg-primary/10 px-2 text-[11px] font-medium text-primary hover:bg-primary/20 print:hidden">Review suggestions</Link>
        <button onClick={csv} data-testid="csv-table" aria-label="Download table as CSV" className="flex h-[22px] w-[22px] items-center justify-center rounded-[3px] bg-foreground/10 hover:bg-foreground/20 print:hidden"><Download className="h-3 w-3" /></button>
      </div>
      {submitSuccess && <div role="status" data-testid="status-market-feedback-submitted" className="border-t border-primary/30 bg-primary/10 px-2 py-1.5 text-[11px] text-primary">{submitSuccess}</div>}
      <div className="thin-scroll h-[440px] overflow-auto" tabIndex={0} role="region" aria-label="Scrollable valuation records" data-testid="market-table-scroll">
        <table className="w-full min-w-[1340px] table-fixed text-[11.5px]">
          <colgroup>{COLS.map((c) => <col key={c.k} style={{ width: c.w }} />)}<col style={{ width: 116 }} /></colgroup>
          <thead className="sticky top-0 z-10 bg-card">
            <tr className="h-7 border-b border-foreground/30">
              {COLS.map((c) => (
                <th key={c.k} className={`whitespace-nowrap px-2 font-semibold ${c.num ? "text-right" : "text-left"}`}>
                  <button data-testid={`sort-${c.k}`} onClick={() => setSort((s) => ({ k: c.k, dir: s.k === c.k ? (s.dir === 1 ? -1 : 1) : 1 }))} className="inline-flex items-center gap-0.5 hover:text-primary">
                    {c.l}{sort.k === c.k && (sort.dir === 1 ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />)}
                  </button>
                </th>
              ))}
              <th className="whitespace-nowrap px-2 text-left font-semibold">Feedback</th>
            </tr>
          </thead>
          <tbody>
            {loading ? Array.from({ length: 12 }).map((_, i) => <tr key={i}><td colSpan={13} className="px-2 py-1"><Skeleton className="h-4" /></td></tr>)
              : view.length === 0 ? <tr><td colSpan={13} className="px-2 py-8 text-center text-muted-foreground">No rows match "{search}"</td></tr>
              : view.map((r) => {
                const rev = isReversed(r);
                return (
                  <tr key={r.id} data-testid={`row-market-${r.id}`} className={`h-[26px] border-b border-border/40 hover:bg-primary/10 [&>td]:truncate ${rev ? "bg-amber-500/10" : ""}`}>
                    <td className="px-2 text-right tnum">{r.vintage}</td>
                    <td className="px-2">{r.manufacturer}</td>
                    <td className="px-2 font-medium">{r.aircraftType}</td>
                    <td className="px-2">{r.aircraftRole}</td>
                    <td className="px-2">{r.marketGroup}</td>
                    <td className="px-2">{r.family}</td>
                    <td className="px-2">{r.icao1}</td>
                    <td className="px-2">{r.icao2}</td>
                    <td className="px-2 text-right tnum" title={rev ? `Source anomaly: lease rate high (${r.leaseRateHigh}) is below low (${r.leaseRateLow}). Shown as reported.` : r.leaseRateHigh != null ? String(r.leaseRateHigh) : undefined}>
                      {rev && <AlertTriangle className="mr-1 inline h-3 w-3 text-amber-500" aria-label="Reversed source bounds" />}{f2(r.leaseRateHigh)}
                    </td>
                    <td className="px-2 text-right tnum" title={r.leaseRateLow != null ? String(r.leaseRateLow) : undefined}>{f2(r.leaseRateLow)}</td>
                    <td className="px-2 text-right tnum" title={r.marketValue != null ? String(r.marketValue) : undefined}>{f2(r.marketValue)}</td>
                    <td className="px-2">{r.technology}</td>
                    <td className="px-2">
                      <button type="button" data-testid={`button-market-feedback-${r.id}`} aria-label={`Suggest valuation feedback for ${r.aircraftType}, ${r.vintage}`} onClick={() => openFeedback(r)} className="inline-flex h-5 min-w-max items-center gap-1 whitespace-nowrap rounded-[3px] border border-primary/45 bg-primary/10 px-1.5 text-[10.5px] font-medium text-primary hover:bg-primary/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
                        <PencilLine className="h-3 w-3 shrink-0" /> Suggest
                      </button>
                    </td>
                  </tr>
                );
              })}
          </tbody>
        </table>
      </div>
      <div className="flex justify-between px-2 py-1.5 text-[11px] text-muted-foreground print:hidden">
        <span className="tnum" data-testid="text-row-count">{nf(view.length)} rows</span><span>Scroll to browse &middot; highlighted rows have high below low in source</span>
      </div>
      <Dialog open={!!selected} onOpenChange={(open) => { if (!open && !submitting) setSelected(null); }}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Suggest valuation feedback</DialogTitle>
            <DialogDescription>Suggestions are saved as private cases. Approved values will update this table without changing the imported source file.</DialogDescription>
          </DialogHeader>
          {selected && <form onSubmit={submitFeedback} className="space-y-4">
            <div className="rounded border border-border bg-card/70 px-3 py-2 text-[12px]" data-testid={`selected-market-record-${selected.id}`}>
              <div className="font-semibold">{selected.manufacturer} {selected.aircraftType} · {selected.vintage}</div>
              <div className="mt-0.5 text-muted-foreground">{selected.aircraftRole || "Role not stated"} · ICAO {selected.icao1 || selected.icao2 || "—"}</div>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {FEEDBACK_FIELDS.map(field => (
                <label key={field.key} className="space-y-1 text-[11px] font-medium">
                  <span>{field.label} (USD M)</span>
                  <input data-testid={`input-market-feedback-${field.key}`} type="number" step="any" value={values[field.key]} onChange={event => setValues(current => ({ ...current, [field.key]: event.target.value }))} className="h-8 w-full rounded border border-input bg-background px-2 text-[12px] font-normal focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" />
                  <span className="block font-normal text-muted-foreground">Current: {f2(selected[field.key])}</span>
                </label>
              ))}
            </div>
            <label className="block space-y-1 text-[11px] font-medium">
              <span>Why should this valuation be changed?</span>
              <textarea data-testid="input-market-feedback-rationale" value={rationale} maxLength={2000} required minLength={3} rows={3} onChange={event => setRationale(event.target.value)} placeholder="Explain the suggestion or provide supporting context…" className="w-full resize-y rounded border border-input bg-background p-2 text-[12px] font-normal focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" />
            </label>
            {submitError && <p role="alert" data-testid="status-market-feedback-error" className="rounded border border-destructive/40 bg-destructive/10 p-2 text-[12px]">{submitError}</p>}
            <DialogFooter>
              <button type="button" onClick={() => setSelected(null)} disabled={submitting} className="rounded border border-border px-3 py-2 text-[12px] hover:bg-accent disabled:opacity-50">Cancel</button>
              <button type="submit" data-testid="button-submit-market-feedback" disabled={submitting || hasInvalidValue || !Object.keys(changedValues).length || rationale.trim().length < 3} className="inline-flex items-center gap-1.5 rounded bg-primary px-3 py-2 text-[12px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50">
                {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}{submitting ? "Submitting…" : "Send for review"}
              </button>
            </DialogFooter>
          </form>}
        </DialogContent>
      </Dialog>
    </section>
  );
}
