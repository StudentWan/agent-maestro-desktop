import React, { useCallback, useEffect, useRef, useState } from "react";

interface CopyButtonProps {
  text: string;
  label?: string;
  copiedLabel?: string;
  className?: string;
  title?: string;
}

/**
 * Copy button with transient "Copied" visual confirmation.
 */
export default function CopyButton({
  text,
  label = "Copy",
  copiedLabel = "Copied",
  className = "",
  title,
}: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      void navigator.clipboard?.writeText(text).then(() => {
        setCopied(true);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 1500);
      });
    },
    [text],
  );

  return (
    <button
      type="button"
      onClick={handleCopy}
      title={title ?? `Copy ${label.toLowerCase()}`}
      className={`px-2 py-1 rounded text-xs font-medium transition-colors shrink-0 ${
        copied
          ? "bg-emerald-600/30 text-emerald-300 border border-emerald-500/40"
          : "bg-slate-700/80 hover:bg-slate-600 text-slate-200 border border-slate-600/60"
      } ${className}`}
    >
      {copied ? `✓ ${copiedLabel}` : label}
    </button>
  );
}
