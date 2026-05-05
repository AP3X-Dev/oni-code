// Landing screen — black, with grid bg, orb on left of an AP3X wordmark, big prompt
const Landing = ({ value, onChange, onSubmit, logoVariant, connectionStatus }) => {
  const inputRef = React.useRef(null);
  React.useEffect(() => { inputRef.current && inputRef.current.focus(); }, []);

  const Orb = () => (
    <div className="relative w-[68px] h-[68px] flex items-center justify-center">
      {/* Triangle */}
      <svg viewBox="0 0 100 100" className="absolute inset-0 w-full h-full" aria-hidden>
        <defs>
          <linearGradient id="triGrad" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="#1a1a1a"/>
            <stop offset="100%" stopColor="#050505"/>
          </linearGradient>
        </defs>
        <polygon points="50,8 92,90 8,90" fill="url(#triGrad)" stroke="rgba(255,255,255,0.18)" strokeWidth="0.6"/>
      </svg>
      {/* Eye */}
      <div className="relative w-[26px] h-[26px] rounded-full orb-shell flex items-center justify-center mt-3 animate-orbBreath">
        <div className="w-[14px] h-[14px] rounded-full orb-eye"></div>
        <div className="absolute w-[5px] h-[5px] rounded-full bg-white/80 -translate-x-[3px] -translate-y-[3px] mix-blend-screen"></div>
      </div>
    </div>
  );

  return (
    <div className="relative h-screen w-full bg-black text-white flex items-center justify-center overflow-hidden grid-bg" data-screen-label="Landing">
      {/* corner ticks */}
      <div className="absolute top-6 left-6 text-[10px] tracking-[0.2em] text-white/40 font-mono">AG3NT // v0.3 — autonomous dev</div>
      <div className="absolute top-6 right-6 text-[10px] tracking-[0.2em] text-white/40 font-mono flex items-center gap-2">
        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 live-dot"></span>
        SYSTEM ONLINE
      </div>
      <div className="absolute bottom-6 left-6 text-[10px] tracking-[0.2em] text-white/30 font-mono">PERSONAL / THE ORB</div>
      <div className="absolute bottom-6 right-6 text-[10px] tracking-[0.2em] text-white/30 font-mono">oni/codex · {connectionStatus || "local"}</div>

      <div className="relative w-full max-w-[760px] px-8 -mt-10">
        {/* Logo cluster */}
        <div className="flex items-center justify-center gap-4 mb-10">
          {logoVariant !== "wordmark" && <Orb />}
          {logoVariant !== "orb" && (
            <div className="ap3x text-[64px] leading-none select-none">AP3<span className="x">X</span></div>
          )}
        </div>

        <div className="text-center mb-8">
          <div className="text-white/50 text-xs tracking-[0.3em] uppercase">Autonomous Development Ecosystem</div>
          <h1 className="text-white text-[28px] font-medium mt-3 tracking-tight">What would you like to build?</h1>
        </div>

        {/* Prompt input */}
        <div className="relative">
          <div className="absolute -inset-px rounded-2xl bg-gradient-to-r from-accent/40 via-fuchsia-500/20 to-cyan-400/30 opacity-50 blur-md" aria-hidden></div>
          <div className="relative bg-white rounded-2xl flex items-center pr-2 shadow-2xl">
            <input
              ref={inputRef}
              value={value}
              onChange={(e) => onChange(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && value.trim()) onSubmit(); }}
              placeholder="Describe a product, an internal tool, an AI agent…"
              className="flex-1 bg-transparent text-black placeholder:text-zinc-400 px-5 py-4 rounded-2xl focus:outline-none text-[15px]"
            />
            <button
              onClick={onSubmit}
              disabled={!value.trim()}
              className="w-10 h-10 rounded-xl bg-accent hover:bg-accent-hot disabled:bg-zinc-300 disabled:text-zinc-500 text-white flex items-center justify-center transition-colors shadow-glow disabled:shadow-none"
              aria-label="Send"
            >
              <I.ArrowUp size={18} stroke={2.2} />
            </button>
          </div>
        </div>

        {/* suggestion chips */}
        <div className="flex flex-wrap items-center justify-center gap-2 mt-8">
          {[
            "An AI research agent with web search",
            "Internal admin dashboard for a SaaS",
            "Mobile-first task manager + API",
            "RAG over my codebase",
          ].map((s) => (
            <button
              key={s}
              onClick={() => { onChange(s); }}
              className="text-[12px] text-white/70 hover:text-white border border-white/10 hover:border-white/30 rounded-full px-3 py-1.5 bg-white/[0.02] hover:bg-white/[0.05] transition-colors"
            >
              {s}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};

window.Landing = Landing;
