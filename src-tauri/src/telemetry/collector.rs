//! The receiving end of the telemetry, as roles of this same executable:
//!
//! ```text
//! joybug-tauri --telemetry-collect 127.0.0.1:4318 [--out <dir>]
//! joybug-tauri --telemetry-summarize <file-or-dir> [--out <file>]
//! ```
//!
//! `--telemetry-collect` is a plain HTTP server: the app POSTs a
//! [`Batch`] to [`RECORDS_PATH`] and the collector appends its lines to
//! `<dir>/<run>.ndjson` — the same file the app's "record to file" switch
//! writes, so `--telemetry-summarize` reads either. It has no TLS and no
//! authentication of its own: bind it to loopback, or put a reverse proxy in
//! front of it.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

mod stack_symbols;
pub(super) use stack_symbols::{image_sha256, pin_stack_image};
use super::anonymize::{ndjson, Batch, HotStack, Line, LocalLine, ModuleLine, RunInfo, SpanLine, ThreadCpuLine, ThreadRole};
use crate::commands::IndexSource;

/// Where batches are POSTed.
pub const RECORDS_PATH: &str = "/v1/records";
const COLLECT_FLAG: &str = "--telemetry-collect";
const SUMMARIZE_FLAG: &str = "--telemetry-summarize";
const OUT_FLAG: &str = "--out";
/// Largest batch accepted. The app flushes every 500 lines, a few hundred KB.
const MAX_BODY_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Debug, PartialEq)]
pub enum Role {
    Collect { addr: String, out: PathBuf },
    Summarize { path: PathBuf, out: Option<PathBuf> },
}

/// The telemetry role the command line asks for, if any. A raw scan, like
/// core's `guest_roles`: the GUI's own arguments fall through.
pub fn role_from_argv(argv: &[String]) -> Option<Role> {
    let value_of = |flag: &str| argv.iter().position(|a| a == flag).and_then(|i| argv.get(i + 1)).cloned();
    if let Some(addr) = value_of(COLLECT_FLAG) {
        let out = value_of(OUT_FLAG).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("telemetry"));
        return Some(Role::Collect { addr, out });
    }
    value_of(SUMMARIZE_FLAG).map(|path| Role::Summarize { path: PathBuf::from(path), out: value_of(OUT_FLAG).map(PathBuf::from) })
}

/// Run a role to completion and exit the process.
pub fn run(role: Role) -> ! {
    let mut console = console();
    let code = match role {
        Role::Collect { addr, out } => match collect(&addr, &out, &mut console) {
            Ok(()) => 0,
            Err(e) => {
                let _ = writeln!(console, "telemetry collector: {e}");
                1
            }
        },
        Role::Summarize { path, out } => match summarize(&path) {
            Ok(report) => {
                let _ = console.write_all(report.as_bytes());
                match out.map(|out| fs::write(&out, &report).map_err(|e| format!("{}: {e}", out.display()))) {
                    Some(Err(e)) => {
                        let _ = writeln!(console, "{e}");
                        1
                    }
                    _ => 0,
                }
            }
            Err(e) => {
                let _ = writeln!(console, "telemetry summary: {e}");
                1
            }
        },
    };
    let _ = console.flush();
    std::process::exit(code)
}

/// Where a role prints. A release build is a GUI-subsystem executable: started
/// from a terminal without redirection it has no stdout, so borrow the
/// terminal's console.
fn console() -> Box<dyn Write> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Console::{AttachConsole, GetStdHandle, ATTACH_PARENT_PROCESS, STD_OUTPUT_HANDLE};
        // SAFETY: plain Win32 calls with no pointers.
        let stdout = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
        if stdout.is_null() || stdout as isize == -1 {
            unsafe { AttachConsole(ATTACH_PARENT_PROCESS) };
            return match OpenOptions::new().write(true).open("CONOUT$") {
                Ok(console) => Box::new(console),
                Err(_) => Box::new(std::io::sink()),
            };
        }
    }
    Box::new(std::io::stdout())
}

