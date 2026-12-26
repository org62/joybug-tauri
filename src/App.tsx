import { BrowserRouter as Router, Routes, Route, useNavigate, useLocation, useNavigationType } from "react-router-dom";
import React, { Suspense, useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { SaveChangesDialog } from "@/components/SaveChangesDialog";
import { rawHexFile } from "@/lib/rawHexFile";
import { closeWithPerf } from "@/lib/perf";
import { useTheme } from "next-themes";
import { dispatchToast } from "@/lib/toastDispatcher";
import { toast } from "sonner";
import { isProcessAvailable } from "@/lib/sessionHelpers";
import Header from "@/components/Header";
import { KeybindingContext, useKeybindingContext } from "@/contexts/KeybindingContext";
import { useKeybindings } from "@/hooks/useKeybindings";
import { keyboardEventToChord } from "@/lib/keybindings";
import { appNavHistory } from "@/lib/navHistory";
import { setMouseNavHandler } from "@/lib/mouseNav";
import { CommandPaletteContext, useCommandPaletteContext } from "@/contexts/CommandPaletteContext";
import { useCommandPalette } from "@/hooks/useCommandPalette";
import { CommandPalette } from "@/components/CommandPalette";
import { WelcomeDialog } from "@/components/WelcomeDialog";
import { UpdateDialog } from "@/components/UpdateDialog";
import { useStartupDialogs } from "@/hooks/useStartupDialogs";
import { useStartupAttach } from "@/hooks/useStartupAttach";
import { FileDropProvider } from "@/components/FileDropProvider";
import { PlatformContext } from "@/contexts/PlatformContext";
import { usePlatform, usePlatformInfo } from "@/hooks/usePlatform";
import { imageTerms } from "@/lib/imageTerms";
import { applyZoom, getStoredZoom, nudgeZoom } from "@/lib/uiZoom";
import { useDebugSettings, EVENT_ITEMS } from "@/hooks/useDebugSettings";
import { useSessionRoster } from "@/hooks/useSessionRoster";
import { Home as HomeIcon, Bug, ScrollText, Settings as SettingsIcon, Info, Sun, Moon, Keyboard, Bell, Zap, Plus, Eye, FileSearch, Binary } from "lucide-react";

// Lazy load pages for code splitting
const Home = React.lazy(() => import("@/pages/Home"));
const Debugger = React.lazy(() => import("@/pages/Debugger"));
const SessionDocked = React.lazy(() => import("@/pages/SessionDocked"));
const Logs = React.lazy(() => import("@/pages/Logs"));
const Settings = React.lazy(() => import("@/pages/Settings"));
const About = React.lazy(() => import("@/pages/About"));
const PeReader = React.lazy(() => import("@/pages/PeReader"));
const HexEditor = React.lazy(() => import("@/pages/HexEditor"));

import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import "./App.css";
import RcDockThemeLoader from "./components/RcDockThemeLoader";

// The file outlives the route. Caption and OS requests take the same path;
// don't shut down telemetry until any pending save decision has succeeded.
function WindowCloseGuard() {
  const prompt = React.useSyncExternalStore(rawHexFile.subscribe, rawHexFile.getPrompt);
  useEffect(() => {
    let disposed = false;
    const win = getCurrentWindow();
    const unlisten = win.onCloseRequested(async (event) => {
      event.preventDefault();
      if (!disposed) await rawHexFile.close(() => closeWithPerf(() => win.destroy()));
    });
    return () => {
      disposed = true;
      void unlisten.then((stop) => stop());
    };
  }, []);
  return <SaveChangesDialog prompt={prompt} />;
}

function AppContent() {
  const navigate = useNavigate();
  const location = useLocation();
  const navigationType = useNavigationType();

  // App-wide back/forward history (see lib/navHistory.ts). The router is one
  // of its layers: page changes are recorded as departures and restored via
  // navigate(); the mouse X-buttons and the back/forward chords drive it from
  // here so they work on every page, not just inside a dock host. Native page
  // history is never the fallback (main.tsx keeps it at one entry): an
  // exhausted history is a no-op, never a yank off the page.
  useEffect(() => appNavHistory.setRouter({ navigate: (path) => navigate(path) }), [navigate]);
  useEffect(() => setMouseNavHandler((dir) => {
    if (dir === 'back') appNavHistory.goBack();
    else appNavHistory.goForward();
  }), []);
  // Test hook: the E2E suite attaches to one long-lived app instance, so each
  // spec resets the app-wide history to start from a known-empty trail.
  useEffect(() => {
    const reset = () => appNavHistory.clear();
    window.addEventListener('joybug:reset-nav-history', reset);
    return () => window.removeEventListener('joybug:reset-nav-history', reset);
  }, []);
  // Child (dock host) effects have already run by the time this fires, so the
  // departed host's snapshot is in place. A REPLACE (e.g. the PE reader
  // consuming its ?path= deep link) rewrites the current page, not a move.
  useEffect(() => {
    const path = location.pathname === "/pe" ? "/pe" : location.pathname + location.search;
    if (navigationType === 'REPLACE') appNavHistory.currentPath = path;
    else appNavHistory.setRoute(path);
  }, [location.pathname, location.search, navigationType]);
  const { resolvedTheme, setTheme } = useTheme();
  const { reverseLookup } = useKeybindingContext();
  const { toggle, registerCommands } = useCommandPaletteContext();
  const platform = usePlatform();
  // First-run beta notice and the automatic update prompt, sequenced so they
  // never stack on top of each other.
  const { welcome, dismissWelcome, update, dismissUpdate } =
    useStartupDialogs();
  // Launched by Windows as the postmortem debugger: attach to the crashed pid.
  useStartupAttach(navigate);

  // Apply the saved UI scale on startup, and handle zoom hotkeys
  // (Ctrl/Cmd +/-/0) — persisted via uiZoom so the choice survives restarts.
  useEffect(() => {
    applyZoom(getStoredZoom());
    const onZoomKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.key === "=" || e.key === "+") { e.preventDefault(); nudgeZoom(1); }
      else if (e.key === "-" || e.key === "_") { e.preventDefault(); nudgeZoom(-1); }
      else if (e.key === "0") { e.preventDefault(); nudgeZoom(0); }
    };
    window.addEventListener("keydown", onZoomKey);
    return () => window.removeEventListener("keydown", onZoomKey);
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const chord = keyboardEventToChord(event);
      if (!chord) return;

      const action = reverseLookup.get(chord);
      if (!action) return;

      switch (action) {
        case "palette.open":
          event.preventDefault();
          event.stopPropagation();
          toggle();
          break;
        case "nav.debugger":
          event.preventDefault();
          event.stopPropagation();
          navigate('/debugger');
          break;
        case "nav.logs":
          event.preventDefault();
          event.stopPropagation();
          navigate('/logs');
          break;
        case "assembly.goBack":
          event.preventDefault();
          event.stopPropagation();
          appNavHistory.goBack();
          break;
        case "assembly.goForward":
          event.preventDefault();
          event.stopPropagation();
          appNavHistory.goForward();
          break;
        case "nav.toggleTheme":
          event.preventDefault();
          event.stopPropagation();
          setTheme(resolvedTheme === 'light' ? 'dark' : 'light');
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);

    // Global toast listeners. Routed through the burst-aware dispatcher so rare
    // events show their full message while bursts collapse into a single
    // "N× category" summary (prevents sonner's per-toast reflow from freezing the UI).
    const unlistenInfo = listen<string>("show-toast", (event) => {
      dispatchToast("info", event.payload);
    });
    const unlistenError = listen<string>("show-toast-error", (event) => {
      dispatchToast("error", event.payload);
    });
    // Outcome of a "Create Minidump" action. Listened for here, app-wide, so a
    // result can't be lost to a session page that hasn't mounted its hooks yet,
    // and toasted with sonner directly (not the burst dispatcher above) so a
    // user-initiated result is never folded into a "N× ..." summary by the
    // DLL-load toasts that follow a pause.
    const unlistenMinidump = listen<{ message: string; error: boolean }>("minidump-result", (event) => {
      const { message, error } = event.payload;
      if (error) toast.error(message); else toast.success(message);
    });

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      unlistenInfo.then(f => f());
      unlistenError.then(f => f());
      unlistenMinidump.then(f => f());
    };
  }, [navigate, resolvedTheme, setTheme, reverseLookup, toggle]);

  // Register global commands (navigation + theme + settings)
  const { settings: debugSettings, toggle: toggleDebugSetting } = useDebugSettings();

  // Session entries for the "Open Session" commands. Shared with the header's
  // active-session pill via one module-level store — see lib/sessionRoster.ts.
  const sessionList = useSessionRoster();

  useEffect(() => {
    const isDark = resolvedTheme === 'dark';

    return registerCommands([
      // Navigation
      {
        id: "nav.home",
        label: "Home",
        group: "Navigation",
        icon: <HomeIcon className="size-4" />,
        onSelect: () => navigate("/"),
        keywords: ["home", "start"],
      },
      {
        id: "nav.debugger",
        label: "Debugger",
        group: "Navigation",
        icon: <Bug className="size-4" />,
        keybindingAction: "nav.debugger",
        onSelect: () => navigate("/debugger"),
        keywords: ["debug", "session"],
      },
      {
        id: "nav.pe",
        label: imageTerms(platform.os).viewer,
        group: "Navigation",
        icon: <FileSearch className="size-4" />,
        onSelect: () => navigate("/pe"),
        keywords: ["pe", "elf", "portable executable", "exe", "dll", "so", "headers", "image viewer"],
      },
      {
        id: "nav.hex",
        label: "Hex Editor",
        group: "Navigation",
        icon: <Binary className="size-4" />,
        onSelect: () => navigate("/hex"),
        keywords: ["hex", "binary", "bytes", "file", "offset"],
      },
      {
        id: "nav.logs",
        label: "Logs",
        group: "Navigation",
        icon: <ScrollText className="size-4" />,
        keybindingAction: "nav.logs",
        onSelect: () => navigate("/logs"),
        keywords: ["log", "output"],
      },
      {
        id: "nav.settings",
        label: "Settings",
        group: "Navigation",
        icon: <SettingsIcon className="size-4" />,
        onSelect: () => navigate("/settings"),
        keywords: ["settings", "preferences", "config"],
      },
      {
        id: "nav.settings.keybindings",
        label: "Keyboard Shortcuts",
        group: "Settings",
        icon: <Keyboard className="size-4" />,
        onSelect: () => navigate("/settings?tab=keybindings"),
        keywords: ["keybindings", "shortcuts", "keys", "hotkeys", "bindings"],
      },
      {
        id: "nav.settings.events",
        label: "Events and Exceptions",
        group: "Settings",
        icon: <Bell className="size-4" />,
        onSelect: () => navigate("/settings?tab=events"),
        keywords: ["events", "exceptions", "debug", "settings"],
      },
      {
        id: "nav.about",
        label: "About",
        group: "Navigation",
        icon: <Info className="size-4" />,
        onSelect: () => navigate("/about"),
        keywords: ["about", "version", "info"],
      },
      // Theme
      {
        id: "theme.toggle",
        label: isDark ? "Switch to Light Mode" : "Switch to Dark Mode",
        group: "Theme",
        icon: isDark ? <Sun className="size-4" /> : <Moon className="size-4" />,
        keybindingAction: "nav.toggleTheme",
        onSelect: () => setTheme(isDark ? "light" : "dark"),
        keepOpen: true,
        keywords: ["theme", "dark", "light", "mode"],
      },
      // Events & Exceptions toggles
      ...EVENT_ITEMS.map((item) => ({
        id: item.id,
        label: `Stop on ${item.label}: ${debugSettings[item.key] ? "ON" : "OFF"}`,
        group: "Events & Exceptions",
        icon: <Zap className="size-4" />,
        onSelect: () => toggleDebugSetting(item.key),
        keepOpen: true,
        keywords: item.keywords,
      })),
      // Session management
      {
        id: "session.new",
        label: "New Debug Session",
        group: "Sessions",
        icon: <Plus className="size-4" />,
        onSelect: () => navigate("/debugger"),
        keywords: ["new", "create", "session", "debug", "launch"],
      },
      // Dynamic session entries
      ...sessionList.map((s) => ({
        id: `session.open.${s.id}`,
        label: s.name,
        group: "Sessions",
        icon: <Eye className="size-4" />,
        onSelect: () => {
          if (isProcessAvailable(s.status)) {
            navigate(`/session/${s.id}`);
          } else {
            navigate("/debugger");
          }
        },
        shortcutLabel: typeof s.status === "string" ? s.status : "Error",
        keywords: ["session", "open", "switch", s.name.toLowerCase()],
      })),
    ]);
  }, [navigate, resolvedTheme, setTheme, registerCommands, debugSettings, toggleDebugSetting, sessionList, platform.os]);

  return (
    <div className="h-screen flex flex-col overflow-hidden bg-gray-50 dark:bg-neutral-900">
      <RcDockThemeLoader />
      <Header />
      <CommandPalette />
      <WindowCloseGuard />
      {welcome && <WelcomeDialog state={welcome} onDismissed={dismissWelcome} />}
      <UpdateDialog info={update} onClose={dismissUpdate} />
      <FileDropProvider>
        <main className="flex-1 min-h-0 overflow-hidden">
          <Suspense fallback={
            <div className="flex justify-center items-center h-64">
              <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-gray-900 dark:border-gray-100"></div>
            </div>
          }>
            <Routes>
              <Route path="/" element={<Home />} />
              <Route path="/debugger" element={<Debugger />} />
              <Route path="/pe" element={<PeReader />} />
              <Route path="/hex" element={<HexEditor />} />
              <Route path="/session/:sessionId" element={<SessionDocked />} />
              <Route path="/logs" element={<Logs />} />
              <Route path="/settings" element={<Settings />} />
              <Route path="/about" element={<About />} />
            </Routes>
          </Suspense>
        </main>
      </FileDropProvider>
      <Toaster visibleToasts={8} />
    </div>
  );
}

