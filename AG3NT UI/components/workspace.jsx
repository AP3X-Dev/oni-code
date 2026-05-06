// Workspace shell: header, sidebar (Chat), main pane with tabs (Preview / Code / Planning)
const statusLabel = (status) => {
  if (status === "streaming") return "streaming";
  if (status === "connecting") return "connecting";
  if (status === "connected") return "connected";
  if (status === "error") return "error";
  if (status === "aborted") return "aborted";
  return "local";
};

const Header = ({ projectName, onSettings, connectionStatus, sessionId, onAbort, previewUrl }) => (
  <header className="h-14 bg-ink-800 border-b border-ink-500 flex items-center justify-between px-5 shrink-0">
    <div className="flex items-center gap-5">
      {/* Orb mini */}
      <div className="flex items-center gap-2.5">
        <div className="relative w-8 h-8 flex items-center justify-center">
          <svg viewBox="0 0 100 100" className="absolute inset-0 w-full h-full">
            <polygon points="50,8 92,90 8,90" fill="#0a0a0a" stroke="rgba(255,255,255,0.18)" strokeWidth="0.6"/>
          </svg>
          <div className="relative w-3 h-3 rounded-full mt-1 orb-eye"></div>
        </div>
        <div className="ap3x text-[18px] tracking-tight">AP3<span className="x">X</span></div>
      </div>
      <div className="flex items-center gap-1.5 text-[11px] text-zinc-500 font-mono">
        <span>Personal</span>
        <span className="text-ink-300">/</span>
        <span className="text-zinc-300">{projectName || "The Orb"}</span>
      </div>
    </div>
    <div className="flex items-center gap-2">
      <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-ink-700 border border-ink-500 text-[11px] text-zinc-400 font-mono">
        <span className={"w-1.5 h-1.5 rounded-full " + (connectionStatus === "error" ? "bg-red-500" : connectionStatus === "streaming" || connectionStatus === "connecting" ? "bg-blue-400 live-dot" : "bg-emerald-500")}></span>
        {statusLabel(connectionStatus)}
      </div>
      {sessionId && (
        <div className="hidden lg:block max-w-[150px] truncate text-[10px] text-zinc-600 font-mono">
          {sessionId}
        </div>
      )}
      {(connectionStatus === "streaming" || connectionStatus === "connecting") && (
        <button onClick={onAbort} className="h-8 px-3 text-[12px] text-red-300 hover:text-white hover:bg-red-500/20 rounded-md flex items-center gap-1.5">
          <I.X size={13} /> Abort
        </button>
      )}
      <button onClick={onSettings} className="h-8 px-3 text-[12px] text-zinc-400 hover:text-white hover:bg-ink-500 rounded-md flex items-center gap-1.5">
        <I.Settings size={13} /> Settings
      </button>
      {previewUrl && (
        <a href={previewUrl} target="_blank" rel="noreferrer" className="h-8 px-3 text-[12px] text-zinc-400 hover:text-white hover:bg-ink-500 rounded-md flex items-center gap-1.5">
          <I.Globe size={13} /> Open
        </a>
      )}
      <div className="w-7 h-7 bg-ink-500 rounded-full flex items-center justify-center ml-1 border border-ink-300">
        <I.User size={14} className="text-zinc-400" />
      </div>
    </div>
  </header>
);

const TabBtn = ({ active, onClick, children, badge }) => (
  <button
    onClick={onClick}
    className={"flex items-center gap-2 px-3 py-1.5 text-[12px] rounded-md transition-colors " +
      (active ? "tab-active" : "text-zinc-500 hover:text-white hover:bg-ink-700")}
  >
    {children}
    {badge && <span className="w-1.5 h-1.5 bg-blue-400 rounded-full animate-pulseDot"></span>}
  </button>
);

const hasAgentRunSteps = (steps = []) => steps.some(step => step.estimatedTime === "agent");
const hasPhaseWorkerSteps = (steps = []) => steps.some(step => step.estimatedTime === "worker");
const isPhaseWorkerMode = (runMode) => ["phase_workers", "planner", "implementer", "reviewer", "tester"].includes(runMode);

const compactPlanningTitle = (steps = []) => (
  hasPhaseWorkerSteps(steps) ? "AG3NT phase workers" : hasAgentRunSteps(steps) ? "AG3NT is running" : "AG3NT is planning"
);

const planningPanelTitle = (runMode, steps = []) => {
  if (hasPhaseWorkerSteps(steps) || isPhaseWorkerMode(runMode)) return "Phase Workers";
  if (hasAgentRunSteps(steps)) return "Agent Run";
  if (runMode === "planning") return "Planning Stage";
  if (runMode === "updating") return "Update Stage";
  if (runMode === "building") return "Implementation Stage";
  return "Spec-Driven Run";
};

