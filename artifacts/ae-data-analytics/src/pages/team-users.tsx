import { useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  createManagedUser,
  getListManagedUsersQueryKey,
  resetManagedUserPassword,
  setManagedUserActive,
  useListManagedUsers,
} from "@workspace/api-client-react";
import type { ExportUsageItemTable } from "@workspace/api-client-react";
import { ArrowLeft, Loader2, RefreshCw, UserPlus } from "lucide-react";
import { Link } from "wouter";

const TABLES: { key: ExportUsageItemTable; label: string }[] = [
  { key: "summary-fleet", label: "Summary fleet" },
  { key: "registry-entries", label: "Registry entries" },
  { key: "registry-graph", label: "Registry graph detail" },
  { key: "aircraft-utilisation-model", label: "FH/FC by model" },
  { key: "valuation-records", label: "Valuation records" },
  { key: "emissions-records", label: "Emissions records" },
  { key: "orders-records", label: "Orders records" },
  { key: "deliveries-records", label: "Deliveries records" },
];
const errorMessage = (error: unknown) => {
  const value = error as { data?: { error?: unknown }; message?: unknown };
  return typeof value?.data?.error === "string" ? value.data.error :
    typeof value?.message === "string" ? value.message : "The request could not be completed.";
};

export default function TeamUsersPage() {
  const client = useQueryClient();
  const query = useListManagedUsers({ query: { queryKey: getListManagedUsersQueryKey(), staleTime: 0 } });
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const refresh = async () => {
    await client.invalidateQueries({ queryKey: getListManagedUsersQueryKey() });
  };

  const createUser = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await createManagedUser({ username: username.trim(), password });
      setUsername("");
      setPassword("");
      setMessage("Account created. Share the username and password with its owner.");
      await refresh();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const toggleUser = async (name: string, active: boolean) => {
    const action = active ? "Disable" : "Enable";
    if (!window.confirm(`${action} ${name}'s account?${active ? " Their active sessions will be signed out." : ""}`)) return;
    setBusy(true);
    setError("");
    try {
      await setManagedUserActive(name, { active: !active });
      await refresh();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const resetPassword = async (name: string) => {
    const next = window.prompt(`Enter a new password for ${name} (at least 12 characters).`);
    if (next === null) return;
    if (next.length < 12) { setError("Passwords must contain at least 12 characters."); return; }
    setBusy(true);
    setError("");
    try {
      await resetManagedUserPassword(name, { password: next });
      setMessage(`Password changed for ${name}. Their existing sessions were signed out.`);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="min-h-[calc(100dvh-56px)] bg-background p-3 text-foreground sm:p-5">
      <div className="mx-auto max-w-7xl space-y-4">
        <div className="flex flex-wrap items-start gap-3">
          <div className="mr-auto">
            <Link href="/summary" className="mb-2 inline-flex items-center gap-1 text-[12px] text-muted-foreground hover:text-primary">
              <ArrowLeft className="h-3.5 w-3.5" /> Dashboard
            </Link>
            <h1 className="text-xl font-semibold tracking-tight">User accounts and export usage</h1>
            <p className="mt-1 text-sm text-muted-foreground">Each account can export up to 1,000 rows per table each calendar month.</p>
          </div>
          <button type="button" onClick={() => void query.refetch()} disabled={query.isFetching} className="flex h-8 items-center gap-1.5 rounded border border-border px-2 text-xs hover:bg-accent disabled:opacity-50">
            {query.isFetching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Refresh
          </button>
        </div>

        <section className="panel rounded border border-border bg-card p-3">
          <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold"><UserPlus className="h-4 w-4 text-primary" /> Create an account</h2>
          <form onSubmit={(event) => void createUser(event)} className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs text-muted-foreground">
              Username
              <input required minLength={3} maxLength={40} pattern="[A-Za-z0-9._-]+" autoComplete="off" value={username} onChange={(event) => setUsername(event.target.value)} className="h-8 rounded border border-input bg-background px-2 text-foreground" placeholder="e.g. analyst01" />
            </label>
            <label className="flex min-w-52 flex-[2] flex-col gap-1 text-xs text-muted-foreground">
              Temporary password
              <input required minLength={12} maxLength={200} type="password" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} className="h-8 rounded border border-input bg-background px-2 text-foreground" />
            </label>
            <button type="submit" disabled={busy} className="flex h-8 items-center gap-1.5 rounded bg-primary px-3 text-xs font-medium text-primary-foreground disabled:opacity-50">
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <UserPlus className="h-3.5 w-3.5" />} Create user
            </button>
          </form>
          <p className="mt-2 text-[11px] text-muted-foreground">Usernames are case-insensitive. Passwords are stored as salted hashes and cannot be viewed later.</p>
        </section>

        {(error || message) && (
          <div role={error ? "alert" : "status"} className={`rounded border px-3 py-2 text-xs ${error ? "border-destructive/40 bg-destructive/10 text-destructive" : "border-primary/30 bg-primary/10 text-primary"}`}>
            {error || message}
            <button type="button" onClick={() => { setError(""); setMessage(""); }} className="ml-2 underline">Dismiss</button>
          </div>
        )}

        <section className="panel overflow-hidden rounded border border-border bg-card">
          <div className="border-b border-border px-3 py-2 text-xs text-muted-foreground">
            Current month: <strong className="text-foreground">{query.data?.month ?? "—"}</strong>
          </div>
          {query.isError ? (
            <div role="alert" className="p-5 text-sm text-destructive">{errorMessage(query.error)}</div>
          ) : query.isLoading ? (
            <div role="status" className="p-5 text-sm text-muted-foreground">Loading accounts…</div>
          ) : !query.data?.users.length ? (
            <div className="p-5 text-sm text-muted-foreground">No individual accounts have been created yet.</div>
          ) : (
            <div className="thin-scroll overflow-x-auto">
              <table className="w-full min-w-[1350px] text-xs">
                <thead className="bg-muted/40 text-left">
                  <tr>
                    <th className="sticky left-0 bg-card px-3 py-2">Username</th>
                    {TABLES.map((table) => <th key={table.key} className="px-2 py-2 text-right" title={table.label}>{table.label}</th>)}
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {query.data.users.map((user) => (
                    <tr key={user.username} className="border-t border-border/70">
                      <th scope="row" className="sticky left-0 bg-card px-3 py-2 text-left font-medium">{user.username}</th>
                      {TABLES.map((table) => {
                        const item = user.exportUsage.find((usage) => usage.table === table.key);
                        return <td key={table.key} className="px-2 py-2 text-right tabular-nums" title={table.label}>{(item?.used ?? 0).toLocaleString()} / 1,000</td>;
                      })}
                      <td className="px-3 py-2"><span className={user.active ? "text-emerald-400" : "text-muted-foreground"}>{user.active ? "Active" : "Disabled"}</span></td>
                      <td className="px-3 py-2 text-right">
                        <div className="flex justify-end gap-2">
                          <button type="button" disabled={busy} onClick={() => void resetPassword(user.username)} className="text-primary hover:underline disabled:opacity-50">Reset password</button>
                          <button type="button" disabled={busy} onClick={() => void toggleUser(user.username, user.active)} className="text-muted-foreground hover:text-foreground hover:underline disabled:opacity-50">{user.active ? "Disable" : "Enable"}</button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
