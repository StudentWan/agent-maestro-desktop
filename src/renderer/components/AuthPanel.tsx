import React, { useState } from "react";
import type { AuthStatus } from "../../shared/types";
import CopyButton from "./CopyButton";

interface Props {
  status: AuthStatus;
  onLogin: () => void;
  onReauthorize: () => void;
}

/**
 * Contextual authentication banner — takes zero space when connected cleanly.
 * Renders only for initial GitHub Device Flow login, active device code entry,
 * or optional Codespace scope re-authorization.
 */
export default function AuthPanel({ status, onLogin, onReauthorize }: Props) {
  const [dismissedScopesBanner, setDismissedScopesBanner] = useState(false);
  const missing = status.missingScopes ?? [];
  const showReauthorize =
    status.authenticated && missing.length > 0 && !dismissedScopesBanner;

  if (status.authenticated && !showReauthorize) {
    return null;
  }

  if (status.authenticated && showReauthorize) {
    return (
      <div className="bg-amber-950/35 border border-amber-500/35 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        {status.userCode ? (
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-xs text-amber-200">
              Enter code on GitHub to authorize Codespace access:
            </span>
            <span className="px-2.5 py-1 rounded bg-slate-950 border border-amber-500/40 font-mono text-sm font-bold tracking-widest text-amber-300">
              {status.userCode}
            </span>
            <CopyButton text={status.userCode} label="Copy code" />
            <span className="text-[11px] text-amber-300/80">
              Waiting for authorization…
            </span>
          </div>
        ) : (
          <>
            <p className="text-xs text-amber-200">
              Codespace auto-bridge needs additional GitHub scope:{" "}
              <code className="font-mono text-amber-100">{missing.join(", ")}</code>
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onReauthorize}
                className="px-3 py-1 bg-amber-600 hover:bg-amber-500 text-white rounded-md text-xs font-medium transition-colors"
              >
                Grant Access
              </button>
              <button
                type="button"
                onClick={() => setDismissedScopesBanner(true)}
                className="px-2 py-1 text-xs text-amber-300/70 hover:text-amber-200 transition-colors"
              >
                Dismiss
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <section className="bg-slate-900 rounded-xl p-5 border border-slate-800">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-slate-100">
            Connect GitHub Copilot
          </h2>
          <p className="text-xs text-slate-400">
            Sign in once to proxy DeepSeek Harness, Codex CLI, and Claude Code
            through your Copilot subscription.
          </p>
        </div>

        {!status.userCode && (
          <button
            type="button"
            onClick={onLogin}
            className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-semibold transition-colors shrink-0"
          >
            Login with GitHub
          </button>
        )}
      </div>

      {status.userCode && (
        <div className="mt-4 p-4 rounded-lg bg-slate-950 border border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <p className="text-xs text-slate-300">
              Enter this device code in the browser window that just opened:
            </p>
            <p className="text-[11px] text-slate-500">
              Waiting for GitHub authorization…
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            <span className="text-xl font-mono font-bold tracking-widest text-amber-300 px-3 py-1 rounded bg-slate-900 border border-slate-700">
              {status.userCode}
            </span>
            <CopyButton text={status.userCode} label="Copy code" />
          </div>
        </div>
      )}

      {status.error && (
        <p role="alert" className="mt-3 text-xs text-rose-400">
          {status.error}
        </p>
      )}
    </section>
  );
}
