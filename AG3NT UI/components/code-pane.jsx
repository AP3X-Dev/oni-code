// Code pane — shows the real files loaded from AG3NT UI/projects/<project>.
const langForPath = (path) => {
  const ext = (path.split(".").pop() || "").toLowerCase();
  return {
    html: "HTML",
    css: "CSS",
    js: "JavaScript",
    json: "JSON",
    md: "Markdown",
  }[ext] || "Text";
};

const iconColorForPath = (path) => {
  const ext = (path.split(".").pop() || "").toLowerCase();
  return {
    html: "text-orange-400",
    css: "text-fuchsia-400",
    js: "text-yellow-300",
    json: "text-amber-400",
    md: "text-zinc-400",
  }[ext] || "text-zinc-400";
};

const renderLine = (line) => {
  const parts = [];
  const re = /(\".*?\"|'.*?'|`.*?`)|(\b(?:const|let|var|function|return|if|else|for|while|class|new|import|export|from|async|await|true|false|null|undefined|document|window)\b)|(\b\d[\d.,]*%?\b)|(\/\/.*$|\/\*.*?\*\/|<!--.*?-->)|(<\/?[A-Za-z][\w-]*)/g;
  let last = 0;
  let m;
  let key = 0;
  while ((m = re.exec(line)) !== null) {
    if (m.index > last) parts.push(<span key={key++}>{line.slice(last, m.index)}</span>);
    if (m[1]) parts.push(<span key={key++} className="text-amber-300">{m[1]}</span>);
    else if (m[2]) parts.push(<span key={key++} className="text-fuchsia-400">{m[2]}</span>);
    else if (m[3]) parts.push(<span key={key++} className="text-emerald-300">{m[3]}</span>);
    else if (m[4]) parts.push(<span key={key++} className="text-zinc-500 italic">{m[4]}</span>);
    else if (m[5]) parts.push(<span key={key++} className="text-sky-400">{m[5]}</span>);
    last = m.index + m[0].length;
  }
  if (last < line.length) parts.push(<span key={key++}>{line.slice(last)}</span>);
  return parts;
};

const EventLog = ({ events }) => (
  <div className="h-full overflow-y-auto nice-scroll p-4 font-mono text-[12px] leading-5">
    {events.length === 0 ? (
      <div className="text-zinc-500">No agent events yet.</div>
    ) : events.slice(-120).map(ev => (
      <div key={ev.id} className="flex gap-3 border-b border-ink-500/60 py-2">
        <span className="w-28 shrink-0 text-zinc-500">{ev.type}</span>
        <span className="text-zinc-300 whitespace-pre-wrap break-words">{ev.text}</span>
      </div>
    ))}
  </div>
);

const EmptyCodeState = ({ phase, events }) => (
  <div className="h-full flex flex-col">
    <div className="p-5 border-b border-ink-500">
      <div className="flex items-center gap-2 text-zinc-200 text-[13px] font-medium">
        {phase === "streaming" ? <I.Loader size={14} className="text-blue-400 animate-ringSpin" /> : <I.File size={14} className="text-zinc-500" />}
        {phase === "streaming" ? "Waiting for generated files" : "No generated files loaded"}
      </div>
      <div className="text-[12px] text-zinc-500 mt-1">
        AG3NT reads real files from the project directory after Oni finishes the turn.
      </div>
    </div>
    <div className="flex-1 min-h-0">
      <EventLog events={events} />
    </div>
  </div>
);

const CodePane = ({ phase, files = [], events = [] }) => {
  const [active, setActive] = React.useState("");
  React.useEffect(() => {
    if (!files.length) {
      setActive("");
      return;
    }
    setActive(prev => files.some(f => f.path === prev) ? prev : files[0].path);
  }, [files]);
  React.useEffect(() => {
    const recent = [...events].reverse().find(ev => ev.type === "file_update");
    if (!recent || typeof recent.text !== "string") return;
    const path = recent.text.split(" · ")[0];
    if (files.some(f => f.path === path)) setActive(path);
  }, [events.length, files]);

  const activeFile = files.find(f => f.path === active) || files[0];
  const lines = activeFile ? activeFile.content.split(/\r?\n/) : [];

  if (!activeFile) {
    return <EmptyCodeState phase={phase} events={events} />;
  }

  return (
    <div className="h-full flex bg-ink-800">
      <div className="w-60 border-r border-ink-500 flex flex-col shrink-0">
        <div className="h-9 px-3 flex items-center justify-between border-b border-ink-500 shrink-0">
          <div className="text-[10px] uppercase tracking-[0.2em] text-zinc-500 font-mono">Generated Files</div>
          <span className="text-[10px] text-zinc-600 font-mono">
            {phase === "streaming" ? "live" : files.length}
          </span>
        </div>
        <div className="flex-1 overflow-y-auto nice-scroll py-1.5 px-1">
          {files.map(file => (
            <button
              key={file.path}
              onClick={() => setActive(file.path)}
              className={"w-full flex items-center gap-1.5 px-2 py-1 text-[12px] rounded transition-colors " +
                (activeFile.path === file.path ? "bg-ink-500 text-white" : "text-zinc-400 hover:bg-ink-500/60 hover:text-zinc-200")}
            >
              <I.File size={12} className={iconColorForPath(file.path)} />
              <span className="truncate">{file.path}</span>
            </button>
          ))}
        </div>
        <div className="border-t border-ink-500 h-40 shrink-0">
          <EventLog events={events.slice(-12)} />
        </div>
      </div>

      <div className="flex-1 min-w-0 flex flex-col">
        <div className="h-9 border-b border-ink-500 flex items-center px-2 shrink-0 bg-ink-800">
          <div className="flex items-center gap-1.5 bg-ink-700 border border-ink-500 rounded-md px-2.5 py-1">
            <I.File size={11} className={iconColorForPath(activeFile.path)} />
            <span className="text-[11px] text-white">{activeFile.path}</span>
          </div>
          <div className="ml-auto text-[10px] text-zinc-500 font-mono">
            {langForPath(activeFile.path)} · {activeFile.content.length.toLocaleString()} chars
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-auto nice-scroll font-mono text-[12px] leading-[20px]">
          <div className="flex min-w-max">
            <div className="w-12 text-right pr-2 py-3 text-zinc-600 select-none border-r border-ink-500">
              {lines.map((_, i) => <div key={i}>{i + 1}</div>)}
            </div>
            <pre className="flex-1 py-3 px-3 text-zinc-300 whitespace-pre">
              {lines.map((ln, i) => (
                <div key={i} className="min-h-[20px]">{renderLine(ln)}</div>
              ))}
            </pre>
          </div>
        </div>

        <div className="h-7 border-t border-ink-500 px-3 flex items-center text-[10px] text-zinc-500 font-mono shrink-0">
          <span>{activeFile.path}</span>
          <span className="ml-auto flex items-center gap-1">
            {phase === "streaming" ? (
              <><I.Loader size={11} className="text-blue-400 animate-ringSpin" /> Refreshing from local project</>
            ) : (
              <><I.CheckCircle size={11} className="text-emerald-400" /> Loaded from local project</>
            )}
          </span>
        </div>
      </div>
    </div>
  );
};

window.CodePane = CodePane;
