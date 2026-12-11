import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getGetMarketRateFeedbackCasesQueryKey,
  requestMarketRateEvidenceUpload,
  submitMarketRateFeedback,
} from "@workspace/api-client-react";
import type { MarketRateFeedbackValues, MarketRateRecord } from "@workspace/api-client-react";
import { Check, FileUp, Loader2, X } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { f2 } from "@/lib/market-rates";

const MAX_FILES = 5;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 40 * 1024 * 1024;
const ACCEPT = ".pdf,.png,.jpg,.jpeg,.webp,.gif,.avif,.csv,.xls,.xlsx";
const FEEDBACK_FIELDS: { key: keyof MarketRateFeedbackValues; label: string }[] = [
  { key: "leaseRateHigh", label: "Lease Rate High" },
  { key: "leaseRateLow", label: "Lease Rate Low" },
  { key: "marketValue", label: "Market Value" },
];
const EVIDENCE_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".csv": "text/csv",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

type EvidenceFile = {
  id: string;
  file: File;
  contentType: string;
  objectPath?: string;
};

const formatBytes = (bytes: number) => bytes < 1024 * 1024
  ? `${Math.ceil(bytes / 1024)} KB`
  : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
const errorText = (error: unknown) => {
  const value = error as { data?: { error?: unknown }; message?: unknown };
  return typeof value?.data?.error === "string" ? value.data.error :
    typeof value?.message === "string" ? value.message : "The suggestion could not be submitted. Please try again.";
};
const fileType = (file: File) => {
  const extension = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
  const expected = EVIDENCE_TYPES[extension];
  if (!expected) return null;
  if (file.type && file.type !== expected && file.type !== "application/octet-stream" &&
    !(extension === ".csv" && ["application/vnd.ms-excel", "text/plain"].includes(file.type))) return null;
  return expected;
};

