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
        .manage(commands::DecompilerSymbols::default())
        .manage(StartupAttachState(std::sync::Mutex::new(startup_attach)))
        .setup(|app| {
            let settings = app.state::<SettingsState>().lock().unwrap().clone();
            telemetry::init(app.handle().clone(), &settings);
            // The decompiler unpacks its processor specifications here on first use.
            joybug_core::decompiler::set_cache_dir(data_dir::joybug_data_dir());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::greet,
            commands::create_debug_session,
            commands::update_debug_session,
            commands::get_debug_sessions,
            commands::get_debug_session,
            commands::start_debug_session,
            commands::step_debug_session,
            commands::step_in_debug_session,
            commands::step_over_debug_session,
            commands::step_out_debug_session,
            commands::step_pass_exception,
            commands::stop_debug_session,
            commands::restart_debug_session,
            commands::pause_debug_session,
            commands::terminate_debug_session,
            commands::detach_debug_session,
            commands::write_minidump,
            commands::attach_open_session,
            commands::list_processes,
            commands::delete_debug_session,
            commands::request_disassembly,
            commands::request_function_disassembly,
            commands::function_graph,
            commands::request_disassembly_backward,
            commands::get_logs,
            commands::add_log,
            commands::clear_logs,
            commands::get_session_modules,
            commands::get_session_threads,
            commands::get_process_objects,
            commands::close_process_handle,
            commands::set_process_privilege,
            commands::set_process_window_enabled,
            commands::search_session_symbols,
            commands::disassemble_preview_batch,
            commands::get_symbols_in_range,
            commands::get_session_symbol_status,
            commands::load_module_pdb,
            commands::retry_module_symbols,
            commands::unload_module_symbols,
            commands::list_session_types,
            commands::get_session_type,
            commands::get_session_type_by_index,
            commands::get_session_nt_block_overlay,
            commands::list_custom_types,
            commands::save_custom_type,
            commands::delete_custom_type,
            commands::parse_custom_type_text,
            commands::resolve_custom_type,
            commands::request_session_callstack,
            commands::request_thread_callstack,
            commands::select_thread,
            commands::suspend_threads,
            commands::resume_threads,
            commands::terminate_threads,
            commands::request_resolve_thread_symbols,
            commands::request_memory_read,
            commands::request_memory_write,
            commands::read_memory_batch,
            commands::read_memory_sync,
            commands::request_set_register,
            commands::request_memory_regions,
            commands::set_memory_protection,
            commands::request_dereference,
            commands::request_dereference_batch,
            commands::request_memory_search,
            commands::request_emulation,
            commands::save_text_file,
            commands::update_window_state,
            commands::get_debug_settings,
            commands::update_debug_settings,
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
            commands::toggle_breakpoint,
            commands::set_breakpoints,
            commands::add_module_breakpoint,
            commands::remove_breakpoint,
            commands::remove_breakpoints,
            commands::enable_breakpoint,
            commands::enable_breakpoint_group,
            commands::update_breakpoint,
            commands::set_hardware_breakpoint,
            commands::start_watchpoint_trace,
            commands::stop_watchpoint_trace,
            commands::poll_watchpoint_accesses,
            commands::start_code_coverage,
            commands::get_code_coverage,
            commands::stop_code_coverage,
            commands::request_module_extra_info,
            commands::resolve_address_to_line,
            commands::get_source_file_line_map,
            commands::list_source_files,
            commands::open_source_file,
            commands::read_source_window,
            commands::step_over_line_debug_session,
            commands::step_into_line_debug_session,
            commands::request_scan_memory_start,
            commands::request_scan_memory_next,
            commands::request_scan_memory_get_results,
            commands::request_scan_memory_reset,
            commands::request_pointer_scan_start,
            commands::request_pointer_scan_get_results,
            commands::request_pointer_scan_reset,
            commands::request_pointer_scan_rescan,
            commands::request_pointer_scan_apply_filter,
            commands::request_string_scan_start,
            commands::request_string_scan_get_results,
            commands::request_string_scan_reset,
            commands::add_bookmark,
            commands::remove_bookmark,
            commands::remove_bookmarks,
            commands::update_bookmark,
            commands::set_bookmark_value,
            commands::toggle_bookmark_lock,
            commands::refresh_bookmarks,
            commands::assemble_patch,
            commands::undo_patch,
            commands::undo_patches,
            commands::enable_patch,
            commands::update_patch,
            commands::enable_patch_group,
            commands::restore_image_bytes,
            commands::scan_image_patches,
            commands::get_patches,
            commands::pe_open,
            commands::pe_read_bytes,
            commands::pe_write_bytes,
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
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // On exit, stop any still-running sandboxes so a hard app close never
            // leaks a Windows Sandbox VM.
            if let tauri::RunEvent::Exit = event {
                // Deliver what telemetry still holds before the process goes.
                telemetry::flush(std::time::Duration::from_secs(2));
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