const Workspace = ({
  projectName,
  messages, isStreaming, chatInput, setChatInput, onSend,
  showCompactPlanning, planningSteps,
  activeTab, setActiveTab,
  isPlanning,
  previewPhase, previewProgress, onRefreshPreview,
  previewUrl,
  projectId,
  projectFiles,
  runEvents,
  sidebarWidth, onResizeStart,
  onSettings,
  connectionStatus,
  sessionId,
  onAbort,
  onNewThread,
  runMode,
  trustedPreview = false,
}) => (
  <div className="h-screen w-full bg-black text-zinc-200 flex flex-col overflow-hidden" data-screen-label="Workspace">
    <Header
      projectName={projectName}
      onSettings={onSettings}
      connectionStatus={connectionStatus}
      sessionId={sessionId}
      onAbort={onAbort}
      previewUrl={previewUrl}
    />

    <div className="flex flex-col lg:flex-row flex-1 overflow-hidden p-3 gap-3 min-h-0">
      {/* Chat sidebar — full width with capped height on narrow viewports, resizable column on lg+ */}
      <div
        style={{ "--ag3nt-sidebar-w": `${sidebarWidth}px` }}
        className="relative w-full lg:w-[var(--ag3nt-sidebar-w)] lg:shrink-0 h-[42vh] lg:h-full min-h-0"
        data-testid="ag3nt-sidebar"
      >
        <ChatPanel
          messages={messages}
          isStreaming={isStreaming}
          chatInput={chatInput}
          setChatInput={setChatInput}
          onSend={onSend}
          showCompactPlanning={showCompactPlanning}
          planningSteps={planningSteps}
          onOpenPlanningTab={() => setActiveTab("planning")}
          connectionStatus={connectionStatus}
          onNewThread={onNewThread}
          compactTitle={compactPlanningTitle(planningSteps)}
        />
        <div
          onMouseDown={onResizeStart}
          className="hidden lg:block absolute top-0 -right-1.5 w-1.5 h-full cursor-col-resize hover:bg-accent/50 rounded transition-colors"
          aria-label="Resize sidebar"
          role="separator"
          aria-orientation="vertical"
        />
      </div>

      {/* Main pane */}
      <main className="flex-1 min-w-0 flex flex-col bg-ink-800 rounded-xl overflow-hidden shadow-panel">
        <div className="h-11 border-b border-ink-500 flex items-center px-3 shrink-0">
          <div className="flex items-center gap-1">
            <TabBtn active={activeTab === "preview"} onClick={() => setActiveTab("preview")}>
              <I.Eye size={13} /> Preview
            </TabBtn>
            <TabBtn active={activeTab === "code"} onClick={() => setActiveTab("code")}>
              <I.Code size={13} /> Code
            </TabBtn>
            <TabBtn active={activeTab === "planning"} onClick={() => setActiveTab("planning")} badge={isPlanning}>
              <I.Brain size={13} /> Planning
            </TabBtn>
          </div>
          <div className="ml-auto flex items-center gap-2 text-[10px] text-zinc-500 font-mono">
            {previewPhase === "streaming" && (
              <span className="flex items-center gap-1.5">
                <I.Loader size={11} className="animate-ringSpin text-blue-400" /> {runMode === "agent" ? "running…" : isPhaseWorkerMode(runMode) ? "phase workers…" : "building…"}
              </span>
            )}
            {previewPhase === "ready" && (
              <span className="flex items-center gap-1.5 text-emerald-400">
                <I.CheckCircle size={11} /> ready
              </span>
            )}
          </div>
        </div>

        <div className="flex-1 min-h-0">
          {activeTab === "preview" && (
            <PreviewPane
              phase={previewPhase}
              previewProgress={previewProgress}
              projectName={projectName}
              projectId={projectId}
              previewUrl={previewUrl}
              onRefresh={onRefreshPreview}
              events={runEvents}
              runMode={runMode}
              trustedSameOrigin={trustedPreview}
            />
          )}
          {activeTab === "code" && <CodePane phase={previewPhase} files={projectFiles} events={runEvents} />}
          {activeTab === "planning" && (
            <div className="h-full p-5">
              <PlanningPanel
                steps={planningSteps}
                events={runEvents}
                title={planningPanelTitle(runMode, planningSteps)}
              />
            </div>
          )}
        </div>
      </main>
    </div>
  </div>
);

window.Workspace = Workspace;
