import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getListSavedWorkQueryKey,
  useCreateSavedWork,
  useDeleteSavedWork,
  useListSavedWork,
} from "@workspace/api-client-react";
import { X } from "lucide-react";
import { useLocation } from "wouter";
import { useAssistantController, moduleFromPath } from "@/lib/assistant-controller";

function mutationError(error: unknown, fallback: string) {
  const typed = error as { data?: { error?: unknown } };
  return typeof typed?.data?.error === "string" ? typed.data.error : fallback;
}

export function SavedWorkToolbar() {
  const [location] = useLocation();
  const { live, applyAction } = useAssistantController();
  const module = moduleFromPath(location);
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<{ module: string; id: number } | null>(null);
  const [message, setMessage] = useState("");

  const canShow = !!live?.ready && !!module && live.module === module;
  const queryParams = { module: module ?? "summary" as const };
  const list = useListSavedWork(queryParams, {
    query: { queryKey: getListSavedWorkQueryKey(queryParams), enabled: canShow, staleTime: 0 },
  });
  const create = useCreateSavedWork();
  const remove = useDeleteSavedWork();
  const works = list.data ?? [];
  const selectedId = selected?.module === module ? String(selected.id) : "";
  const selectedWork = works.find((work) => String(work.id) === selectedId);

  const loadWork = async (id: string) => {
    setMessage("");
    if (!id) { setSelected(null); return; }
    const work = works.find((item) => String(item.id) === id);
    if (!work || !module) return;
    const result = await applyAction(module, work.filters);
    if (!result.ok) { setMessage("These saved filters could not be applied."); return; }
    setSelected({ module, id: work.id });
  };

  const saveWork = async () => {
    if (!live || !module || !name.trim()) return;
    setMessage("");
    try {
      const work = await create.mutateAsync({
        data: { module, name: name.trim(), filters: live.filters },
      });
      await queryClient.invalidateQueries({ queryKey: getListSavedWorkQueryKey(queryParams) });
      setSelected({ module, id: work.id });
      setName("");
      setMessage("Saved.");
    } catch (error) {
      setMessage(mutationError(error, "Could not save this work."));
    }
  };

  const deleteWork = async () => {
    if (!selectedWork || !module) return;
    if (!window.confirm(`Delete saved work “${selectedWork.name}”?`)) return;
    setMessage("");
    try {
      await remove.mutateAsync({ id: selectedWork.id });
      await queryClient.invalidateQueries({ queryKey: getListSavedWorkQueryKey(queryParams) });
      setSelected(null);
      setMessage("Deleted.");
    } catch (error) {
      setMessage(mutationError(error, "Could not delete this work."));
    }
  };

  if (!canShow || !module || !live) return null;

  return (
    <section
      aria-label="Your saved work"
      data-testid="saved-work-toolbar"
      className="flex flex-wrap items-center gap-2 border-b border-border bg-sidebar/70 px-3 py-2 text-[12px] print:hidden"
    >
      <label htmlFor="saved-work-select" className="shrink-0 text-muted-foreground">Your saved work:</label>
      <select
        id="saved-work-select"
        data-testid="select-saved-work"
        value={selectedId}
        onChange={(event) => void loadWork(event.target.value)}
        disabled={list.isLoading || list.isError}
        className="h-8 w-[190px] min-w-[150px] rounded-[3px] border border-input bg-card px-2 text-[12px] text-foreground disabled:opacity-60"
      >
        <option value="">
          {list.isLoading ? "Loading saved work…" : works.length ? "— select saved work —" : "— no saved work —"}
        </option>
        {works.map((work) => <option key={work.id} value={work.id}>{work.name}</option>)}
      </select>
      <button
        type="button"
        data-testid="button-delete-saved-work"
        aria-label="Delete selected saved work"
        title={selectedWork ? `Delete ${selectedWork.name}` : "Select saved work to delete"}
        onClick={() => void deleteWork()}
        disabled={!selectedWork || remove.isPending}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[3px] border border-border bg-card text-destructive transition-colors hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-40"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
      <input
        data-testid="input-saved-work-name"
        type="text"
        maxLength={80}
        value={name}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter") void saveWork(); }}
        placeholder="Name your work..."
        aria-label="Name your work"
        className="h-8 w-[180px] min-w-[150px] rounded-[3px] border border-input bg-card px-2 text-[12px] text-foreground placeholder:text-muted-foreground"
      />
      <button
        type="button"
        data-testid="button-save-work"
        onClick={() => void saveWork()}
        disabled={!name.trim() || create.isPending}
        className="h-8 shrink-0 rounded-[3px] bg-[#0878d1] px-3 text-[12px] font-semibold text-white transition-colors hover:bg-[#0969b7] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {create.isPending ? "Saving…" : "Save"}
      </button>
      <span
        role={message && message !== "Saved." && message !== "Deleted." ? "alert" : "status"}
        data-testid="status-saved-work"
        className={`min-w-0 flex-1 text-[11px] ${message && message !== "Saved." && message !== "Deleted." ? "text-destructive" : "text-muted-foreground"}`}
      >
        {message || (list.isError ? "Saved work could not be loaded." : "")}
      </span>
    </section>
  );
}
