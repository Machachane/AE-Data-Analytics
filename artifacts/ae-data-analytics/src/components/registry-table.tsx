import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { submitRegistryCorrection, useGetRegistryRecords, getGetRegistryRecordsQueryKey, getGetRegistryRecordsUrl } from "@workspace/api-client-react";
import type { RegistryCorrectionInput, RegistryCorrectionValue, RegistryRecord, GetRegistryParams, GetRegistryRecordsParams, GetRegistryRecordsSort } from "@workspace/api-client-react";
import { AlertTriangle, ArrowDown, ArrowUp, Download, Loader2, PencilLine, Search, X } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { nf } from "@/lib/deliveries";

const ROW = 24;
const PAGE = 200;
const MAIN_H = 460;
const MAX_PX = 12_000_000; // stay well below browser element height limits
const OVERSCAN = 12;

type SortKey = GetRegistryRecordsSort | "operatorIcao";
type Col = { key: SortKey; label: string; w: string; num?: boolean; render: (r: RegistryRecord) => string };
const monthYear = (iso: string) => {
  if (!iso) return "";
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
};
const COLS: Col[] = [
  { key: "manufacturer", label: "Aircraft Mfr", w: "minmax(80px,0.8fr)", render: (r) => r.manufacturer },
  { key: "aircraftType", label: "Aircraft Type", w: "minmax(104px,1fr)", render: (r) => r.aircraftType },
  { key: "registration", label: "Registration", w: "minmax(84px,0.8fr)", render: (r) => r.registration },
  { key: "msn", label: "MSN", w: "minmax(70px,0.7fr)", render: (r) => r.msn },
  { key: "operator", label: "Operator", w: "minmax(150px,1.6fr)", render: (r) => r.operator },
  { key: "owner", label: "Owner", w: "minmax(150px,1.6fr)", render: (r) => r.owner },
  { key: "firstFlight", label: "First Flight Date", w: "minmax(96px,0.9fr)", render: (r) => r.firstFlight.slice(0, 10) },
  { key: "year", label: "Mfr Year", w: "minmax(64px,0.6fr)", num: true, render: (r) => (r.year == null ? "" : String(r.year)) },
  { key: "engineManufacturer", label: "Engine Mfr", w: "minmax(110px,1fr)", render: (r) => r.engineManufacturer },
  { key: "engineFamily", label: "Engine Family", w: "minmax(90px,0.8fr)", render: (r) => r.engineFamily },
  { key: "engineModel", label: "Engine Model", w: "minmax(100px,0.9fr)", render: (r) => r.engineModel },
  { key: "lastUpdate", label: "Last Update", w: "minmax(100px,0.9fr)", render: (r) => monthYear(r.lastUpdate) },
];
const GRAPH_COLS: Col[] = [
  { key: "manufacturer", label: "Aircraft Mfr", w: "minmax(70px,0.7fr)", render: (r) => r.manufacturer },
  { key: "aircraftType", label: "Aircraft Type", w: "minmax(90px,0.9fr)", render: (r) => r.aircraftType },
  { key: "registration", label: "Registration", w: "minmax(80px,0.8fr)", render: (r) => r.registration },
  { key: "msn", label: "MSN", w: "minmax(60px,0.6fr)", render: (r) => r.msn },
  { key: "operator", label: "Operator", w: "minmax(130px,1.5fr)", render: (r) => r.operator },
  { key: "operatorIcao", label: "Operator ICAO", w: "minmax(70px,0.6fr)", render: (r) => r.operatorIcao ?? "" },
  { key: "owner", label: "Owner", w: "minmax(130px,1.5fr)", render: (r) => r.owner },
  { key: "engineModel", label: "Engine Master Series", w: "minmax(110px,1fr)", render: (r) => r.engineModel },
];
const CORRECTABLE: { key: keyof RegistryRecord; label: string }[] = [
  { key: "manufacturer", label: "Aircraft manufacturer" },
  { key: "model", label: "Model" },
  { key: "aircraftType", label: "Aircraft type / variant" },
  { key: "registration", label: "Registration" },
  { key: "msn", label: "MSN" },
  { key: "operator", label: "Operator" },
  { key: "owner", label: "Owner" },
  { key: "firstFlight", label: "First flight date" },
  { key: "year", label: "Manufacture year" },
  { key: "engineManufacturer", label: "Engine manufacturer" },
  { key: "engineFamily", label: "Engine family" },
  { key: "engineModel", label: "Engine model" },
];
const correctionError = (error: unknown) => {
  const value = error as { data?: { error?: unknown }; message?: unknown };
  return typeof value?.data?.error === "string" ? value.data.error :
    typeof value?.message === "string" ? value.message : "The suggestion could not be submitted. Please try again.";
};