export function MarketRateFeedbackDialog({ record, onClose, onSubmitted }: {
  record: MarketRateRecord | null;
  onClose: () => void;
  onSubmitted: () => void;
}) {
  const qc = useQueryClient();
  const [values, setValues] = useState<Record<keyof MarketRateFeedbackValues, string>>({ leaseRateHigh: "", leaseRateLow: "", marketValue: "" });
  const [rationale, setRationale] = useState("");
  const [evidence, setEvidence] = useState<EvidenceFile[]>([]);
  const [submitError, setSubmitError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [uploadStep, setUploadStep] = useState<{ current: number; total: number } | null>(null);

  useEffect(() => {
    if (!record) return;
    setValues({
      leaseRateHigh: record.leaseRateHigh == null ? "" : String(record.leaseRateHigh),
      leaseRateLow: record.leaseRateLow == null ? "" : String(record.leaseRateLow),
      marketValue: record.marketValue == null ? "" : String(record.marketValue),
    });
    setRationale("");
    setEvidence([]);
    setSubmitError("");
    setUploadStep(null);
  }, [record?.id]);

  const changedValues = useMemo<MarketRateFeedbackValues>(() => {
    if (!record) return {};
    const changes: MarketRateFeedbackValues = {};
    for (const field of FEEDBACK_FIELDS) {
      const raw = values[field.key].trim();
      const next = raw === "" ? null : Number(raw);
      if (raw !== "" && !Number.isFinite(next)) continue;
      if (next !== record[field.key]) changes[field.key] = next;
    }
    return changes;
  }, [record, values]);
  const hasInvalidValue = FEEDBACK_FIELDS.some(field => values[field.key].trim() !== "" && !Number.isFinite(Number(values[field.key])));
  const totalEvidenceBytes = evidence.reduce((sum, item) => sum + item.file.size, 0);

  const addEvidence = (files: FileList | null) => {
    if (!files) return;
    let currentCount = evidence.length;
    let currentBytes = totalEvidenceBytes;
    const accepted: EvidenceFile[] = [];
    const errors: string[] = [];
    for (const file of Array.from(files)) {
      const contentType = fileType(file);
      if (!contentType) {
        errors.push(`${file.name}: choose a PDF, image, CSV or Excel file.`);
        continue;
      }
      if (file.size <= 0 || file.size > MAX_FILE_BYTES) {
        errors.push(`${file.name}: each file must be no larger than 20 MB.`);
        continue;
      }
      if (currentCount >= MAX_FILES) {
        errors.push(`Choose no more than ${MAX_FILES} evidence files.`);
        break;
      }
      if (currentBytes + file.size > MAX_TOTAL_BYTES) {
        errors.push("Evidence files must total no more than 40 MB.");
        continue;
      }
      accepted.push({ id: crypto.randomUUID(), file, contentType });
      currentCount++;
      currentBytes += file.size;
    }
    if (accepted.length) setEvidence(current => [...current, ...accepted]);
    setSubmitError(errors.join(" "));
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!record || !Object.keys(changedValues).length || hasInvalidValue || rationale.trim().length < 3 || submitting) return;
    setSubmitting(true);
    setSubmitError("");
    try {
      let uploadedEvidence = [...evidence];
      const needsUpload = uploadedEvidence.filter(item => !item.objectPath);
      let completed = 0;
      setUploadStep(needsUpload.length ? { current: 0, total: needsUpload.length } : null);
      for (let index = 0; index < uploadedEvidence.length; index++) {
        const item = uploadedEvidence[index];
        if (item.objectPath) continue;
        const signed = await requestMarketRateEvidenceUpload({
          name: item.file.name,
          size: item.file.size,
          contentType: item.contentType,
        });
        const response = await fetch(signed.uploadURL, {
          method: "PUT",
          headers: { "Content-Type": item.contentType },
          body: item.file,
        });
        if (!response.ok) throw new Error(`Could not upload ${item.file.name}. Please retry.`);
        uploadedEvidence[index] = { ...item, objectPath: signed.objectPath };
        setEvidence([...uploadedEvidence]);
        completed++;
        setUploadStep({ current: completed, total: needsUpload.length });
      }

      await submitMarketRateFeedback({
        recordId: record.id,
        proposedValues: changedValues,
        rationale: rationale.trim(),
        evidence: uploadedEvidence.map(item => ({
          name: item.file.name,
          size: item.file.size,
          contentType: item.contentType,
          objectPath: item.objectPath!,
        })),
      });
      await qc.invalidateQueries({ queryKey: getGetMarketRateFeedbackCasesQueryKey() });
      onSubmitted();
    } catch (error) {
      setSubmitError(errorText(error));
    } finally {
      setSubmitting(false);
      setUploadStep(null);
    }
  };

  return (
    <Dialog open={!!record} onOpenChange={open => { if (!open && !submitting) onClose(); }}>
      <DialogContent className="max-h-[90dvh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Suggest valuation feedback</DialogTitle>
          <DialogDescription>Suggestions and attached evidence are saved privately for internal review. Approved values update the table without changing its imported source file.</DialogDescription>
        </DialogHeader>
        {record && <form onSubmit={submit} className="space-y-4">
          <div className="rounded border border-border bg-card/70 px-3 py-2 text-[12px]" data-testid={`selected-market-record-${record.id}`}>
            <div className="font-semibold">{record.manufacturer} {record.aircraftType} · {record.vintage}</div>
            <div className="mt-0.5 text-muted-foreground">{record.aircraftRole || "Role not stated"} · ICAO {record.icao1 || record.icao2 || "—"}</div>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {FEEDBACK_FIELDS.map(field => (
              <label key={field.key} className="space-y-1 text-[11px] font-medium">
                <span>{field.label} (USD M)</span>
                <input data-testid={`input-market-feedback-${field.key}`} type="number" step="any" value={values[field.key]} onChange={event => setValues(current => ({ ...current, [field.key]: event.target.value }))} className="h-8 w-full rounded border border-input bg-background px-2 text-[12px] font-normal focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" />
                <span className="block font-normal text-muted-foreground">Current: {f2(record[field.key])}</span>
              </label>
            ))}
          </div>
          <label className="block space-y-1 text-[11px] font-medium">
            <span>Why should this valuation be changed?</span>
            <textarea data-testid="input-market-feedback-rationale" value={rationale} maxLength={2000} required minLength={3} rows={3} onChange={event => setRationale(event.target.value)} placeholder="Explain the suggestion or provide supporting context…" className="w-full resize-y rounded border border-input bg-background p-2 text-[12px] font-normal focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" />
          </label>

          <section className="space-y-2 rounded border border-border bg-background/40 p-3" aria-label="Evidence attachments">
            <div>
              <h3 className="text-[12px] font-semibold">Evidence (optional)</h3>
              <p className="mt-0.5 text-[10.5px] text-muted-foreground">Attach PDF, image, CSV, or Excel files. Up to 5 files, 20 MB each, 40 MB total.</p>
            </div>
            <label className={`inline-flex cursor-pointer items-center gap-1.5 rounded border border-primary/40 bg-primary/10 px-2.5 py-1.5 text-[11px] font-medium text-primary hover:bg-primary/20 ${submitting ? "pointer-events-none opacity-50" : ""}`}>
              <FileUp className="h-3.5 w-3.5" /> Add evidence
              <input
                type="file"
                multiple
                accept={ACCEPT}
                disabled={submitting}
                data-testid="input-market-feedback-evidence"
                onChange={event => { addEvidence(event.target.files); event.target.value = ""; }}
                className="sr-only"
              />
            </label>
            {evidence.length > 0 && <ul className="space-y-1" data-testid="list-market-feedback-evidence">
              {evidence.map(item => (
                <li key={item.id} className="flex min-w-0 items-center gap-2 rounded border border-border bg-card px-2 py-1.5 text-[11px]">
                  <span className="min-w-0 flex-1 truncate">{item.file.name}</span>
                  <span className="shrink-0 text-muted-foreground">{formatBytes(item.file.size)}</span>
                  {item.objectPath && <span className="shrink-0 text-primary">Uploaded</span>}
                  {!submitting && !item.objectPath && <button type="button" aria-label={`Remove ${item.file.name}`} data-testid={`button-remove-evidence-${item.id}`} onClick={() => setEvidence(current => current.filter(file => file.id !== item.id))} className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"><X className="h-3.5 w-3.5" /></button>}
                </li>
              ))}
            </ul>}
            {evidence.length > 0 && <p className="text-right text-[10px] text-muted-foreground">{evidence.length} file{evidence.length === 1 ? "" : "s"} · {formatBytes(totalEvidenceBytes)} / 40 MB</p>}
            {uploadStep && <p role="status" data-testid="status-market-feedback-uploading" className="flex items-center gap-1.5 text-[11px] text-primary"><Loader2 className="h-3.5 w-3.5 animate-spin" />Uploading evidence {uploadStep.current} of {uploadStep.total}…</p>}
          </section>

          {submitError && <p role="alert" data-testid="status-market-feedback-error" className="rounded border border-destructive/40 bg-destructive/10 p-2 text-[12px]">{submitError}</p>}
          <DialogFooter>
            <button type="button" onClick={onClose} disabled={submitting} className="rounded border border-border px-3 py-2 text-[12px] hover:bg-accent disabled:opacity-50">Cancel</button>
            <button type="submit" data-testid="button-submit-market-feedback" disabled={submitting || hasInvalidValue || !Object.keys(changedValues).length || rationale.trim().length < 3} className="inline-flex items-center gap-1.5 rounded bg-primary px-3 py-2 text-[12px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50">
              {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}{submitting ? (uploadStep ? "Uploading…" : "Submitting…") : evidence.length ? "Upload evidence and send" : "Send for review"}
            </button>
          </DialogFooter>
        </form>}
      </DialogContent>
    </Dialog>
  );
}
