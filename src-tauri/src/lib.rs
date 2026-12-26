mod activity;
mod app_state_store;
mod bookmark_store;
mod breakpoint_store;
mod commands;
mod custom_types;
mod data_dir;
mod error;
#[cfg(windows)]
mod etw;
#[cfg(not(windows))]
#[path = "etw_unsupported.rs"]
mod etw;
mod events;
mod jit;
mod guest_files;
mod linux_guest;
mod patch_store;
mod symbol_store;
pub mod telemetry;
#[cfg(test)]
mod test_util;
mod ui_logger;
#[cfg(windows)]
mod sandbox;
#[cfg(not(windows))]
#[path = "sandbox_unsupported.rs"]
mod sandbox;
mod session;
mod state;
mod settings;

use jit::StartupAttachState;
use state::{EmbeddedServersMap, HostTracersMap, LogsState, SandboxHandlesMap, SessionStatesMap};
use settings::{SettingsState, load_settings_from_disk};
use tauri::Manager;

/// Synchronous paused commands enter the existing session queue on receipt.
/// Only operations that need an independent connection run on blocking workers.
macro_rules! debugger_ipc {
    (async_reads: [$($a:ident),* $(,)?], reads: [$($r:ident),* $(,)?],
     mixed: [$($q:ident),* $(,)?], ordered: [$($w:ident),* $(,)?],
     desktop: [$($x:ident),* $(,)?], desktop_jobs: [$($j:ident),* $(,)?], controls: [$($c:ident),* $(,)?],
     direct: [$($m:ident::$d:ident),* $(,)?]) => {
        |invoke: tauri::ipc::Invoke| {
            let dispatch: fn(tauri::ipc::Invoke) -> bool = tauri::generate_handler![
                $(commands::$a,)* $(commands::$r,)* $(commands::$q,)* $(commands::$w,)* $(commands::$x,)* $(commands::$j,)* $($m::$d),*
            ];
            match invoke.message.command() {
                $(stringify!($c) => commands::$c(invoke),)*
                $(stringify!($a))|* => commands::guest_ipc::inspect(invoke, dispatch, true, false),
                $(stringify!($r))|* => commands::guest_ipc::inspect(invoke, dispatch, false, false),
                $(stringify!($q))|* => commands::guest_ipc::inspect(invoke, dispatch, false, true),
                $(stringify!($j))|* => commands::guest_ipc::desktop_job(invoke, dispatch),
                $(stringify!($x))|* if commands::guest_ipc::session(&invoke)
                    .is_some_and(|s| s.lock().unwrap().linux_guest.is_some()) => {
                    invoke.resolver.reject("Operation is not available in a launch-only Linux guest session");
                    true
                }
                _ => dispatch(invoke),
            }
        }
    };
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Initialize logging.
    // In debug builds, log to stdout (console subsystem is available).
    // In release builds, stdout is invalid (GUI subsystem), so log to a file instead.
    #[cfg(debug_assertions)]
    {
        tracing_subscriber::fmt()
            .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
            .init();
    }
    #[cfg(not(debug_assertions))]
    {
        let filter = tracing_subscriber::EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
        if let Some(data_dir) = dirs::data_local_dir() {
            let log_dir = data_dir.join("joybug");
            let file_appender = tracing_appender::rolling::daily(&log_dir, "joybug.log");
            // Timed: these writes are synchronous on whichever thread logs,
            // the session thread included.
            tracing_subscriber::fmt()
                .with_writer(telemetry::TimedWriter(file_appender))
                .with_env_filter(filter)
                .with_ansi(false)
                .init();
        } else {
            // Fallback: log to stderr if local data dir is unavailable
            tracing_subscriber::fmt()
                .with_env_filter(filter)
                .with_ansi(false)
                .init();
        }
    }

    // Before anything else can rename the exe: drops the previous version left
    // behind by a self-update (it was still mapped when the update ran) and any
    // partial download, and pins the running image's path while it is still
    // unambiguous.
    commands::cleanup_stale_artifacts();

    // Command line: the elevated AeDebug helper modes exit without a window;
    // a JIT launch (`-p <pid> -e <handle>`) is parked for the UI to attach to.
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == jit::REGISTER_FLAG) {
        std::process::exit(jit::do_register());
    }
    if args.iter().any(|a| a == jit::UNREGISTER_FLAG) {
        std::process::exit(jit::do_restore());
    }
    let startup_attach = jit::parse_startup_attach(args);
    if let Some(attach) = &startup_attach {
        tracing::info!("JIT launch: attaching to pid {} (WER event {:#x})", attach.pid, attach.event_handle);
    }

    tauri::Builder::default()
        .on_page_load(|webview, page| {
            commands::retire_document_layouts(webview, page);
            if page.event() == tauri::webview::PageLoadEvent::Started && webview.label() == "main" {
                webview.state::<commands::RawFilesState>().retire_page();
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                // Everything except DECORATIONS. The window is frameless by
                // design (`decorations: false` in tauri.conf.json — the app
                // header IS the caption bar), and that is an app decision, not
                // user window state. With DECORATIONS in the set the plugin
                // restores a persisted `decorated: true` from an older build
                // and puts the native title bar back above our own header.
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::all()
                        & !tauri_plugin_window_state::StateFlags::DECORATIONS,
                )
                .build()
        )
        .manage(SessionStatesMap::default())
        .manage(EmbeddedServersMap::default())
        .manage(SandboxHandlesMap::default())
        .manage(HostTracersMap::default())
        .manage(LogsState::default())
        .manage(SettingsState::new(load_settings_from_disk()))
        .manage(commands::OobPool::default())
        .manage(commands::CoalescedJobs::default())
        .manage(commands::SourceIndexCache::default())
        .manage(commands::PeFilesState::default())
        .manage(commands::RawFilesState::default())
        .manage(commands::DecompilerSymbols::default())
        .manage(StartupAttachState(std::sync::Mutex::new(startup_attach)))
        .setup(|app| {
            let settings = app.state::<SettingsState>().lock().unwrap().clone();
            telemetry::init(app.handle().clone(), &settings);
            // The decompiler unpacks its processor specifications here on first use.
            joybug_core::decompiler::set_cache_dir(data_dir::joybug_data_dir());
            Ok(())
        })
        .invoke_handler(debugger_ipc! {
            async_reads: [
                disassemble_preview_batch,
                get_symbols_in_range,
                read_memory_sync,
                get_session_type,
                get_session_type_by_index,
            ],
            reads: [
                get_session_modules,
                get_session_threads,
                get_process_objects,
                get_session_symbol_status,
                list_session_types,
                resolve_custom_type,
                read_memory_batch,
            ],
            mixed: [
                request_disassembly,
                request_function_disassembly,
                request_disassembly_backward,
                search_session_symbols,
                request_thread_callstack,
                request_memory_read,
                request_memory_regions,
                request_dereference,
                request_dereference_batch,
                request_module_extra_info,
                resolve_address_to_line,
                get_source_file_line_map,
                list_source_files,
            ],
            ordered: [
                request_session_callstack,
                select_thread,
                request_resolve_thread_symbols,
                add_module_breakpoint,
                remove_breakpoint,
                remove_breakpoints,
                enable_breakpoint,
                enable_breakpoint_group,
                update_breakpoint,
                start_debug_session,
                step_debug_session,
                step_in_debug_session,
                step_over_debug_session,
                step_out_debug_session,
                step_pass_exception,
                stop_debug_session,
                restart_debug_session,
                detach_debug_session,
                write_minidump,
                step_over_line_debug_session,
                step_into_line_debug_session,
            ],
            desktop: [
                close_process_handle,
                set_process_privilege,
                set_process_window_enabled,
                suspend_threads,
                resume_threads,
                terminate_threads,
                set_memory_protection,
                toggle_breakpoint,
                set_breakpoints,
                set_hardware_breakpoint,
                start_watchpoint_trace,
                stop_watchpoint_trace,
                poll_watchpoint_accesses,
                get_code_coverage,
                add_bookmark,
                save_bookmark_expression,
                import_bookmarks,
                export_bookmarks,
                remove_bookmark,
                remove_bookmarks,
                update_bookmark,
                set_bookmark_value,
                toggle_bookmark_lock,
                refresh_bookmarks,
                enable_patch,
                update_patch,
                enable_patch_group,
                request_set_register,
                request_emulation,
                stop_emulation,
                assemble_patch,
                undo_patch,
                undo_patches,
                restore_image_bytes,
            ],
            desktop_jobs: [
                request_memory_search,
                start_code_coverage,
                stop_code_coverage,
                request_scan_memory_start,
                request_scan_memory_next,
                request_scan_memory_get_results,
                request_scan_memory_reset,
                request_pointer_scan_start,
                request_pointer_scan_get_results,
                request_pointer_scan_reset,
                request_pointer_scan_rescan,
                request_pointer_scan_apply_filter,
                request_string_scan_start,
                request_string_scan_get_results,
                request_string_scan_reset,
            ],
            controls: [
                pause_debug_session, terminate_debug_session,
                request_memory_write,
                retry_module_symbols, unload_module_symbols, load_module_pdb,
            ],
            direct: [
                commands::greet,
                commands::create_debug_session,
                commands::update_debug_session,
                commands::get_debug_sessions,
                commands::get_debug_session,
                activity::get_session_activity,
                commands::attach_open_session,
                commands::list_processes,
                commands::begin_graph_layout,
                linux_guest::list_linux_guests,
                commands::delete_debug_session,
                commands::function_graph,
                commands::get_logs,
                commands::add_log,
                commands::clear_logs,
                commands::get_session_nt_block_overlay,
                commands::list_custom_types,
                commands::save_custom_type,
                commands::delete_custom_type,
                commands::parse_custom_type_text,
                commands::import_custom_type_header,
                commands::save_text_file,
                commands::update_window_state,
                commands::get_debug_settings,
                commands::telemetry_record,
                commands::telemetry_status,
                commands::telemetry_open_folder,
                commands::check_for_updates,
                commands::startup_update_check,
                commands::skip_update_version,
                commands::install_update,
                commands::restart_app,
                commands::get_welcome_state,
                commands::dismiss_welcome,
                commands::get_jit_debugger_status,
                commands::set_jit_debugger,
                commands::get_startup_attach,
                commands::open_source_file,
                commands::read_source_window,
                commands::release_source_window,
                commands::scan_image_patches,
                commands::get_patches,
                commands::raw_file_open,
                commands::raw_file_read,
                commands::raw_file_write,
                commands::raw_file_close,
                commands::pe_open,
                commands::pe_read_bytes,
                commands::pe_write_bytes,
                commands::inspect_x86_encoding,
                commands::pe_disassemble,
                commands::pe_function_graph,
                commands::pe_disassemble_preview_batch,
                commands::pe_decompile,
                commands::decompile_function,
                commands::pe_save,
                commands::pe_close,
                commands::pe_load_symbols,
                commands::pe_search_symbols,
                commands::pe_string_scan,
                commands::pe_set_field,
                commands::pe_field_span,
                commands::pe_xrefs_to,
                commands::pe_emulate,
                commands::get_sandbox_status,
                commands::get_platform_info,
                commands::open_sandbox_view,
                commands::poll_etw_events,
                commands::resolve_etw_stack,
                commands::update_debug_settings,
            ]
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // On exit, stop any still-running sandboxes so a hard app close never
            // leaks a Windows Sandbox VM.
            if let tauri::RunEvent::Exit = event {
                telemetry::shutdown();
                commands::shutdown_guest_sessions(app_handle);
                let handles = app_handle.state::<SandboxHandlesMap>();
                let drained: Vec<_> = handles.lock().unwrap().drain().collect();
                for (session_id, handle) in drained {
                    tracing::info!("app exit: stopping sandbox for session {}", session_id);
                    drop(handle);
                }
                // Ask any resident (elevated) host-ETW tracers to exit — this app
                // can't kill an elevated process, so the control-file `stop` is the
                // only clean-shutdown path.
                let tracers = app_handle.state::<HostTracersMap>();
                let sessions: Vec<String> = tracers.lock().unwrap().keys().cloned().collect();
                for session_id in sessions {
                    tracing::info!("app exit: stopping host ETW tracer for session {}", session_id);
                    crate::etw::stop_host_tracer(&tracers, &session_id);
                }
            }
        });
}
