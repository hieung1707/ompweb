"use client";

import { KeyRound } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Alert } from "@/components/ui/field";
import { toast } from "@/components/ui/toast";

const inputStyle = {
  width: "100%",
  minHeight: 44,
  boxSizing: "border-box",
  padding: "9px 10px",
  border: "1px solid var(--border)",
  borderRadius: "var(--radius-control)",
  background: "var(--bg)",
  color: "var(--text)",
  fontSize: 16,
  fontFamily: "inherit",
} as const;

export function PasswordConfig() {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [succeeded, setSucceeded] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  function update(setValue: (value: string) => void, value: string) {
    setValue(value);
    setError(null);
    setSucceeded(false);
  }

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSucceeded(false);
    if (newPassword !== confirmPassword) {
      setError("New passwords do not match");
      return;
    }
    if (newPassword === currentPassword) {
      setError("New password must be different from the current password");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const response = await fetch("/api/web-auth/password", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword, confirmPassword }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: unknown } | null;
        setError(typeof body?.error === "string" ? body.error : "Could not change the password");
        return;
      }
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setSucceeded(true);
      toast.success("Password changed");
    } catch {
      setError("Could not change the password. Check your connection and try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section aria-labelledby="change-password-title" style={{ width: "100%", maxWidth: 520, minWidth: 0, padding: 14, border: "1px solid var(--border)", borderRadius: "var(--radius-card)", background: "var(--bg-panel)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text)" }}>
        <KeyRound size={16} aria-hidden="true" />
        <h3 id="change-password-title" style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>Change password</h3>
      </div>
      <p style={{ margin: "8px 0 14px", color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5 }}>
        The saved password replaces the original deployment password. Other browsers are signed out; this browser stays signed in. The deployment credential remains available for recovery after an explicit reset.
      </p>
      <form onSubmit={changePassword} style={{ display: "grid", gap: 12 }}>
        <label htmlFor="current-web-password" style={{ display: "grid", gap: 5, color: "var(--text-muted)", fontSize: 12, fontWeight: 600 }}>
          Current password
          <input id="current-web-password" className="ui-focus-ring" type="password" value={currentPassword} onChange={(event) => update(setCurrentPassword, event.target.value)} autoComplete="current-password" required disabled={submitting} aria-invalid={error ? true : undefined} aria-describedby={error ? "change-password-error" : undefined} style={inputStyle} />
        </label>
        <label htmlFor="new-web-password" style={{ display: "grid", gap: 5, color: "var(--text-muted)", fontSize: 12, fontWeight: 600 }}>
          New password
          <input id="new-web-password" className="ui-focus-ring" type="password" value={newPassword} onChange={(event) => update(setNewPassword, event.target.value)} autoComplete="new-password" required disabled={submitting} aria-invalid={error ? true : undefined} aria-describedby={error ? "change-password-error" : undefined} style={inputStyle} />
        </label>
        <label htmlFor="confirm-web-password" style={{ display: "grid", gap: 5, color: "var(--text-muted)", fontSize: 12, fontWeight: 600 }}>
          Confirm new password
          <input id="confirm-web-password" className="ui-focus-ring" type="password" value={confirmPassword} onChange={(event) => update(setConfirmPassword, event.target.value)} autoComplete="new-password" required disabled={submitting} aria-invalid={error ? true : undefined} aria-describedby={error ? "change-password-error" : undefined} style={inputStyle} />
        </label>
        {error && <div id="change-password-error"><Alert variant="error" description={error} /></div>}
        {succeeded && <Alert variant="success" description="Password changed. Other browsers have been signed out." />}
        <button type="submit" className="ui-focus-ring" disabled={submitting} style={{ minHeight: 44, border: 0, borderRadius: "var(--radius-control)", background: "var(--accent-strong)", color: "var(--on-accent)", fontWeight: 600, cursor: submitting ? "wait" : "pointer", opacity: submitting ? 0.7 : 1 }}>
          {submitting ? "Changing password…" : "Change password"}
        </button>
      </form>
    </section>
  );
}
