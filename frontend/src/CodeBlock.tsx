import { useState } from "react";

export function CodeBlock({ code, tone }: { code: string; tone?: "gh" | "out" }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };
  return (
    <div className={`code ${tone ?? ""}`}>
      {tone !== "out" && (
        <button type="button" className="copy" onClick={copy}>
          {copied ? "Copied" : "Copy"}
        </button>
      )}
      <pre>{code}</pre>
    </div>
  );
}