function KeybindingProvider({ children }: { children: React.ReactNode }) {
  const keybindingData = useKeybindings();
  return (
    <KeybindingContext.Provider value={keybindingData}>
      {children}
    </KeybindingContext.Provider>
  );
}

/**
 * Resolves the host platform before any route renders, so pages gate their
 * Windows-only surfaces (sandbox/ETW modes, Handles tab, JIT setting) on the
 * real answer rather than flashing them and hiding them a frame later.
 */
function PlatformProvider({ children }: { children: React.ReactNode }) {
  const info = usePlatformInfo();
  if (!info) return null;
  return (
    <PlatformContext.Provider value={info}>
      {children}
    </PlatformContext.Provider>
  );
}

function CommandPaletteProvider({ children }: { children: React.ReactNode }) {
  const commandPaletteData = useCommandPalette();
  return (
    <CommandPaletteContext.Provider value={commandPaletteData}>
      {children}
    </CommandPaletteContext.Provider>
  );
}

function App() {
  return (
    <Router>
      <KeybindingProvider>
        <CommandPaletteProvider>
          {/* Single tooltip provider so per-symbol tooltips (TruncatedSymbol
              in virtualized rows) don't each mount their own. */}
          <TooltipProvider delayDuration={300}>
            <PlatformProvider>
              <AppContent />
            </PlatformProvider>
          </TooltipProvider>
        </CommandPaletteProvider>
      </KeybindingProvider>
    </Router>
  );
}

export default App;
