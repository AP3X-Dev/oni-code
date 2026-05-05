// Chat panel: header, scrollable thread, compact planning embed, input
const Avatar = ({ type }) => (
  <div className={"w-7 h-7 rounded-full flex items-center justify-center text-[10px] font-semibold flex-shrink-0 " +
    (type === "user"
      ? "bg-accent text-white"
      : "bg-ink-500 text-zinc-300 border border-ink-300")}>
    {type === "user" ? "U" : "AI"}
  </div>
);

const TaskChip = ({ task }) => {
  const Icon = task.status === "completed" ? I.CheckCircle
    : task.status === "running" ? I.Loader
    : task.status === "error" ? I.X
    : I.ChevronRight;
  const color = task.status === "completed" ? "text-emerald-400"
    : task.status === "running" ? "text-blue-400"
    : task.status === "error" ? "text-red-400"
    : "text-zinc-500";
  return (
    <div className="flex items-center gap-2 px-3 py-2 rounded-md bg-ink-700 border border-ink-500">
      <Icon size={13} className={`${color} ${task.status === "running" ? "animate-ringSpin" : ""}`} />
      <span className="text-[12px] text-zinc-300 flex-1 truncate">{task.title}</span>
      {task.status === "running" && task.progress != null && (
        <span className="text-[10px] text-zinc-500 font-mono">{task.progress}%</span>
      )}
    </div>
  );
};

