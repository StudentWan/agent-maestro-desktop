import React, { useCallback, useState } from "react";

interface Props {
  proxyPort: number;
  proxyRunning: boolean;
  appVersion: string;
}

const api = window.copilotBridge;

export default function StatusBar({ proxyPort, proxyRunning, appVersion }: Props) {
  const [exportStatus, setExportStatus] = useState<string | null>(null);

  const handleQuickExportLogs = useCallback(async () => {
    setExportStatus("Saving...");
    try {
      const result = await api.saveDiagnosticLog();
      if (result?.canceled) {
        setExportStatus(null);
      } else if (result?.error) {
        setExportStatus("Save failed");
        setTimeout(() => setExportStatus(null), 2500);
      } else {
        setExportStatus("Logs saved");
        setTimeout(() => setExportStatus(null), 2000);
      }
    } catch {
      setExportStatus("Save failed");
      setTimeout(() => setExportStatus(null), 2500);
    }
  }, []);

  return (
    <footer className="px-4 py-1.5 bg-slate-900 border-t border-slate-800 flex items-center justify-between gap-3 text-[11px] text-slate-400 shrink-0">
      <div className="flex items-center gap-3 min-w-0 truncate font-mono">
        {proxyRunning ? (
          <>
            <span className="text-slate-500">Routes:</span>
            <span className="text-emerald-300/90">:{proxyPort}/codex/v1</span>
            <span className="text-slate-700">·</span>
            <span className="text-amber-300/90">:{proxyPort}/v1</span>
            <span className="text-slate-700">·</span>
            <span className="text-indigo-300/90">:{proxyPort}/dsh/v1</span>
          </>
        ) : (
          <span className="text-slate-500">Proxy server stopped</span>
        )}
      </div>
      <div className="flex items-center gap-3 shrink-0">
        <button
          type="button"
          onClick={() => void handleQuickExportLogs()}
          className="text-slate-400 hover:text-slate-200 transition-colors"
        >
          {exportStatus ?? "Export logs"}
        </button>
        <span className="text-slate-700">|</span>
        <span className="font-mono text-slate-500">
          {formatVersion(appVersion)}
        </span>
      </div>
    </footer>
  );
}

function formatVersion(version: string): string {
  if (version === "local") return "dev";
  return version.startsWith("v") ? version : `v${version}`;
}
