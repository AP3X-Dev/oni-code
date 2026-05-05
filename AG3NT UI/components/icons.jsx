// Lucide-style inline SVG icons. Stroke 1.75 for crispness at small sizes.
const Ico = ({ d, size = 16, stroke = 1.75, className = "", children }) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={stroke}
    strokeLinecap="round"
    strokeLinejoin="round"
    width={size}
    height={size}
    className={className}
  >
    {d ? <path d={d} /> : children}
  </svg>
);

const I = {
  ArrowUp: (p) => <Ico {...p}><path d="M12 19V5" /><path d="m5 12 7-7 7 7" /></Ico>,
  Send: (p) => <Ico {...p}><path d="m22 2-7 20-4-9-9-4 20-7Z" /><path d="M22 2 11 13" /></Ico>,
  Settings: (p) => <Ico {...p}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9 1.65 1.65 0 0 0 4.27 7.18l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82 1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></Ico>,
  User: (p) => <Ico {...p}><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></Ico>,
  MessageSquare: (p) => <Ico {...p}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z" /></Ico>,
  Plus: (p) => <Ico {...p}><path d="M12 5v14" /><path d="M5 12h14" /></Ico>,
  Brain: (p) => <Ico {...p}><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" /><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" /><path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4" /></Ico>,
  Check: (p) => <Ico {...p}><path d="M20 6 9 17l-5-5" /></Ico>,
  CheckCircle: (p) => <Ico {...p}><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><path d="m9 11 3 3L22 4" /></Ico>,
  Loader: (p) => <Ico {...p}><path d="M21 12a9 9 0 1 1-6.219-8.56" /></Ico>,
  ChevronDown: (p) => <Ico {...p}><path d="m6 9 6 6 6-6" /></Ico>,
  ChevronRight: (p) => <Ico {...p}><path d="m9 18 6-6-6-6" /></Ico>,
  ChevronLeft: (p) => <Ico {...p}><path d="m15 18-6-6 6-6" /></Ico>,
  ChevronUp: (p) => <Ico {...p}><path d="m18 15-6-6-6 6" /></Ico>,
  Eye: (p) => <Ico {...p}><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" /></Ico>,
  Code: (p) => <Ico {...p}><path d="m16 18 6-6-6-6" /><path d="m8 6-6 6 6 6" /></Ico>,
  Folder: (p) => <Ico {...p}><path d="M20 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2z" /></Ico>,
  FolderOpen: (p) => <Ico {...p}><path d="M6 14l1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></Ico>,
  File: (p) => <Ico {...p}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /></Ico>,
  Sparkles: (p) => <Ico {...p}><path d="M12 3v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6 2.1 2.1M5.6 18.4l2.1-2.1m8.6-8.6 2.1-2.1" /></Ico>,
  Globe: (p) => <Ico {...p}><circle cx="12" cy="12" r="10" /><path d="M2 12h20" /><path d="M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20" /></Ico>,
  Database: (p) => <Ico {...p}><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/></Ico>,
  Layers: (p) => <Ico {...p}><path d="m12 2 10 6-10 6L2 8z"/><path d="m2 14 10 6 10-6"/></Ico>,
  Refresh: (p) => <Ico {...p}><path d="M21 12a9 9 0 0 1-15.5 6.4L3 16"/><path d="M3 12a9 9 0 0 1 15.5-6.4L21 8"/><path d="M21 4v4h-4"/><path d="M3 20v-4h4"/></Ico>,
  ArrowLeft: (p) => <Ico {...p}><path d="M19 12H5" /><path d="m12 19-7-7 7-7" /></Ico>,
  ArrowRight: (p) => <Ico {...p}><path d="M5 12h14" /><path d="m12 5 7 7-7 7" /></Ico>,
  Lock: (p) => <Ico {...p}><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></Ico>,
  Search: (p) => <Ico {...p}><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></Ico>,
  X: (p) => <Ico {...p}><path d="M18 6 6 18" /><path d="m6 6 12 12" /></Ico>,
  Bot: (p) => <Ico {...p}><rect x="3" y="11" width="18" height="10" rx="2"/><circle cx="12" cy="5" r="2"/><path d="M12 7v4"/><path d="M8 16h.01"/><path d="M16 16h.01"/></Ico>,
  Activity: (p) => <Ico {...p}><path d="M22 12h-4l-3 9L9 3l-3 9H2" /></Ico>,
  Zap: (p) => <Ico {...p}><path d="M13 2 3 14h9l-1 8 10-12h-9z" /></Ico>,
  Target: (p) => <Ico {...p}><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/></Ico>,
  GitBranch: (p) => <Ico {...p}><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></Ico>,
  Terminal: (p) => <Ico {...p}><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></Ico>,
  Paperclip: (p) => <Ico {...p}><path d="M21 11.5a4.5 4.5 0 1 1-6.4-6.4l9-9a3 3 0 0 1 4.2 4.2L9.6 19.4a1.5 1.5 0 0 1-2.1-2.1l9.4-9.4"/></Ico>,
};

window.I = I;
