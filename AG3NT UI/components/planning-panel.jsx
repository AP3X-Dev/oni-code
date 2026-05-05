// Full planning panel — used in the Planning tab
const PlanningPanel = ({ steps, events = [], title = "Live Agent Run" }) => {
  const [expanded, setExpanded] = React.useState(new Set());
  const toggle = (id) => {
    setExpanded(prev => {
      const s = new Set(prev);
      s.has(id) ? s.delete(id) : s.add(id);
      return s;
    });
  };

  React.useEffect(() => {
    const running = steps.find(s => s.status === "running");
    if (running) setExpanded(prev => new Set([...prev, running.id]));
  }, [steps]);

  const completed = steps.filter(s => s.status === "completed").length;
  const total = steps.length;
  const pct = total ? (completed / total) * 100 : 0;

  const StatusIcon = ({ status }) => {
    if (status === "completed") return <I.CheckCircle size={16} className="text-emerald-400" />;
    if (status === "running") return <I.Loader size={16} className="text-blue-400 animate-ringSpin" />;
    if (status === "error") return <I.X size={16} className="text-accent" />;
    return <span className="w-3.5 h-3.5 rounded-full border border-ink-300 inline-block" />;
  };

  const statusColor = (s) =>
    s === "completed" ? "text-emerald-400"
    : s === "running" ? "text-blue-400"
    : s === "error" ? "text-accent"
    : "text-zinc-500";

  return (
    <div className="h-full flex flex-col">
      {/* Header */}
      <div className="flex items-center justify-between mb-5 shrink-0">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-accent/10 flex items-center justify-center border border-accent/20">
            <I.Brain size={18} className="text-accent" />
          </div>
          <div>
            <h2 className="text-[15px] font-semibold text-white tracking-tight">{title}</h2>
            <div className="text-[11px] text-zinc-500 font-mono mt-0.5">Oni HTTP/SSE · Codex local</div>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <div className="text-[11px] text-zinc-500 font-mono">
            {completed}/{total} steps · {Math.round(pct)}%
          </div>
          <div className="w-40 h-1.5 rounded-full bg-ink-500 overflow-hidden">
            <div
              className="h-full bg-gradient-to-r from-accent via-rose-400 to-amber-300 transition-all duration-500"
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
      </div>

      {/* Steps */}
      <div className="flex-1 min-h-0 overflow-y-auto nice-scroll pr-1">
        <div className="space-y-2.5">
          {steps.map((step, i) => {
            const isOpen = expanded.has(step.id);
            return (
              <div key={step.id} className="relative">
                {i < steps.length - 1 && (
                  <div className="absolute left-[26px] top-12 w-px h-[calc(100%-32px)] bg-ink-500" />
                )}
                <div
                  data-step-id={step.id}
                  data-step-status={step.status}
                  data-step-progress={step.progress ?? ""}
                  className={"bg-ink-700 rounded-xl border overflow-hidden transition-all " +
                  (step.status === "running" ? "border-blue-500/40 shadow-[0_0_0_1px_rgba(59,130,246,0.15)]"
                  : step.status === "completed" ? "border-emerald-500/20"
                  : "border-ink-500")}
                >
                  <button
                    onClick={() => toggle(step.id)}
                    className="w-full p-3.5 flex items-start gap-3 hover:bg-ink-600 transition-colors text-left"
                  >
                    <div className="mt-0.5"><StatusIcon status={step.status} /></div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <h3 className={`text-[13px] font-medium ${statusColor(step.status)}`}>{step.title}</h3>
                        {step.estimatedTime && (
                          <span className="text-[10px] text-zinc-500 font-mono border border-ink-300 rounded px-1.5 py-0.5">{step.estimatedTime}</span>
                        )}
                      </div>
                      <p className="text-[12px] text-zinc-500 mt-0.5">{step.description}</p>
                      {step.status === "running" && step.progress != null && (
                        <div className="mt-2.5">
                          <div className="w-full h-1 rounded-full bg-ink-300 overflow-hidden">
                            <div
                              className="h-full bg-gradient-to-r from-blue-400 to-blue-500 transition-all duration-500"
                              style={{ width: `${step.progress}%` }}
                            />
                          </div>
                          <p className="text-[10px] text-zinc-500 mt-1 font-mono">{step.progress}% complete</p>
                        </div>
                      )}
                    </div>
                    <I.ChevronDown size={14} className={`text-zinc-500 mt-1 transition-transform ${isOpen ? "rotate-180" : ""}`} />
                  </button>

                  {isOpen && step.substeps && step.substeps.length > 0 && (
                    <div className="border-t border-ink-500 bg-ink-750 px-4 py-3 space-y-1.5">
                      {step.substeps.map(ss => (
                        <div key={ss.id} className="flex items-start gap-2.5 text-[12px]">
                          <StatusIcon status={ss.status} />
                          <div className="flex-1">
                            <div className={statusColor(ss.status)}>{ss.title}</div>
                            {ss.description && <div className="text-zinc-600 text-[11px]">{ss.description}</div>}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="mt-5 border border-ink-500 rounded-lg overflow-hidden bg-ink-750">
          <div className="h-9 px-3 border-b border-ink-500 flex items-center justify-between">
            <div className="text-[10px] uppercase tracking-[0.2em] text-zinc-500 font-mono">Event Stream</div>
            <div className="text-[10px] text-zinc-600 font-mono">{events.length}</div>
          </div>
          <div className="max-h-64 overflow-y-auto nice-scroll p-3 font-mono text-[12px] leading-5">
            {events.length === 0 ? (
              <div className="text-zinc-500">No events yet.</div>
            ) : events.slice(-100).map(ev => (
              <div key={ev.id} className="grid grid-cols-[112px_1fr] gap-3 border-b border-ink-500/60 py-2 last:border-0">
                <span className="text-zinc-500 truncate">{ev.type}</span>
                <span className="text-zinc-300 whitespace-pre-wrap break-words">{ev.text}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};

window.PlanningPanel = PlanningPanel;
