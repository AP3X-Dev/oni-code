// Preview pane — browser-frame placeholder, plus several fill states
const BASE_PREVIEW_SANDBOX = "allow-scripts allow-forms allow-modals allow-popups";
const TRUSTED_PREVIEW_SANDBOX = `${BASE_PREVIEW_SANDBOX} allow-same-origin`;

const previewSandboxAttribute = (trustedSameOrigin) =>
  trustedSameOrigin ? TRUSTED_PREVIEW_SANDBOX : BASE_PREVIEW_SANDBOX;

const BrowserChrome = ({ url, children, onRefresh, loading, trustedSameOrigin }) => (
  <div className="flex flex-col h-full">
    <div className="h-9 bg-ink-700 border-b border-ink-500 flex items-center px-3 gap-3 shrink-0">
      <div className="flex gap-1.5">
        <span className="w-2.5 h-2.5 rounded-full bg-[#ff5f57]"></span>
        <span className="w-2.5 h-2.5 rounded-full bg-[#febc2e]"></span>
        <span className="w-2.5 h-2.5 rounded-full bg-[#28c840]"></span>
      </div>
      <div className="flex items-center gap-1">
        <button className="w-6 h-6 rounded-md hover:bg-ink-500 text-zinc-500 hover:text-zinc-300 flex items-center justify-center"><I.ArrowLeft size={13} /></button>
        <button className="w-6 h-6 rounded-md hover:bg-ink-500 text-zinc-500 hover:text-zinc-300 flex items-center justify-center"><I.ArrowRight size={13} /></button>
        <button onClick={onRefresh} className="w-6 h-6 rounded-md hover:bg-ink-500 text-zinc-500 hover:text-zinc-300 flex items-center justify-center">
          <I.Refresh size={12} className={loading ? "animate-ringSpin" : ""} />
        </button>
      </div>
      <div className="flex-1 h-6 rounded-md bg-ink-800 border border-ink-500 px-2 flex items-center gap-2 max-w-[520px] mx-auto">
        <I.Lock size={11} className="text-emerald-500" />
        <span className="text-[11px] text-zinc-400 font-mono truncate">{url}</span>
      </div>
      <div className="flex items-center gap-1.5">
        <span
          data-testid="preview-sandbox-mode"
          data-trusted={trustedSameOrigin ? "true" : "false"}
          title={trustedSameOrigin
            ? "Same-origin allowed: generated app can read this page (localStorage, cookies). Use only with apps you trust."
            : "Sandboxed: scripts run in an isolated origin. Generated app cannot read this page."}
          className={"text-[10px] px-1.5 py-0.5 rounded font-mono border " +
            (trustedSameOrigin
              ? "border-amber-500/50 text-amber-300 bg-amber-500/10"
              : "border-emerald-500/40 text-emerald-300 bg-emerald-500/10")}
        >
          {trustedSameOrigin ? "trusted" : "sandboxed"}
        </span>
        <button className="text-[10px] text-zinc-500 hover:text-zinc-300 px-2 py-1 rounded font-mono">Desktop</button>
        <button className="text-[10px] text-zinc-600 hover:text-zinc-300 px-2 py-1 rounded font-mono">Tablet</button>
        <button className="text-[10px] text-zinc-600 hover:text-zinc-300 px-2 py-1 rounded font-mono">Mobile</button>
      </div>
    </div>
    <div className="flex-1 min-h-0 bg-white relative overflow-hidden">{children}</div>
  </div>
);

const EmptyPreview = ({ label = "Preview will appear here", detail = "Send a prompt to begin building" }) => (
  <div className="h-full flex items-center justify-center bg-gradient-to-br from-zinc-50 to-zinc-100 text-zinc-400">
    <div className="text-center">
      <div className="w-12 h-12 rounded-xl bg-white border border-zinc-200 mx-auto flex items-center justify-center mb-3">
        <I.Eye size={20} className="text-zinc-400" />
      </div>
      <div className="text-[13px] text-zinc-500 font-medium">{label}</div>
      <div className="text-[11px] text-zinc-400 mt-1">{detail}</div>
    </div>
  </div>
);

const StreamingPreview = ({ progress, events, runMode }) => {
  const isPhaseWorkerMode = ["phase_workers", "planner", "implementer", "reviewer", "tester"].includes(runMode);
  return (
  <div className="absolute inset-0 bg-zinc-950 text-zinc-200 flex flex-col">
    <div className="h-12 border-b border-zinc-800 px-5 flex items-center gap-3">
      <I.Loader size={12} className="text-accent animate-ringSpin" />
      <div className="text-[12px] text-zinc-300 font-mono">
        {runMode === "agent" ? "Running local Oni agent" : isPhaseWorkerMode ? "Running Oni phase workers" : "Running local Oni build"}
      </div>
      <div className="ml-auto h-1 w-32 rounded-full bg-zinc-800 overflow-hidden">
        <div className="h-full bg-accent transition-all" style={{ width: `${progress}%` }}></div>
      </div>
    </div>
    <div className="flex-1 min-h-0 overflow-y-auto nice-scroll p-5 font-mono text-[12px] leading-5">
      {events.length === 0 ? (
        <div className="text-zinc-500">Waiting for agent events…</div>
      ) : events.slice(-80).map(ev => (
        <div key={ev.id} className="flex gap-3 border-b border-zinc-900 py-2">
          <span className="w-28 shrink-0 text-zinc-500">{ev.type}</span>
          <span className="text-zinc-300 whitespace-pre-wrap break-words">{ev.text}</span>
        </div>
      ))}
    </div>
  </div>
  );
};

const PreviewPane = ({ phase, projectName, projectId, previewProgress, previewUrl, onRefresh, events = [], runMode, trustedSameOrigin = false }) => {
  const url = previewUrl || (projectId ? `local://${projectId}/index.html` : "about:blank");
  return (
    <BrowserChrome url={url} onRefresh={onRefresh} loading={phase === "streaming"} trustedSameOrigin={trustedSameOrigin}>
      {phase === "idle" && <EmptyPreview />}
      {phase === "streaming" && <StreamingPreview progress={previewProgress} events={events} runMode={runMode} />}
      {phase === "loading" && <EmptyPreview label="Loading generated files" detail="Refreshing the local project artifact" />}
      {phase === "empty" && <EmptyPreview label="No index.html generated" detail="Open the Code tab to inspect the run output" />}
      {phase === "error" && <EmptyPreview label="Build failed" detail="Open Planning to inspect the error stream" />}
      {phase === "ready" && previewUrl && (
        <iframe
          key={`${previewUrl}|${trustedSameOrigin ? "trusted" : "sandboxed"}`}
          src={previewUrl}
          title={projectName || "Generated app"}
          className="w-full h-full border-0 bg-white"
          sandbox={previewSandboxAttribute(trustedSameOrigin)}
          data-trusted={trustedSameOrigin ? "true" : "false"}
        />
      )}
    </BrowserChrome>
  );
};

window.PreviewPane = PreviewPane;
window.__AG3NT_PREVIEW_SANDBOX__ = {
  base: BASE_PREVIEW_SANDBOX,
  trusted: TRUSTED_PREVIEW_SANDBOX,
};