/// A run id as the app makes them: it becomes a file name, so nothing else is
/// accepted.
fn is_run_id(run: &str) -> bool {
    (8..=64).contains(&run.len()) && run.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// Append a batch to its run's file, starting the file with the run line.
fn store(out: &Path, batch: &Batch) -> Result<PathBuf, String> {
    if !is_run_id(&batch.run.run) {
        return Err("bad run id".into());
    }
    let path = out.join(format!("{}.ndjson", batch.run.run));
    let text = ndjson((!path.exists()).then_some(&batch.run), &batch.lines).map_err(|e| e.to_string())?;
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .and_then(|mut file| file.write_all(text.as_bytes()))
        .map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(path)
}

fn collect(addr: &str, out: &Path, console: &mut dyn Write) -> Result<(), String> {
    fs::create_dir_all(out).map_err(|e| format!("{}: {e}", out.display()))?;
    let server = tiny_http::Server::http(addr).map_err(|e| format!("cannot listen on {addr}: {e}"))?;
    let _ = writeln!(console, "telemetry collector listening on http://{}{RECORDS_PATH}, writing to {}", server.server_addr(), out.display());
    let _ = console.flush();

    for mut request in server.incoming_requests() {
        let (status, note) = if request.method() != &tiny_http::Method::Post || request.url() != RECORDS_PATH {
            (404, None)
        } else if request.body_length().is_some_and(|len| len as u64 > MAX_BODY_BYTES) {
            (413, None)
        } else {
            let mut body = Vec::new();
            match request.as_reader().take(MAX_BODY_BYTES + 1).read_to_end(&mut body) {
                Ok(_) if body.len() as u64 > MAX_BODY_BYTES => (413, None),
                Ok(_) => match serde_json::from_slice::<Batch>(&body) {
                    Ok(batch) => match store(out, &batch) {
                        Ok(path) => (204, Some(format!("{} lines -> {}", batch.lines.len(), path.display()))),
                        Err(e) => (400, Some(e)),
                    },
                    Err(e) => (400, Some(format!("not a batch: {e}"))),
                },
                Err(e) => (400, Some(format!("read failed: {e}"))),
            }
        };
        if let Some(note) = note {
            let _ = writeln!(console, "{status} {note}");
            let _ = console.flush();
        }
        let _ = request.respond(tiny_http::Response::empty(status));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

/// One recorded run, read back.
#[derive(Default)]
struct Report {
    run: Option<RunInfo>,
    sessions: Vec<String>,
    settings: Vec<super::anonymize::SettingsLine>,
    modules: BTreeMap<u32, ModuleLine>,
    spans: Vec<SpanLine>,
    thread_cpu: Vec<ThreadCpuLine>,
    stacks: Vec<HotStack>,
    // An empty value marks conflicting image headers: don't symbolize either.
    stack_image: Option<String>,
    dropped: u64,
    unreadable: u64,
}

fn read_report(path: &Path) -> std::io::Result<Report> {
    let mut report = Report::default();
    for text in fs::read_to_string(path)?.lines().filter(|l| !l.trim().is_empty()) {
        match serde_json::from_str::<Line>(text) {
            Ok(Line::Run(run)) => report.run = Some(run),
            Ok(Line::Session(s)) => {
                // Sent again whenever the app's destinations change.
                let session = format!("{} ({}, {})", s.s, s.mode, s.arch);
                if !report.sessions.contains(&session) {
                    report.sessions.push(session);
                }
            }
            Ok(Line::Settings(s)) => report.settings.push(s),
            Ok(Line::Module(m)) => {
                report.modules.insert(m.i, m);
            }
            Ok(Line::Span(span)) => report.spans.push(span),
            Ok(Line::ThreadCpu(interval)) => report.thread_cpu.push(interval),
            Ok(Line::Dropped { count, .. }) => report.dropped += count,
            Err(_) => match serde_json::from_str::<LocalLine>(text) {
                Ok(LocalLine::HotStack(stack)) => report.stacks.push(stack),
                Ok(LocalLine::StackImage { sha256 }) => match &mut report.stack_image {
                    Some(old) if *old != sha256 => old.clear(),
                    None => report.stack_image = Some(sha256),
                    _ => {}
                },
                Err(_) => report.unreadable += 1,
            },
        }
    }
    Ok(report)
}

/// Durations of a group of spans (or of one of their attributes).
#[derive(Default)]
struct Stat {
    values: Vec<u64>,
}

impl Stat {
    fn of(values: impl IntoIterator<Item = u64>) -> Self {
        let mut values: Vec<u64> = values.into_iter().collect();
        values.sort_unstable();
        Self { values }
    }
    fn count(&self) -> usize {
        self.values.len()
    }
    fn total(&self) -> u64 {
        self.values.iter().sum()
    }
    fn max(&self) -> u64 {
        self.values.last().copied().unwrap_or(0)
    }
    /// Nearest-rank percentile.
    fn pct(&self, p: usize) -> u64 {
        match self.values.len() {
            0 => 0,
            n => self.values[((n * p).div_ceil(100)).clamp(1, n) - 1],
        }
    }
    fn line(&self) -> String {
        format!("n={:<6} total={:>10} p50={:>9} p95={:>9} max={:>9}", self.count(), ms(self.total()), ms(self.pct(50)), ms(self.pct(95)), ms(self.max()))
    }
}

/// Microseconds as milliseconds.
fn ms(micros: u64) -> String {
    format!("{:.2}ms", micros as f64 / 1000.0)
}

fn named<'a>(spans: &'a [SpanLine], name: &'a str) -> impl Iterator<Item = &'a SpanLine> {
    spans.iter().filter(move |s| s.n == name)
}

fn attr(span: &SpanLine, key: &str) -> u64 {
    span.a.get(key).copied().unwrap_or(0)
}

/// The disassembly view's listing loads: `ui.asm.load.<reason>`, the reason
/// being why the view asked (`AsmLoadReason` in `src/lib/perf.ts`).
const ASM_LOAD_PREFIX: &str = "ui.asm.load.";

/// The requests that wait for the target, not for us.
const WAITING_REQUESTS: [&str; 3] = ["Continue", "Launch", "Attach"];

// A short final window may contain a whole OS accounting tick. Keep its
// measured CPU, but do not amplify that tick into a misleading peak.
const MIN_PEAK_WINDOW_US: u64 = 1_000_000;

#[derive(Default)]
struct CpuTotals {
    cpu_us: u64,
    peak: Option<f64>,
    role: Option<ThreadRole>,
    th: Option<u64>,
}

fn summarize_cpu<'a>(samples: impl Iterator<Item = &'a ThreadCpuLine>, out: &mut String) {
    let mut threads = BTreeMap::<u64, CpuTotals>::new();
    let mut intervals = 0;
    let mut peak_intervals = 0;
    let mut elapsed = 0_u64;
    for sample in samples.filter(|s| s.d > 0) {
        intervals += 1;
        elapsed = elapsed.saturating_add(sample.d);
        let rate_eligible = sample.d >= MIN_PEAK_WINDOW_US;
        if rate_eligible {
            peak_intervals += 1;
        }
        for thread in &sample.threads {
            let row = threads.entry(thread.i).or_default();
            row.cpu_us = row.cpu_us.saturating_add(thread.cpu_us);
            if rate_eligible {
                let rate = 100.0 * thread.cpu_us as f64 / sample.d as f64;
                row.peak = Some(row.peak.unwrap_or_default().max(rate));
            }
            row.role = thread.role.or(row.role);
            row.th = thread.th.or(row.th);
        }
    }
    if intervals == 0 {
        let _ = writeln!(out, "  no CPU sampling coverage");
        return;
    }
    let _ = writeln!(out, "  {intervals} sampled interval(s), {} measured wall time", ms(elapsed));
    let _ = writeln!(out, "  peak = thread CPU / interval wall time; {peak_intervals} interval(s) at least {} long qualify", ms(MIN_PEAK_WINDOW_US));
    if threads.is_empty() {
        let _ = writeln!(out, "  no observed CPU delta for matched threads");
    }
    let mut hottest: Vec<_> = threads.into_iter().collect();
    hottest.sort_by_key(|(id, row)| (std::cmp::Reverse(row.cpu_us), *id));
    for (id, row) in hottest.iter().take(10) {
        let _ = write!(out, "  thread #{id}: {} CPU", ms(row.cpu_us));
        match row.peak {
            Some(rate) => { let _ = write!(out, ", peak {rate:.1}% of one core"); }
            None => { let _ = write!(out, ", peak unavailable"); }
        }
        if let Some(role) = row.role {
            let _ = write!(out, ", role={role:?}");
        }
        if let Some(th) = row.th {
            let _ = write!(out, ", th={th}");
        }
        let _ = writeln!(out);
    }
}

#[derive(Default)]
struct EmulationRun<'a> {
    start: Option<&'a SpanLine>,
    setup: Option<&'a SpanLine>,
    setup_error: Option<&'a SpanLine>,
    preload: Option<&'a SpanLine>,
    hooks: Option<&'a SpanLine>,
    progress: Option<&'a SpanLine>,
    teardown_start: Option<&'a SpanLine>,
    teardown: Option<&'a SpanLine>,
}

/// These are observations, not a reconstruction from elapsed wall time: a
/// missing final checkpoint or teardown may just be a dropped record.
fn summarize_emulation(spans: &[SpanLine], out: &mut String) {
    let mut runs = BTreeMap::<u64, EmulationRun>::new();
    for span in spans.iter().filter(|s| s.n.starts_with("emu.")) {
        let Some(&id) = span.a.get("run") else { continue };
        let slot = match span.n.as_str() {
            "emu.start" => &mut runs.entry(id).or_default().start,
            "emu.setup" => &mut runs.entry(id).or_default().setup,
            "emu.preload" => &mut runs.entry(id).or_default().preload,
            "emu.hooks" => &mut runs.entry(id).or_default().hooks,
            "emu.progress" => &mut runs.entry(id).or_default().progress,
            "emu.teardown_start" => &mut runs.entry(id).or_default().teardown_start,
            "emu.teardown" => &mut runs.entry(id).or_default().teardown,
            "emu.setup_error" => &mut runs.entry(id).or_default().setup_error,
            _ => continue,
        };
        // File order is not event order. The final snapshot wins over any
        // periodic snapshot (including one with the same timestamp).
        let order = |s: &SpanLine| (s.a.get("final") == Some(&1), attr(s, "seq"), s.t);
        if slot.is_none_or(|previous| order(span) > order(previous)) {
            *slot = Some(span);
        }
    }

    if runs.is_empty() { return; }
    let origin = spans.iter().map(|s| s.t).min().unwrap();
    // A server lane handles one request at a time. Only show a response whose
    // recorded span encloses this engine on that same anonymous thread.
    let requests: BTreeMap<_, _> = named(spans, "server.request")
        .filter(|s| s.req == "EmulateInstructions" && s.th != 0 && attr(s, "resp_bytes") != 0)
        .map(|s| ((s.th, s.t), s.t.saturating_add(s.d))).collect();
    out.push_str("\n-- live emulation runs (? = not recorded; times relative to first recorded span)\n");
    let stops = named(spans, "server.request").filter(|s| s.req == "TerminateProcess");
    let mut stops: Vec<_> = stops.map(|s| (s.t, s.d)).collect();
    if !stops.is_empty() {
        stops.sort_unstable();
        let recent = &stops[stops.len().saturating_sub(8)..];
        let _ = write!(out, "  server TerminateProcess requests (last {} of {}; not attributed to runs):", recent.len(), stops.len());
        for &(t, duration) in recent {
            let _ = write!(out, " {}..{}", ms(t - origin), ms((t - origin).saturating_add(duration)));
        }
        out.push('\n');
    }
    for (id, run) in runs {
        let field = |span: Option<&SpanLine>, key: &str| span.and_then(|s| s.a.get(key).copied());
        let number = |value: Option<u64>| value.map_or_else(|| "?".into(), |n| n.to_string());
        let time = |value: Option<u64>| value.map_or_else(|| "?".into(), ms);
        let mode = match field(run.start, "mode") {
            Some(0) => "basic", Some(1) => "trace", Some(2) => "block", Some(3) => "module", Some(4) => "syscall", _ => "?",
        };
        let outcome = match field(run.teardown_start, "outcome") {
            _ if run.setup_error.is_some() => "setup error",
            Some(0) => "returned", Some(1) => "cancelled", Some(2) => "error", _ => "?",
        };
        let p = |key: &str| field(run.progress, key);
        let state = if run.setup_error.is_some() {
            "setup failed"
        } else if run.teardown.is_some() {
            "engine destroyed"
        } else if run.teardown_start.is_some() {
            "incomplete: last observed teardown start"
        } else if p("slices").is_some_and(|s| s > 0) {
            "incomplete: observed native execution"
        } else if run.progress.is_some() {
            "incomplete: counters without observed native execution"
        } else if run.hooks.is_some() {
            "incomplete: last observed hook installation"
        } else if run.preload.is_some() {
            "incomplete: last observed preload"
        } else if run.setup.is_some() {
            "incomplete: last observed setup completion"
        } else {
            "incomplete: last observed run start"
        };
        let events = [run.start, run.setup, run.setup_error, run.preload, run.hooks, run.progress, run.teardown_start, run.teardown];
        let last = events.iter().flatten().map(|s| s.t.saturating_add(s.d)).max();
        let th = events.into_iter().flatten().map(|s| s.th).find(|&t| t != 0);
        let server_end = run.start.zip(th).and_then(|(start, th)| {
            requests.range((th, 0)..=(th, start.t)).next_back().map(|(_, &end)| end)
                .filter(|&end| last.is_some_and(|last| end >= last))
        });
        let exit_at = run.progress.filter(|s| s.a.contains_key("loop_exit")).map(|s| s.t - origin);
        let _ = writeln!(out, "  run #{id} mode={mode} requested_limit={} engine_outcome={outcome} ({state}) th={} start={} loop_exit_at={} teardown_start={} last_seen={} enclosing_server_end={}",
            number(field(run.start, "limit")), number(th), time(run.start.map(|s| s.t - origin)), time(exit_at),
            time(run.teardown_start.map(|s| s.t - origin)), time(last.map(|t| t - origin)), time(server_end.map(|t| t - origin)));
        let checkpoint = match p("final") { Some(1) => "final", Some(0) => "periodic", _ => "?" };
        let _ = write!(out, "    setup={} context={} initial_pages={} preload={} hooks={} checkpoint={checkpoint}",
            time(run.setup.or(run.setup_error).map(|s| s.d)), time(field(run.setup.or(run.setup_error), "context_us")), number(field(run.setup, "pages")),
            time(run.preload.map(|s| s.d)), time(run.hooks.map(|s| s.d)));
        if mode == "trace" || p("trace_rows").is_some() {
            let _ = write!(out, " trace_rows={}", number(p("trace_rows")));
        }
        let exit = match p("loop_exit") {
            Some(0) => "instruction_limit", Some(1) => "time_budget", Some(2) => "stalled",
            Some(3) => "unmapped", Some(4) => "error", Some(5) => "condition", Some(6) => "module_transition",
            Some(7) => "block_end", Some(8) => "syscall", Some(9) => "stopped", Some(10) => "exit_address",
            Some(11) => "import", Some(12) => "returned_to_caller", Some(13) => "cancelled", _ => "?",
        };
        let _ = writeln!(out, " faults={} maps={} pages={} demand_load={} map_time={} map_max={} slices={} completed_slices_time={} loop_exit={exit} teardown_pages={} cleanup={}",
            number(p("faults")), number(p("maps")), number(p("pages")), time(p("page_load_us")), time(p("map_us")),
            time(p("map_max_us")), number(p("slices")), time(p("exec_us")), number(field(run.teardown_start, "pages")), time(run.teardown.map(|s| s.d)));
    }
}

fn summarize_report(name: &str, report: &Report, out: &mut String) {
    let spans = &report.spans;
    let _ = writeln!(out, "== {name}");
    match &report.run {
        Some(run) => {
            let _ = writeln!(out, "run {}  app {}  {} {}  {} cpus", run.run, run.app, run.os, run.arch, run.cpus);
            let build = if run.build.is_empty() { "(not recorded)" } else { run.build.as_str() };
            let ui = named(spans, "ui.instrumentation").map(|s| attr(s, "revision")).max();
            let ui = ui.map_or_else(|| "(not recorded)".to_string(), |rev| rev.to_string());
            let _ = writeln!(
                out,
                "build {build}  instrumentation: app {} (this summarizer {}), ui {ui}",
                run.rev,
                super::anonymize::INSTRUMENTATION
            );
        }
        None => {
            let _ = writeln!(out, "(no run line)");
        }
    }
    let _ = writeln!(out, "sessions: {}", if report.sessions.is_empty() { "-".to_string() } else { report.sessions.join(", ") });
    if let Some(s) = report.settings.last() {
        let _ = writeln!(
            out,
            "settings: skip_symbolization={} naive_disassembly={} symbol_offline={} custom_symbol_path={} capture_exception_context={} lightning_instructions={} ({} change(s) recorded)",
            s.skip_symbolization, s.naive_disassembly, s.symbol_offline, s.custom_symbol_path, s.capture_exception_context, s.lightning_instructions, report.settings.len()
        );
    }
    let _ = writeln!(out, "{} spans, {} modules, {} dropped, {} unreadable line(s)", spans.len(), report.modules.len(), report.dropped, report.unreadable);

    // --- the headline -----------------------------------------------------
    let _ = writeln!(out, "\n-- step latency (step issued -> next frame painted)");
    let steps: Vec<&SpanLine> = named(spans, "ui.step").collect();
    if steps.is_empty() {
        let _ = writeln!(out, "  no steps recorded");
    } else {
        let _ = writeln!(out, "  total            {}", Stat::of(steps.iter().map(|s| s.d)).line());
        for (key, label) in [("event_us", "to pause event  "), ("commit_us", "to view commit  "), ("paint_us", "to paint        ")] {
            let _ = writeln!(out, "  {label} {}", Stat::of(steps.iter().map(|s| attr(s, key))).line());
        }
        let reloads = steps.iter().filter(|s| attr(s, "reloaded") > 0).count();
        let _ = writeln!(out, "  {reloads} of {} steps left the loaded listing and reloaded it", steps.len());
        let _ = writeln!(out, "  of which the target ran: {}", Stat::of(named(spans, "app.target_run").map(|s| s.d)).line());
    }
    summarize_emulation(spans, out);

    let _ = writeln!(out, "\n-- native Joybug process CPU: hottest threads");
    summarize_cpu(report.thread_cpu.iter(), out);
    // A response completed the protocol request; it does not establish that
    // the response was an Ack or that this (let alone every) session stopped.
    let termination = spans.iter()
        .filter(|s| matches!(s.n.as_str(), "server.request" | "client.request")
            && s.req == "TerminateProcess" && attr(s, "resp_bytes") != 0)
        .map(|s| s.t.saturating_add(s.d))
        .max();
    if let Some(end) = termination {
        let _ = writeln!(out, "\n-- native Joybug process CPU after the last recorded termination request completed (TerminateProcess)");
        let _ = writeln!(out, "  whole intervals only; this does not establish that all sessions stopped");
        summarize_cpu(report.thread_cpu.iter().filter(|s| s.t >= end), out);
    }
    if !report.stacks.is_empty() {
        let symbols = stack_symbols::Symbols::for_recording(report.stack_image.as_deref());
        let _ = writeln!(out, "\n-- local hot native thread stacks (leaf -> root; {})", symbols.status);
        let separator = if report.run.as_ref().is_some_and(|r| r.os == "windows" && r.arch == "aarch64") {
            out.push_str("  ~> sampled PC then saved ancestors; intermediate frames may be missing\n");
            " ~> "
        } else { " -> " };
        for stack in &report.stacks {
            let _ = write!(out, "  t={}", stack.t);
            if stack.end > stack.t { let _ = write!(out, "..{}", stack.end); }
            let _ = write!(out, "us thread #{}", stack.i);
            if let Some(end) = termination {
                if stack.t >= end {
                    out.push_str(" (after last termination response)");
                } else if stack.end >= end {
                    out.push_str(" (overlaps last termination response)");
                }
            }
            out.push_str(": ");
            for (depth, frame) in stack.frames.iter().enumerate() {
                if depth != 0 { out.push_str(separator); }
                match frame {
                    Some(rva) => {
                        let _ = write!(out, "Joybug RVA 0x{rva:x}");
                        if let Some((name, offset)) = symbols.nearest(*rva) {
                            let _ = write!(out, " ({name}+0x{offset:x})");
                        }
                    }
                    None => out.push_str("[external/unmapped]"),
                }
            }
            if let Some(error) = &stack.error {
                let _ = write!(out, "[capture failed: {error:?}]");
            } else if stack.frames.is_empty() {
                out.push_str("[no frames]");
            }
            out.push('\n');
        }
    }

    // --- every span -------------------------------------------------------
    let _ = writeln!(out, "\n-- spans by total time");
    let mut groups: BTreeMap<(String, String), Vec<u64>> = BTreeMap::new();
    for span in spans {
        groups.entry((span.n.clone(), span.req.clone())).or_default().push(span.d);
    }
    let mut rows: Vec<(String, Stat)> = groups
        .into_iter()
        .map(|((n, req), values)| (if req.is_empty() { n } else { format!("{n} [{req}]") }, Stat::of(values)))
        .collect();
    rows.sort_by_key(|(_, stat)| std::cmp::Reverse(stat.total()));
    for (label, stat) in &rows {
        let _ = writeln!(out, "  {label:<52} {}", stat.line());
    }

    // --- the suspects -----------------------------------------------------
    let _ = writeln!(out, "\n-- suspects");
    let waits: Vec<&SpanLine> = named(spans, "symbols.wait_for_loading").collect();
    let _ = writeln!(
        out,
        "  blocked waiting for symbols to load: {}  ({} hit the wait timeout)",
        Stat::of(waits.iter().map(|s| s.d)).line(),
        waits.iter().filter(|s| attr(s, "timed_out") > 0).count()
    );
    let scans: Vec<&SpanLine> = named(spans, "symbols.raw_scan").collect();
    let _ = writeln!(
        out,
        "  linear symbol scans:                 {}  (largest module scanned: {} symbols)",
        Stat::of(scans.iter().map(|s| s.d)).line(),
        scans.iter().map(|s| attr(s, "symbols")).max().unwrap_or(0)
    );
    let _ = writeln!(out, "  function-table first loads:          {}", Stat::of(named(spans, "symbols.function_table_load").map(|s| s.d)).line());
    let _ = writeln!(out, "  debug-file artifact parses:          {}", Stat::of(named(spans, "symbols.parse_artifact").map(|s| s.d)).line());
    let _ = writeln!(out, "  symbol loads (background):           {}", Stat::of(named(spans, "symbols.load_module").map(|s| s.d)).line());
    let bounds: Vec<&SpanLine> = named(spans, "disasm.function_bounds").collect();
    let _ = writeln!(
        out,
        "  function bounds:                     {}  ({} read the module file, name lookups took {})",
        Stat::of(bounds.iter().map(|s| s.d)).line(),
        bounds.iter().filter(|s| attr(s, "file_parse") > 0).count(),
        ms(bounds.iter().map(|s| attr(s, "name_us")).sum())
    );
    let functions: Vec<&SpanLine> = named(spans, "disasm.function").collect();
    let _ = writeln!(out, "  function listings decoded twice:     {} of {}", functions.iter().filter(|s| attr(s, "decodes") > 1).count(), functions.len());

    let listings: Vec<&SpanLine> = named(spans, "disasm.decode_listing").collect();
    let sum = |key: &str| ms(listings.iter().map(|s| attr(s, key)).sum());
    let _ = writeln!(
        out,
        "  listing decode ({} decodes, {} instructions): read {}  modules {}  decode {} (of which symbols {}, {} lookups)  indirect targets {} ({} reads)  lines {}",
        listings.len(),
        listings.iter().map(|s| attr(s, "instructions")).sum::<u64>(),
        sum("read_us"),
        sum("modules_us"),
        sum("decode_us"),
        sum("symbolize_us"),
        listings.iter().map(|s| attr(s, "resolver_calls")).sum::<u64>(),
        sum("indirect_us"),
        listings.iter().map(|s| attr(s, "indirect_reads")).sum::<u64>(),
        sum("lines_us"),
    );

    let commands: Vec<&SpanLine> = named(spans, "app.command").collect();
    let _ = writeln!(out, "  commands waiting in the session queue: {}", Stat::of(commands.iter().map(|s| attr(s, "queue_us"))).line());
    let mut by_command: BTreeMap<&str, (Vec<u64>, Vec<u64>)> = BTreeMap::new();
    for span in &commands {
        let entry = by_command.entry(span.req.as_str()).or_default();
        entry.0.push(span.d);
        entry.1.push(attr(span, "queue_us"));
    }
    let mut busiest: Vec<(&str, Stat, Stat)> = by_command.into_iter().map(|(req, (run, queue))| (req, Stat::of(run), Stat::of(queue))).collect();
    busiest.sort_by_key(|(_, run, _)| std::cmp::Reverse(run.total()));
    for (req, run, queue) in busiest.iter().take(8) {
        let _ = writeln!(out, "    {req:<24} ran {}   waited p95={} max={}", run.line(), ms(queue.pct(95)), ms(queue.max()));
    }

    let loads: Vec<&SpanLine> = spans.iter().filter(|s| s.n.starts_with(ASM_LOAD_PREFIX)).collect();
    let mut by_reason: BTreeMap<&str, usize> = BTreeMap::new();
    for load in &loads {
        *by_reason.entry(&load.n[ASM_LOAD_PREFIX.len()..]).or_default() += 1;
    }
    let reasons: Vec<String> = by_reason.iter().map(|(reason, n)| format!("{reason} {n}")).collect();
    let _ = writeln!(out, "  disassembly loads requested by the view: {} ({})", loads.len(), if reasons.is_empty() { "-".to_string() } else { reasons.join(", ") });
    let _ = writeln!(out, "    request -> result applied:         {}", Stat::of(loads.iter().map(|s| s.d)).line());

    let scans: Vec<&SpanLine> = named(spans, "app.image_patch_scan").collect();
    let _ = writeln!(
        out,
        "  image-patch scans (background):      {}  ({} superseded, {} MB read)",
        Stat::of(scans.iter().map(|s| s.d)).line(),
        scans.iter().filter(|s| attr(s, "cancelled") > 0).count(),
        scans.iter().map(|s| attr(s, "bytes")).sum::<u64>() / (1024 * 1024)
    );

    let _ = writeln!(out, "\n-- pseudocode");
    let loads: Vec<&SpanLine> = named(spans, "ui.pseudocode.load").collect();
    let _ = writeln!(
        out,
        "  request to answer, as the view saw it: {}  ({} failed, {} dropped for a newer one)",
        Stat::of(loads.iter().map(|s| s.d)).line(),
        loads.iter().filter(|s| attr(s, "outcome") == 3).count(),
        loads.iter().filter(|s| attr(s, "dropped") > 0).count()
    );
    let _ = writeln!(out, "  spinner still up (every 5 s):          {}", Stat::of(named(spans, "ui.pseudocode.waiting").map(|s| s.d)).line());
    let decompiles: Vec<&SpanLine> = named(spans, "app.decompile").collect();
    let _ = writeln!(
        out,
        "  session decompile:                     {}  (asking the target {}, listing symbols {}, the engine {})",
        Stat::of(decompiles.iter().map(|s| s.d)).line(),
        ms(decompiles.iter().map(|s| attr(s, "target_us")).sum()),
        ms(decompiles.iter().map(|s| attr(s, "symbols_us")).sum()),
        ms(decompiles.iter().map(|s| attr(s, "engine_us")).sum())
    );
    let _ = writeln!(out, "  image viewer decompile:                {}", Stat::of(named(spans, "app.pe_decompile").map(|s| s.d)).line());
    let requests: Vec<&SpanLine> = named(spans, "decompile.request").collect();
    let _ = writeln!(
        out,
        "  engine requests:                       {}  (queued for at most {}, {} superseded)",
        Stat::of(requests.iter().map(|s| s.d)).line(),
        ms(requests.iter().map(|s| attr(s, "queue_us")).max().unwrap_or(0)),
        requests.iter().filter(|s| attr(s, "outcome") == 2).count()
    );
    let image_loads: Vec<&SpanLine> = named(spans, "decompile.load").collect();
    let _ = writeln!(
        out,
        "  image loads into the engine:           {}  (bootstrap {}, analysis {}, largest file {} KB)",
        Stat::of(image_loads.iter().map(|s| s.d)).line(),
        ms(image_loads.iter().map(|s| attr(s, "bootstrap_us")).sum()),
        ms(image_loads.iter().map(|s| attr(s, "analysis_us")).sum()),
        image_loads.iter().map(|s| attr(s, "file_bytes")).max().unwrap_or(0) / 1024
    );
    let _ = writeln!(out, "  functions decompiled:                  {}", Stat::of(named(spans, "decompile.function").map(|s| s.d)).line());
    // A span is recorded when it ends; its `.begin` marker when it starts.
    let waited_out = named(spans, "decompile.load.waited_out").count();
    if waited_out > 0 {
        let phase = |name: &str| spans.iter().filter(|s| s.n == name).count();
        let _ = writeln!(
            out,
            "  answered \"still analysing\":          {waited_out}  (load phases started: bootstrap {}, analysis {}; loads finished {})",
            phase("decompile.load.bootstrap.begin"),
            phase("decompile.load.analysis.begin"),
            image_loads.len()
        );
    }
    for name in ["app.decompile", "app.pe_decompile", "decompile.request", "decompile.load", "decompile.function"] {
        let begun = spans.iter().filter(|s| s.n.strip_suffix(".begin") == Some(name)).count();
        let ended = named(spans, name).filter(|s| name != "decompile.request" || attr(s, "outcome") != 2).count();
        if begun > ended {
            let _ = writeln!(out, "  NEVER FINISHED: {name} ({} started, {} ended)", begun, ended);
        }
    }

    let _ = writeln!(out, "\n-- source view");
    let resolves: Vec<&SpanLine> = named(spans, "ui.source.resolve").collect();
    let _ = writeln!(
        out,
        "  address -> line (request to answer):  {}  ({} answered \"line table still loading\")",
        Stat::of(resolves.iter().map(|s| s.d)).line(),
        resolves.iter().filter(|s| attr(s, "pending") > 0).count()
    );
    let _ = writeln!(out, "  line table loading -> ready:          {}", Stat::of(named(spans, "ui.source.line_info_wait").map(|s| s.d)).line());
    let opens: Vec<&SpanLine> = named(spans, "app.source.open").collect();
    let index_from = |from: IndexSource| opens.iter().filter(|s| attr(s, "index_from") == from as u64).count();
    let _ = writeln!(
        out,
        "  file open (locate + index):           {}  (locating took {}, largest file {} KB; index from memory {}, disk {}, built {})",
        Stat::of(opens.iter().map(|s| s.d)).line(),
        ms(opens.iter().map(|s| attr(s, "locate_us")).sum()),
        opens.iter().map(|s| attr(s, "bytes")).max().unwrap_or(0) / 1024,
        index_from(IndexSource::Memory),
        index_from(IndexSource::Disk),
        index_from(IndexSource::Built)
    );
    let _ = writeln!(out, "  checksum verification (background):   {}", Stat::of(named(spans, "app.source.checksum").map(|s| s.d)).line());
    let _ = writeln!(out, "  file open, as the view saw it:        {}", Stat::of(named(spans, "ui.invoke.source.open").map(|s| s.d)).line());
    let windows: Vec<&SpanLine> = named(spans, "app.source.read_window").collect();
    let _ = writeln!(
        out,
        "  window reads:                         {}  ({} had to fetch the index again)",
        Stat::of(windows.iter().map(|s| s.d)).line(),
        windows.iter().filter(|s| attr(s, "index_from") != IndexSource::Memory as u64).count()
    );
    let _ = writeln!(out, "  window reads, as the view saw them:   {}", Stat::of(named(spans, "ui.invoke.source.window").map(|s| s.d)).line());
    let _ = writeln!(out, "  line map (request to answer):         {}", Stat::of(named(spans, "ui.source.line_map").map(|s| s.d)).line());

    let renders: Vec<&SpanLine> = spans.iter().filter(|s| s.n.starts_with("ui.render.")).collect();
    let mut by_view: BTreeMap<&str, Vec<u64>> = BTreeMap::new();
    for span in &renders {
        by_view.entry(span.n.as_str()).or_default().push(span.d);
    }
    for (view, values) in by_view {
        let _ = writeln!(out, "  {view:<36} {}", Stat::of(values).line());
    }
    let _ = writeln!(out, "  main-thread stalls over 50 ms:       {}", Stat::of(named(spans, "ui.longtask").map(|s| s.d)).line());

    let logs: Vec<&SpanLine> = named(spans, "app.log_write").collect();
    let _ = writeln!(
        out,
        "  log writes:                          {} in {} writes, {} bytes",
        ms(logs.iter().map(|s| s.d).sum()),
        logs.iter().map(|s| attr(s, "writes")).sum::<u64>(),
        logs.iter().map(|s| attr(s, "bytes")).sum::<u64>()
    );
    let server: Vec<&SpanLine> = named(spans, "server.request").collect();
    let _ = writeln!(out, "  server requests waiting for the platform lock: {}", Stat::of(server.iter().map(|s| attr(s, "lock_wait_us"))).line());
    let client: Vec<&SpanLine> = named(spans, "client.request").filter(|s| !WAITING_REQUESTS.contains(&s.req.as_str())).collect();
    let _ = writeln!(
        out,
        "  debug protocol ({} round trips): encode {}  decode {}  largest response {} bytes",
        client.len(),
        ms(client.iter().map(|s| attr(s, "encode_us")).sum()),
        ms(client.iter().map(|s| attr(s, "decode_us")).sum()),
        client.iter().map(|s| attr(s, "resp_bytes")).max().unwrap_or(0)
    );
    let _ = writeln!(out, "  events emitted to the webview:       {}", Stat::of(spans.iter().filter(|s| s.n.starts_with("app.emit.")).map(|s| s.d)).line());

    // --- modules ----------------------------------------------------------
    let mut by_module: BTreeMap<u64, Vec<u64>> = BTreeMap::new();
    for span in spans {
        if let Some(index) = span.a.get("module") {
            by_module.entry(*index).or_default().push(span.d);
        }
    }
    let mut modules: Vec<(u64, Stat)> = by_module.into_iter().map(|(i, values)| (i, Stat::of(values))).collect();
    modules.sort_by_key(|(_, stat)| std::cmp::Reverse(stat.total()));
    if !modules.is_empty() {
        let _ = writeln!(out, "\n-- modules by time spent on them");
        for (index, stat) in modules.iter().take(10) {
            let (label, size) = match report.modules.get(&(*index as u32)) {
                Some(m) => (m.name.as_str(), m.size),
                None => ("?", 0),
            };
            let symbols = named(spans, "symbols.load_module").filter(|s| s.a.get("module") == Some(index)).map(|s| attr(s, "symbols")).max();
            let symbols = symbols.map(|n| n.to_string()).unwrap_or_else(|| "?".into());
            let _ = writeln!(out, "  {label:<28} {:>7} KB {symbols:>8} symbols  {}", size / 1024, stat.line());
        }
    }
    let _ = writeln!(out);
}

/// A plain-text report of one recording, or of every recording in a folder.
pub fn summarize(path: &Path) -> Result<String, String> {
    let mut files: Vec<PathBuf> = if path.is_dir() {
        fs::read_dir(path)
            .map_err(|e| format!("{}: {e}", path.display()))?
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x == "ndjson"))
            .collect()
    } else {
        vec![path.to_path_buf()]
    };
    files.sort();
    if files.is_empty() {
        return Err(format!("no .ndjson recordings in {}", path.display()));
    }
    let mut out = String::new();
    for file in files {
        let report = read_report(&file).map_err(|e| format!("{}: {e}", file.display()))?;
        summarize_report(&file.display().to_string(), &report, &mut out);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::TempDir;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    fn run_info(run: &str) -> RunInfo {
        RunInfo { v: 1, run: run.into(), app: "0.0.0".into(), os: "windows".into(), arch: "x86_64".into(), cpus: 8, rev: 2, build: "abc core def @0".into() }
    }

    fn span(n: &str, req: &str, d: u64, attrs: &[(&str, u64)]) -> Line {
        Line::Span(SpanLine { t: 1, d, n: n.into(), req: req.into(), th: 1, s: None, a: attrs.iter().map(|(k, v)| (k.to_string(), *v)).collect() })
    }

    #[test]
    fn roles_come_from_their_flags_only() {
        assert_eq!(role_from_argv(&args(&[])), None);
        assert_eq!(role_from_argv(&args(&["--listen", "0.0.0.0:9000", "--out", "x"])), None);
        assert_eq!(
            role_from_argv(&args(&["--telemetry-collect", "127.0.0.1:4318"])),
            Some(Role::Collect { addr: "127.0.0.1:4318".into(), out: PathBuf::from("telemetry") })
        );
        assert_eq!(
            role_from_argv(&args(&["--telemetry-collect", "127.0.0.1:0", "--out", "d"])),
            Some(Role::Collect { addr: "127.0.0.1:0".into(), out: PathBuf::from("d") })
        );
        assert_eq!(
            role_from_argv(&args(&["--telemetry-summarize", "d", "--out", "r.txt"])),
            Some(Role::Summarize { path: PathBuf::from("d"), out: Some(PathBuf::from("r.txt")) })
        );
    }

    #[test]
    fn a_run_id_cannot_leave_the_output_folder() {
        assert!(is_run_id("0123456789abcdef0123456789abcdef"));
        for bad in ["", "short", "../../etc/passwd", r"..\..\evil0000", "aaaaaaaa/bbbbbbbb", "aaaaaaaa.ndjson"] {
            assert!(!is_run_id(bad), "{bad}");
        }
        let dir = TempDir::new("joybug-telemetry-test");
        let batch = Batch { run: run_info("../../escape00"), lines: vec![] };
        assert!(store(&dir.0, &batch).is_err());
    }

    #[test]
    fn stored_batches_summarize() {
        let dir = TempDir::new("joybug-telemetry-test");
        let dir = &dir.0;
        let run = run_info("0123456789abcdef");
        let first = Batch {
            run: run.clone(),
            lines: vec![
                Line::Module(ModuleLine { i: 0, name: "ntdll.dll".into(), system: true, size: 2048 * 1024 }),
                span("symbols.wait_for_loading", "DisassembleFunction", 5_000_000, &[("timed_out", 1), ("module", 0)]),
                span("app.command", "DisassembleFunction", 5_100_000, &[("queue_us", 300)]),
            ],
        };
        let second = Batch {
            run,
            lines: vec![
                span("ui.step", "", 40_000, &[("event_us", 30_000), ("commit_us", 6_000), ("paint_us", 4_000)]),
                span("ui.asm.load.patches_updated", "", 9_000, &[("rows", 40)]),
                span("ui.invoke.source.open", "", 12_340, &[("lines", 100)]),
                Line::Dropped { t: 1, count: 2 },
            ],
        };
        let path = store(dir, &first).unwrap();
        assert_eq!(store(dir, &second).unwrap(), path);

        // One run line, then every line of both batches.
        let text = fs::read_to_string(&path).unwrap();
        assert_eq!(text.lines().count(), 1 + 3 + 4);
        assert_eq!(text.matches(r#""kind":"run""#).count(), 1);

        // Older recordings have no emulation section.
        let report = summarize(dir).unwrap();
        assert!(report.contains("5 spans"), "{report}");
        assert!(!report.contains("-- live emulation runs"), "{report}");
        assert!(report.contains("no CPU sampling coverage"), "{report}");
        assert!(report.contains("(1 hit the wait timeout)"), "{report}");
        assert!(report.contains("patches_updated 1"), "{report}");
        assert!(report.contains("file open, as the view saw it:        n=1"), "{report}");
        assert!(report.contains("2 dropped"), "{report}");
        assert!(report.contains("ntdll.dll"), "{report}");
        assert!(report.contains("p50=  40.00ms"), "{report}");
    }

    #[test]
    fn emulation_compares_observed_snapshots_without_pairing_runs_by_time() {
        let dir = TempDir::new("joybug-telemetry-test");
        let path = dir.0.join("emu.ndjson");
        fs::write(&path, r#"{"kind":"span","n":"emu.start","th":5,"t":10000,"d":0,"a":{"run":1,"mode":1,"limit":200}}
{"kind":"span","n":"emu.start","t":11000,"d":0,"a":{"run":2,"mode":0,"limit":20000}}
{"kind":"span","n":"emu.progress","t":14000,"d":0,"a":{"run":1,"seq":3,"final":1,"trace_rows":200,"loop_exit":0,"faults":5,"maps":6,"pages":18,"map_us":1000,"map_max_us":900,"exec_us":3000}}
{"kind":"span","n":"emu.progress","t":12000,"d":0,"a":{"run":1,"seq":1,"final":0,"trace_rows":2,"faults":1,"maps":1,"pages":13}}
{"kind":"span","n":"emu.setup","t":10000,"d":100,"a":{"run":1,"context_us":20,"pages":12}}
{"kind":"span","n":"emu.teardown","t":15000,"d":1500,"a":{"run":1}}
{"kind":"span","n":"emu.teardown_start","t":15000,"d":0,"a":{"run":1,"pages":18,"outcome":0}}
{"kind":"span","n":"emu.progress","t":13000,"d":0,"a":{"run":2,"seq":2,"final":0,"slices":7,"faults":9}}
{"kind":"span","n":"emu.progress","t":13500,"d":0,"a":{"run":2,"seq":1,"final":0,"slices":3,"faults":4}}
{"kind":"span","n":"emu.progress","t":18900,"d":0,"a":{"run":5,"seq":1,"final":1,"slices":0}}
{"kind":"span","n":"server.request","req":"EmulateInstructions","th":5,"t":10000,"d":8500,"a":{"resp_bytes":1}}
{"kind":"span","n":"emu.teardown_start","t":18000,"d":0,"a":{"run":3,"outcome":1}}
{"kind":"span","n":"emu.setup_error","t":20000,"d":780,"a":{"run":4,"context_us":500}}
{"kind":"span","n":"client.request","req":"TerminateProcess","t":17000,"d":3000}
{"kind":"span","n":"server.request","req":"TerminateProcess","t":17500,"d":1000}
"#).unwrap();
        let report = summarize(&path).unwrap();
        assert!(report.contains("last 1 of 1; not attributed to runs): 7.50ms..8.50ms"), "{report}");
        let section = |id| report.split(&format!("  run #{id} ")).nth(1).unwrap().split("\n  run #").next().unwrap();
        let completed = section(1);
        assert!(completed.contains("requested_limit=200 engine_outcome=returned (engine destroyed) th=5"), "{completed}");
        assert!(completed.contains("enclosing_server_end=8.50ms") && completed.contains("cleanup=1.50ms"));
        assert!(completed.contains("trace_rows=200 faults=5 maps=6 pages=18") && completed.contains("loop_exit=instruction_limit"));
        assert!(section(2).contains("checkpoint=periodic faults=9") && section(2).contains("observed native execution"));
        assert!(section(3).contains("engine_outcome=cancelled (incomplete: last observed teardown start)"));
        assert!(section(4).contains("setup=0.78ms context=0.50ms"));
        assert!(section(5).contains("counters without observed native execution"));
    }

    #[test]
    fn termination_report_excludes_straddling_windows_and_ranks_measured_cpu() {
        let dir = TempDir::new("joybug-telemetry-test");
        let path = dir.0.join("cpu.ndjson");
        fs::write(&path, r#"{"kind":"span","n":"client.request","req":"TerminateProcess","t":10,"d":90,"a":{"resp_bytes":4}}
{"kind":"span","n":"server.request","req":"TerminateProcess","t":5,"d":10,"a":{"resp_bytes":4}}
{"kind":"span","n":"client.request","req":"TerminateProcess","t":9000000,"d":10}
{"kind":"thread_cpu","t":50,"d":51,"threads":[{"i":9,"cpu_us":40}]}
{"kind":"thread_cpu","t":110,"d":2000000,"threads":[{"i":1,"cpu_us":1000000,"role":"session","th":7},{"i":2,"cpu_us":1900000}]}
{"kind":"thread_cpu","t":2000110,"d":1000000,"threads":[{"i":1,"cpu_us":800000}]}
{"kind":"thread_cpu","t":3000110,"d":1000,"threads":[{"i":1,"cpu_us":10000},{"i":3,"cpu_us":10000}]}
"#).unwrap();
        let report = summarize(&path).unwrap();
        let (_, post) = report.split_once("after the last recorded termination request completed").unwrap();
        assert!(post.contains("3 sampled interval(s), 3001.00ms measured wall time"), "{post}");
        assert!(post.contains("2 interval(s) at least 1000.00ms long qualify"), "{post}");
        let hot = post.find("thread #2: 1900.00ms CPU, peak 95.0% of one core").unwrap();
        let next = post.find("thread #1: 1810.00ms CPU, peak 80.0% of one core, role=Session, th=7").unwrap();
        assert!(post.contains("thread #3: 10.00ms CPU, peak unavailable"), "{post}");
        assert!(hot < next && !post.contains("thread #9:"), "{post}");
    }

    #[test]
    fn local_stacks_preserve_thread_time_frame_order_and_failures() {
        let dir = TempDir::new("joybug-local-stacks");
        let path = dir.0.join("hot.ndjson");
        let record = r#"{"kind":"hot_stack","t":101,"i":7,"frames":[512,null,256],"error":null}"#;
        fs::write(&path, format!(
            "{{\"kind\":\"span\",\"n\":\"server.request\",\"req\":\"TerminateProcess\",\"t\":10,\"d\":90,\"a\":{{\"resp_bytes\":1}}}}\n{record}\n\
             {{\"kind\":\"hot_stack\",\"t\":99,\"i\":8,\"frames\":[],\"error\":\"gone\"}}\n\
             {{\"kind\":\"hot_stack\",\"t\":98,\"end\":100,\"i\":9,\"frames\":[123],\"error\":null}}\n"
        )).unwrap();
        let report = summarize(&path).unwrap();
        assert!(report.contains("t=101us thread #7 (after last termination response): Joybug RVA 0x200 -> [external/unmapped] -> Joybug RVA 0x100"), "{report}");
        assert!(report.contains("t=99us thread #8: [capture failed: Gone]"), "{report}");
        assert!(report.contains("t=98..100us thread #9 (overlaps last termination response): Joybug RVA 0x7b"), "{report}");
        assert!(report.contains("image identity not recorded; RVAs only"), "{report}");
        let batch = format!(r#"{{"run":{},"lines":[{record}]}}"#, serde_json::to_string(&run_info("0123456789abcdef")).unwrap());
        assert!(serde_json::from_str::<Batch>(&batch).is_err());

        let mut parsed = read_report(&path).unwrap();
        let mut run = run_info("0123456789abcdef");
        run.arch = "aarch64".into();
        parsed.run = Some(run);
        let mut arm = String::new();
        summarize_report("arm", &parsed, &mut arm);
        assert!(arm.contains("intermediate frames may be missing"), "{arm}");
        assert!(arm.contains("Joybug RVA 0x200 ~> [external/unmapped] ~> Joybug RVA 0x100"), "{arm}");
    }

    #[test]
    fn an_idle_cpu_interval_is_coverage() {
        let mut out = String::new();
        let interval = ThreadCpuLine { t: 1, d: 1000, threads: vec![] };
        summarize_cpu(std::iter::once(&interval), &mut out);
        assert!(out.contains("1 sampled interval(s)") && out.contains("no observed CPU delta for matched threads"));
    }

    #[test]
    fn percentiles_use_the_nearest_rank() {
        let stat = Stat::of([5, 1, 3, 2, 4]);
        assert_eq!((stat.pct(50), stat.pct(95), stat.max(), stat.total()), (3, 5, 5, 15));
        assert_eq!(Stat::default().pct(50), 0);
    }
}