const ChatPanel = ({
  messages,
  isStreaming,
  chatInput,
  setChatInput,
  onSend,
  showCompactPlanning,
  planningSteps,
  onOpenPlanningTab,
  connectionStatus,
  onNewThread,
  compactTitle = "AG3NT is running",
}) => {
  const scrollRef = React.useRef(null);

  React.useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [messages, isStreaming]);

  const formatTime = (d) => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  return (
    <aside className="bg-ink-800 rounded-xl flex flex-col overflow-hidden h-full shadow-panel">
      {/* Header */}
      <div className="px-5 py-3 border-b border-ink-500 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <span className="w-2 h-2 rounded-full bg-emerald-500 live-dot"></span>
          <h2 className="font-medium text-white text-[13px]">Chat</h2>
          <span className="text-[10px] text-zinc-500 font-mono">oni/codex</span>
          {connectionStatus === "error" && <span className="text-[10px] text-red-400 font-mono">offline</span>}
        </div>
        <div className="flex items-center gap-1">
          <button onClick={onNewThread} className="w-7 h-7 hover:bg-ink-500 rounded-md flex items-center justify-center text-zinc-500 hover:text-white transition-colors" title="New thread">
            <I.Plus size={14} />
          </button>
        </div>
      </div>

      {/* Messages */}
      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto nice-scroll px-5 py-4 space-y-5">
        {messages.length === 0 && (
          <div className="h-full min-h-[300px] flex items-center justify-center text-center">
            <div className="text-zinc-500 text-[12px] max-w-[240px]">
              Start a conversation to begin planning your project.
            </div>
          </div>
        )}

        {messages.map((m) => (
          <div key={m.id} className="group">
            <div className={`flex gap-3 ${m.type === "user" ? "flex-row-reverse" : ""}`}>
              <Avatar type={m.type} />
              <div className={`flex-1 min-w-0 ${m.type === "user" ? "text-right" : ""}`}>
                <div className={
                  "inline-block px-3.5 py-2.5 rounded-xl text-[13px] leading-relaxed max-w-full " +
                  (m.type === "user"
                    ? "bg-accent text-white"
                    : "bg-ink-700 text-zinc-200 border border-ink-500")
                }>
                  <div className="whitespace-pre-wrap break-words text-left">{m.content || (m.type === "ai" && isStreaming ? "…" : "")}</div>
                </div>
                <div className="text-[10px] text-zinc-600 mt-1 font-mono">{formatTime(m.timestamp)}</div>
              </div>
            </div>

            {m.tasks && m.tasks.length > 0 && (
              <div className="ml-10 mt-2 space-y-1.5">
                {m.tasks.map((t) => <TaskChip key={t.id} task={t} />)}
              </div>
            )}
          </div>
        ))}

        {isStreaming && (
          <div className="flex gap-3">
            <Avatar type="ai" />
            <div className="bg-ink-700 border border-ink-500 rounded-xl px-3.5 py-3 flex items-center gap-2">
              <span className="w-1.5 h-1.5 bg-zinc-500 rounded-full animate-pulseDot"></span>
              <span className="w-1.5 h-1.5 bg-zinc-500 rounded-full animate-pulseDot" style={{animationDelay:"0.15s"}}></span>
              <span className="w-1.5 h-1.5 bg-zinc-500 rounded-full animate-pulseDot" style={{animationDelay:"0.3s"}}></span>
            </div>
          </div>
        )}
      </div>

      {/* Compact planning */}
      {showCompactPlanning && (
        <div className="shrink-0 px-3 pb-2 pt-1">
          <div className="bg-ink-700 rounded-lg border border-ink-500 p-3">
            <div className="flex items-center gap-2 mb-2.5">
              <I.Brain size={14} className="text-accent" />
              <span className="text-[12px] font-medium text-white">{compactTitle}</span>
              <span className="ml-auto text-[10px] font-mono text-zinc-500">
                {planningSteps.filter(s => s.status === "completed").length}/{planningSteps.length}
              </span>
            </div>
            <div className="space-y-1.5">
              {planningSteps.slice(0, 4).map((s) => {
                const Icon = s.status === "completed" ? I.CheckCircle
                  : s.status === "running" ? I.Loader
                  : I.ChevronRight;
                const color = s.status === "completed" ? "text-emerald-400"
                  : s.status === "running" ? "text-blue-400"
                  : "text-zinc-600";
                return (
                  <div key={s.id} className="flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-ink-500/60 cursor-pointer transition-colors" onClick={onOpenPlanningTab}>
                    <Icon size={12} className={`${color} ${s.status === "running" ? "animate-ringSpin" : ""}`} />
                    <span className={`text-[11px] flex-1 truncate ${s.status === "pending" ? "text-zinc-500" : "text-zinc-200"}`}>{s.title}</span>
                    {s.status === "running" && s.progress != null && (
                      <div className="w-12 h-1 rounded-full bg-ink-300 overflow-hidden">
                        <div className="h-full bg-blue-400 transition-all duration-500" style={{ width: `${s.progress}%` }} />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Input */}
      <div className="shrink-0 p-3">
        <div className="relative bg-ink-700 rounded-xl border border-ink-500 focus-within:border-accent/40 focus-within:shadow-[0_0_0_3px_rgba(255,45,45,0.08)] transition-all">
          <textarea
            value={chatInput}
            onChange={(e) => {
              setChatInput(e.target.value);
              const ta = e.target;
              ta.style.height = "auto";
              ta.style.height = Math.min(ta.scrollHeight, 200) + "px";
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onSend(); }
            }}
            placeholder="Message AG3NT…"
            rows={2}
            className="w-full bg-transparent px-4 py-3 pr-11 text-[13px] text-white placeholder:text-zinc-500 resize-none focus:outline-none leading-6 nice-scroll"
            style={{ minHeight: 64, maxHeight: 200 }}
          />
          <button
            onClick={onSend}
            disabled={!chatInput.trim() || isStreaming}
            className="absolute right-2 bottom-2 w-8 h-8 rounded-lg bg-accent hover:bg-accent-hot disabled:bg-ink-300 disabled:text-zinc-600 text-white flex items-center justify-center transition-colors"
            aria-label="Send"
          >
            <I.ArrowUp size={15} stroke={2.2} />
          </button>
        </div>
        <div className="flex items-center justify-between mt-1.5 px-1">
          <div className="text-[10px] text-zinc-600 font-mono">⏎ to send · ⇧⏎ for newline</div>
          <div className="text-[10px] text-zinc-600 font-mono">{chatInput.length}</div>
        </div>
      </div>
    </aside>
  );
};

window.ChatPanel = ChatPanel;