type Sort = { key: SortKey; dir: "asc" | "desc" } | null;

export function RegistryTable({ filters, enabled, interval, variant = "table" }: { filters: GetRegistryParams; enabled: boolean; interval: number | null; variant?: "table" | "graphs" }) {
  const graphs = variant === "graphs";
  const COLS_V = graphs ? GRAPH_COLS : COLS;
  const GRID = [...COLS_V.map((c) => c.w), ...(!graphs ? ["minmax(145px,0.9fr)"] : [])].join(" ");
  const qc = useQueryClient();
  const VIEW_H = graphs ? 300 : MAIN_H;
  const [input, setInput] = useState("");
  const [search, setSearch] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => { clearTimeout(timer.current); timer.current = setTimeout(() => setSearch(input.trim().slice(0, 200)), 300); return () => clearTimeout(timer.current); }, [input]);
  const [sort, setSort] = useState<Sort>(graphs ? { key: "owner", dir: "desc" } : null);
  const [selected, setSelected] = useState<RegistryRecord | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [rationale, setRationale] = useState("");
  const [submitError, setSubmitError] = useState("");
  const [submitSuccess, setSubmitSuccess] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const changedValues = useMemo(() => {
    if (!selected) return {};
    const changes: Record<string, RegistryCorrectionValue> = {};
    for (const field of CORRECTABLE) {
      const next: RegistryCorrectionValue = field.key === "year"
        ? values[field.key] === "" ? null : Number(values[field.key])
        : values[field.key];
      const current = selected[field.key];
      const currentText = current == null ? "" : String(current);
      if (values[field.key] !== currentText) changes[field.key] = next;
    }
    return changes;
  }, [selected, values]);
  const openCorrection = (row: RegistryRecord) => {
    setSelected(row);
    setValues(Object.fromEntries(CORRECTABLE.map(field => [field.key, row[field.key] == null ? "" : String(row[field.key])])));
    setRationale("");
    setSubmitError("");
    setSubmitSuccess("");
  };
  const submitCorrection = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selected || !Object.keys(changedValues).length || !rationale.trim() || submitting) return;
    setSubmitting(true);
    setSubmitError("");
    try {
      const input: RegistryCorrectionInput = {
        recordId: selected.id,
        proposedValues: changedValues,
        rationale: rationale.trim(),
      };
      await submitRegistryCorrection(input);
      await qc.invalidateQueries({ queryKey: ["/api/registry/corrections"] });
      setSelected(null);
      setSubmitSuccess("Correction suggestion sent for internal review.");
      window.setTimeout(() => setSubmitSuccess(""), 5000);
    } catch (error) {
      setSubmitError(correctionError(error));
    } finally {
      setSubmitting(false);
    }
  };

  const base = useMemo<GetRegistryRecordsParams>(() => {
    const p: GetRegistryRecordsParams = { ...filters };
    if (search) p.search = search;
    if (sort) { p.sort = sort.key as GetRegistryRecordsSort; p.direction = sort.dir; }
    return p;
  }, [filters, search, sort]);
  const baseKey = JSON.stringify(base);

  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  useEffect(() => { if (scroller.current) scroller.current.scrollTop = 0; setScrollTop(0); }, [baseKey]);

  const [known, setKnown] = useState<{ k: string; n: number } | null>(null);
  const realH = (known?.k === baseKey ? known.n : 0) * ROW;
  const virtH = Math.min(realH, MAX_PX);
  const ratio = virtH > VIEW_H ? (realH - VIEW_H) / (virtH - VIEW_H) : 1;
  const realTop = scrollTop * ratio;
  const first = Math.max(0, Math.floor(realTop / ROW) - OVERSCAN);
  const last = Math.floor((realTop + VIEW_H) / ROW) + OVERSCAN;
  const offA = Math.floor(first / PAGE) * PAGE;
  const offB = Math.floor(last / PAGE) * PAGE;
  const pA = useMemo(() => ({ ...base, offset: offA, limit: PAGE }), [base, offA]);
  const pB = useMemo(() => ({ ...base, offset: offB, limit: PAGE }), [base, offB]);
  const opts = { enabled, gcTime: 60_000, refetchInterval: interval ?? (false as const) };
  const qa = useGetRegistryRecords(pA, { query: { queryKey: getGetRegistryRecordsQueryKey(pA), ...opts } });
  const qb = useGetRegistryRecords(pB, { query: { queryKey: getGetRegistryRecordsQueryKey(pB), ...opts, enabled: enabled && offB !== offA && known?.k === baseKey && offB < known.n } });
  const total = qa.data?.total ?? (known?.k === baseKey ? known.n : undefined);
  useEffect(() => { if (qa.data) setKnown({ k: baseKey, n: qa.data.total }); }, [qa.data, baseKey]);

  const rowAt = (i: number): RegistryRecord | undefined => {
    const src = i >= offB && offB !== offA ? qb.data : qa.data;
    const o = i >= offB && offB !== offA ? offB : offA;
    return src?.rows[i - o];
  };
  const end = Math.min(total ?? 0, last + 1);
  const items: number[] = [];
  for (let i = first; i < end; i++) items.push(i);

  const toggleSort = (k: SortKey) => setSort((s) => (!s || s.key !== k ? { key: k, dir: "asc" } : s.dir === "asc" ? { key: k, dir: "desc" } : null));

  const [exp, setExp] = useState<{ busy: boolean; err: string | null }>({ busy: false, err: null });
  const exportCsv = async () => {
    setExp({ busy: true, err: null });
    try {
      const url = new URL(getGetRegistryRecordsUrl(base).replace("/records", "/export"), window.location.origin);
      if (graphs) url.searchParams.set("exportTable", "registry-graph");
      const res = await fetch(url, { credentials: "include" });
      if (res.status === 429) {
        const detail = await res.json() as { error?: string };
        window.alert(detail.error || "You have reached your monthly export limit for this table.");
        setExp({ busy: false, err: null });
        return;
      }
      if (!res.ok) throw new Error(`Server responded ${res.status}`);
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob); a.download = graphs ? "aircraft-registry-graph-detail.csv" : "aircraft-registry-filtered.csv";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      setExp({ busy: false, err: null });
    } catch (e) {
      setExp({ busy: false, err: e instanceof Error ? e.message : "Export failed" });
    }
  };

  const error = qa.isError || qb.isError;

  return (
    <section className="panel min-w-0 rounded-[3px] bg-card" aria-label="Registry entries">
      <div className="flex flex-wrap items-center gap-2 px-2 py-1.5">
        <h2 className="text-[12px] font-semibold">{graphs ? "Graph detail" : "Registry entries"}</h2>
        <span className="text-[11px] text-muted-foreground tnum" data-testid="text-record-total">
          {total == null ? "Counting rows" : `${nf(total)} registry entr${total === 1 ? "y" : "ies"} (not monthly source rows)`}
          {!sort && !graphs && " \u00b7 First flight newest first"}
        </span>
        <div className="ml-auto flex items-center gap-1.5 print:hidden">
          <label className="flex h-[26px] w-[200px] items-center gap-1.5 rounded-[3px] border border-input bg-background/40 px-2 focus-within:border-primary">
            <Search className="h-3.5 w-3.5 opacity-60" />
            <input data-testid="input-search-records" value={input} maxLength={200} onChange={(e) => setInput(e.target.value)} placeholder="Search registration, MSN, operator, owner" className="h-full w-full bg-transparent text-[12px] outline-none" aria-label="Search records" />
            {input && <button onClick={() => setInput("")} aria-label="Clear search" data-testid="button-clear-search"><X className="h-3.5 w-3.5" /></button>}
          </label>
          {!graphs && <Link href="/registry-corrections" data-testid="link-registry-review" className="flex h-[26px] items-center gap-1 rounded-[4px] border border-primary/50 bg-primary/10 px-2 text-[12px] font-medium text-primary transition-colors hover:bg-primary/20">Review suggestions</Link>}
          <button data-testid="button-export-records" title="Download up to 1,000 matching rows as CSV" onClick={exportCsv} disabled={exp.busy || !total} className="flex h-[26px] items-center gap-1 rounded-[4px] bg-foreground/10 px-2 text-[12px] transition-colors hover:bg-foreground/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50">
            {exp.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />} {exp.busy ? "Exporting" : "Export CSV"}
          </button>
        </div>
        {exp.err && (
          <div role="alert" data-testid="status-export-error" className="flex w-full items-center gap-1.5 rounded-[3px] bg-destructive/15 px-2 py-1 text-[11px] text-destructive">
            <AlertTriangle className="h-3.5 w-3.5" /> CSV export failed: {exp.err}
            <button onClick={exportCsv} className="ml-auto font-semibold underline">Retry</button>
            <button onClick={() => setExp({ busy: false, err: null })} aria-label="Dismiss"><X className="h-3.5 w-3.5" /></button>
          </div>
        )}
      </div>
      {submitSuccess && <div role="status" data-testid="status-correction-submitted" className="border-t border-primary/30 bg-primary/10 px-2 py-1.5 text-[12px] text-primary">{submitSuccess}</div>}

      <div className="thin-scroll overflow-x-auto">
        <div className={graphs ? "min-w-[820px]" : "min-w-[1240px]"}>
          <div role="row" className="grid border-y border-foreground/30 bg-card text-[11px] font-semibold uppercase tracking-[0.02em]" style={{ gridTemplateColumns: GRID }}>
            {COLS_V.map((c) => {
              const on = sort?.key === c.key;
              return (
                <button key={c.key} role="columnheader" aria-sort={on ? (sort.dir === "asc" ? "ascending" : "descending") : "none"} data-testid={`sort-${c.key}`} onClick={() => toggleSort(c.key)}
                  className={`flex items-center gap-1 px-2 py-1.5 text-left transition-colors hover:bg-primary/10 focus-visible:bg-primary/15 focus-visible:outline-none ${c.num ? "justify-end text-right" : ""} ${on ? "text-primary" : ""}`}>
                  <span className="leading-tight">{c.label}</span>
                  {on && (sort.dir === "asc" ? <ArrowUp className="h-3 w-3 shrink-0" /> : <ArrowDown className="h-3 w-3 shrink-0" />)}
                </button>
              );
            })}
            {!graphs && <div role="columnheader" className="px-2 py-1.5 text-[11px]">Correction</div>}
          </div>

          {error ? (
            <div className="flex flex-col items-center gap-2 py-12 text-center">
              <AlertTriangle className="h-5 w-5 text-destructive" />
              <div className="text-[13px] font-semibold">Records could not be loaded</div>
              <button data-testid="button-retry-records" onClick={() => { qa.refetch(); qb.refetch(); }} className="rounded-[3px] bg-primary px-3 py-1 text-[12px] text-primary-foreground hover:opacity-90">Retry</button>
            </div>
          ) : total === 0 ? (
            <div className="py-12 text-center" data-testid="empty-records">
              <div className="text-[13px] font-semibold">No records match</div>
              <p className="mt-1 text-[11px] text-muted-foreground">{search ? `Nothing contains "${search}" under the current filters.` : "Remove a filter to see records."}</p>
              {input && <button onClick={() => setInput("")} className="mt-2 rounded-[3px] bg-primary px-3 py-1 text-[12px] text-primary-foreground">Clear search</button>}
            </div>
          ) : (
            <div ref={scroller} data-testid="table-records" onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)} className="thin-scroll relative overflow-y-auto" style={{ height: VIEW_H }} tabIndex={0} aria-label="Scrollable records" role="rowgroup">
              <div style={{ height: Math.max(virtH, VIEW_H) }} />
              {total == null ? (
                <div className="absolute inset-x-0 top-0 space-y-1 p-2">{Array.from({ length: 14 }).map((_, i) => <Skeleton key={i} className="h-4" />)}</div>
              ) : items.map((i) => {
                const r = rowAt(i);
                  return (
                  <div key={i} role="row" data-testid={`row-record-${i}`} className={`ae-data-row absolute inset-x-0 grid items-center text-[11.5px] ${i % 2 ? "ae-data-row-odd" : "ae-data-row-even"}`}
                    style={{ gridTemplateColumns: GRID, height: ROW, top: scrollTop + i * ROW - realTop }}>
                    {r ? <>
                      {COLS_V.map((c) => {
                      const v = c.render(r);
                      return <div key={c.key} role="cell" title={c.num ? String((r as unknown as Record<string, unknown>)[c.key] ?? "") : v} className={`truncate px-2 ${c.num ? "text-right tnum" : ""} ${c.key === "msn" || c.key === "registration" ? "font-medium" : ""}`}>{v}</div>;
                      })}
                      {!graphs && <div role="cell" className="px-2"><button type="button" data-testid={`button-suggest-correction-${i}`} aria-label={`Suggest correction for ${r.registration || r.msn || "this aircraft"}`} onClick={() => openCorrection(r)} className="inline-flex h-5 min-w-max items-center gap-1 whitespace-nowrap rounded-[3px] border border-primary/45 bg-primary/10 px-1.5 text-[10.5px] font-medium text-primary hover:bg-primary/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"><PencilLine className="h-3 w-3 shrink-0" /> Suggest correction</button></div>}
                    </> : <div className="col-span-full px-2"><Skeleton className="h-3.5" /></div>}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
      <Dialog open={!!selected} onOpenChange={(open) => { if (!open && !submitting) setSelected(null); }}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>Suggest a Registry correction</DialogTitle>
            <DialogDescription>
              Your suggestion is saved as a private case. Approved changes update the Registry entries table; they do not alter the original imported file.
            </DialogDescription>
          </DialogHeader>
          {selected && <form onSubmit={submitCorrection} className="space-y-4">
            <div className="rounded border border-border bg-card/70 px-3 py-2 text-[12px]" data-testid="selected-registry-entry">
              <div className="font-semibold">{selected.manufacturer} {selected.aircraftType || selected.model}</div>
              <div className="mt-0.5 text-muted-foreground">Registration {selected.registration || "—"} · MSN {selected.msn || "—"} · Operator {selected.operator || "—"}</div>
            </div>
            <div className="grid max-h-[42vh] grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2">
              {CORRECTABLE.map(field => (
                <label key={field.key} className="space-y-1 text-[11px] font-medium">
                  <span>{field.label}</span>
                  <input
                    data-testid={`input-correction-${field.key}`}
                    type={field.key === "year" ? "number" : "text"}
                    min={field.key === "year" ? 1900 : undefined}
                    max={field.key === "year" ? 2100 : undefined}
                    maxLength={field.key === "year" ? undefined : 300}
                    value={values[field.key] ?? ""}
                    onChange={event => setValues(current => ({ ...current, [field.key]: event.target.value }))}
                    className="h-8 w-full rounded border border-input bg-background px-2 text-[12px] font-normal focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  />
                </label>
              ))}
            </div>
            <label className="block space-y-1 text-[11px] font-medium">
              <span>Why should this entry be changed?</span>
              <textarea data-testid="input-correction-rationale" value={rationale} maxLength={2000} required minLength={3} rows={3} onChange={event => setRationale(event.target.value)} placeholder="Explain the correction or provide supporting context…" className="w-full resize-y rounded border border-input bg-background p-2 text-[12px] font-normal focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" />
            </label>
            {Object.keys(changedValues).length > 0 && <div className="rounded border border-border bg-background/50 p-2 text-[11px]" data-testid="correction-change-preview">
              <div className="mb-1 font-semibold">Fields to submit</div>
              {Object.entries(changedValues).map(([key, value]) => <div key={key} className="flex gap-2"><span className="w-32 shrink-0 text-muted-foreground">{CORRECTABLE.find(field => field.key === key)?.label}</span><span className="truncate">{String(selected[key as keyof RegistryRecord] ?? "(blank)")} → {String(value ?? "(blank)")}</span></div>)}
            </div>}
            {submitError && <p role="alert" data-testid="status-correction-error" className="rounded border border-destructive/40 bg-destructive/10 p-2 text-[12px]">{submitError}</p>}
            <DialogFooter>
              <button type="button" onClick={() => setSelected(null)} disabled={submitting} className="rounded border border-border px-3 py-2 text-[12px] hover:bg-accent disabled:opacity-50">Cancel</button>
              <button type="submit" data-testid="button-submit-correction" disabled={submitting || !Object.keys(changedValues).length || !rationale.trim()} className="inline-flex items-center gap-1.5 rounded bg-primary px-3 py-2 text-[12px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50">
                {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PencilLine className="h-3.5 w-3.5" />}{submitting ? "Submitting…" : "Send for review"}
              </button>
            </DialogFooter>
          </form>}
        </DialogContent>
      </Dialog>
    </section>
  );
}
