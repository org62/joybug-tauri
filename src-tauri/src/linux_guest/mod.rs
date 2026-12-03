//! One provider identity, staged helper and server lease per managed launch. No host listener,
//! reusable agent, shell interpolation of user inputs, or lifecycle operation on the environment.
mod discovery;
mod process;

use crate::state::LinuxGuest;
use joybug_core::framed_json_stream::{FramedJsonStream, RelayCancellation};
use serde::Deserialize;
use std::{io, process::{Command, Stdio}, sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}}, time::Duration};
use tokio::{io::AsyncReadExt, process::Child, sync::watch, task::JoinHandle};
use uuid::Uuid;

type Payload = (&'static [u8], u64, &'static str);
const PAYLOAD: Option<Payload> = include!(concat!(env!("OUT_DIR"), "/linux_guest_payload.rs"));
const MISSING: &str = "This build has no Linux guest helper. On native Linux x64 run bash scripts/package-linux-guest.sh /tmp/joybug-payload from this checkout. Copy jlua.gz and jlua.sha256 together, set JOYBUG_LINUX_GUEST_PAYLOAD to the gzip path, and rebuild Joybug. See README: Build from source.";

pub fn missing_helper_reason() -> Option<&'static str> { PAYLOAD.is_none().then_some(MISSING) }

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all="lowercase")]
pub enum GuestProvider { Docker, Wsl }

/// A native x64 client is required for the debugger's register layout. In particular,
/// cfg!(target_arch) alone describes the process, not the machine running Windows.
pub fn native_guest_desktop() -> bool {
    if !cfg!(all(target_arch="x86_64", any(windows, target_os="linux"))) { return false; }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::{SystemInformation::IMAGE_FILE_MACHINE_AMD64, Threading::{IsWow64Process2, GetCurrentProcess}};
        let (mut machine, mut native) = (0, 0);
        return unsafe { IsWow64Process2(GetCurrentProcess(), &mut machine, &mut native) != 0 } && native == IMAGE_FILE_MACHINE_AMD64;
    }
    #[cfg(not(windows))]
    true
}

fn supported(provider: GuestProvider) -> Result<(), String> {
    if !native_guest_desktop() { return Err("Linux guests require a native x64 Windows or Linux desktop (no CPU emulation)".into()); }
    if matches!(provider, GuestProvider::Wsl) && !cfg!(windows) { return Err("WSL requires an x64 Windows desktop".into()); }
    if let Some(reason) = missing_helper_reason() { return Err(reason.into()); }
    Ok(())
}

type Listing = Result<Vec<LinuxGuest>, String>;

/// Renderer unmounts do not cancel a Tauri invoke. All windows share one *in-flight*
/// query per provider. Remove the slot at publication (even on failure); Refresh after
/// completion always reads the provider again.
struct ProbeSlot(Mutex<Option<watch::Receiver<Option<Listing>>>>);
impl ProbeSlot {
    const fn new() -> Self { Self(Mutex::new(None)) }

    fn subscribe(&self) -> (watch::Receiver<Option<Listing>>, Option<watch::Sender<Option<Listing>>>) {
        let mut slot = self.0.lock().unwrap();
        if let Some(active) = slot.as_ref() { return (active.clone(), None); }
        let (publish, result) = watch::channel(None);
        *slot = Some(result.clone());
        (result, Some(publish))
    }

    fn finish(&self, publish: watch::Sender<Option<Listing>>, result: Listing) {
        let mut slot = self.0.lock().unwrap();
        publish.send_replace(Some(result));
        *slot = None;
    }
}

#[tauri::command]
pub async fn list_linux_guests(provider: GuestProvider) -> Result<Vec<LinuxGuest>, String> {
    supported(provider)?;
    static DOCKER: ProbeSlot = ProbeSlot::new();
    static WSL: ProbeSlot = ProbeSlot::new();
    let slot = match provider { GuestProvider::Docker => &DOCKER, GuestProvider::Wsl => &WSL };
    let (mut result, publish) = slot.subscribe();
    if let Some(publish) = publish {
        // A subscriber going away must neither kill another subscriber's probe nor leave
        // the slot installed. The worker owns publication and every CLI stage is timed.
        tauri::async_runtime::spawn(async move {
            let listing = tauri::async_runtime::spawn_blocking(move || {
                let signal = watch::channel(false).0;
                tauri::async_runtime::block_on(discovery::list(provider, &signal))
            }).await.unwrap_or_else(|e| Err(format!("Listing Linux guests: {e}")));
            slot.finish(publish, listing);
        });
    }
    result.changed().await.map_err(|_| "Linux guest discovery interrupted".to_owned())?;
    let listing = result.borrow().clone().expect("probe publishes one result");
    listing
}

const CHECK_USERSPACE: &str = r#"set -eu
abi="$(uname -s)/$(uname -m)"
[ "$abi" = Linux/x86_64 ] || { echo "Unsupported guest kernel: $abi; need native Linux/x86_64" >&2; exit 1; }
# Check the guest userspace as well: uname describes the kernel, not /bin/sh.
set -- $(od -An -tu1 -N6 /bin/sh) $(od -An -tu1 -j18 -N2 /bin/sh)
[ "$*" = '127 69 76 70 2 1 62 0' ] || { echo '/bin/sh is not a native x86-64 Linux ELF' >&2; exit 1; }
"#;

// A second, private random value distinguishes a failed exclusive mkdir from our own
// interrupted staging. Never delete an arbitrary tree, follow an existing directory symlink,
// or operate on a server path supplied by the guest. Cleanup is also run in the guest on
// owner exit, not just on the host (the desktop can crash or lose its provider CLI).
const SHELL_HEADER: &str = r#"set -eu
d=$1
owner=$2
owned() { [ ! -L "$d" ] && [ -f "$d/.owner" ] && [ "$(cat "$d/.owner")" = "$owner" ]; }
clean() (
    owned || exit 0
    cd "$d" || exit 1
    if [ -d server ] && [ ! -L server ]; then rm -f server/debug.sock; rmdir server; fi
    rm -f jlua.partial jlua .owner
    rmdir "$d"
)
"#;
const STAGE: &str = r#"umask 077
mkdir -m 700 "$d" || { echo 'Cannot create private helper directory under /tmp' >&2; exit 1; }
if ! printf '%s\n' "$owner" > "$d/.owner"; then rm -f "$d/.owner"; rmdir "$d"; exit 1; fi
trap clean 0
trap 'exit 1' HUP INT TERM
cat > "$d/jlua.partial"
[ "$(wc -c < "$d/jlua.partial")" -eq "$3" ] || { echo 'Incomplete Linux helper upload' >&2; exit 1; }
(cd "$d" && printf '%s  jlua.partial\n' "$4" | sha256sum -c - >&2)
chmod 700 "$d/jlua.partial"
mv "$d/jlua.partial" "$d/jlua"
trap - 0
"#;
const SERVE: &str = r#"owned || { echo 'Staged helper no longer belongs to this launch' >&2; exit 1; }
trap 'status=$?; trap - 0; clean || exit 1; exit "$status"' 0
trap 'exit 1' HUP INT TERM
# Do not cd into the staging directory. Blank target cwd inherits the provider exec cwd.
"$d/jlua" --guest-serve "$d/server"
"#;

// Only the slow worker paths take this lock. cancel() remains usable throughout stage and
// readiness. shutdown() waits for that exact attempt's worker, never for a session ID lookup.
#[derive(Default)]
struct Resources {
    attempted: bool,
    staging_started: bool,
    owner: Option<JoinHandle<bool>>,
    retired: bool,
}
type OwnerExit = Box<dyn FnOnce(String) + Send>;

pub struct GuestRun {
    target: LinuxGuest,
    pinned: std::sync::OnceLock<discovery::PinnedGuest>,
    id: String,
    directory: String,
    owner_token: String,
    stop: watch::Sender<bool>,
    ready: Arc<AtomicBool>,
    relays: RelayCancellation,
    on_exit: Mutex<Option<OwnerExit>>,
    resources: Mutex<Resources>,
    pub(crate) files: crate::guest_files::GuestFileCache,
}

impl GuestRun {
    pub fn new(target: LinuxGuest) -> Result<Arc<Self>, String> {
        target.validate()?;
        let id = Uuid::new_v4().to_string();
        Ok(Arc::new(Self {
            target, directory: format!("/tmp/joybug-{id}"), id, owner_token: Uuid::new_v4().to_string(),
            pinned: std::sync::OnceLock::new(),
            stop: watch::channel(false).0, ready: Arc::new(AtomicBool::new(false)), relays: RelayCancellation::default(),
            on_exit: Mutex::default(), resources: Mutex::default(), files: Default::default(),
        }))
    }
    pub fn id(&self) -> &str { &self.id }
    pub fn is_cancelled(&self) -> bool { *self.stop.borrow() }
    /// Register before provisioning. The callback only wakes the lifecycle worker; it must
    /// never synchronously call shutdown (which joins the owner monitor).
    pub fn on_owner_exit(&self, notify: impl FnOnce(String) + Send + 'static) {
        *self.on_exit.lock().unwrap() = Some(Box::new(notify));
    }
    fn pinned(&self) -> Result<&discovery::PinnedGuest, String> {
        self.pinned.get().ok_or_else(|| "Linux guest has not been bound to its provider".into())
    }
    fn shell(&self, script: &str) -> Result<Command, String> {
        let mut cmd = discovery::exec(self.pinned()?)?;
        cmd.args(["/bin/sh", "-c", &format!("{SHELL_HEADER}{script}"), "joybug", &self.directory, &self.owner_token]);
        Ok(cmd)
    }
    pub fn provision(&self) -> Result<(), String> {
        let mut resources = self.resources.lock().unwrap();
        if resources.attempted || resources.retired || self.is_cancelled() { return Err("Linux guest launch already started or retired".into()); }
        resources.attempted = true;
        let result = tauri::async_runtime::block_on(async {
            supported(match self.target { LinuxGuest::Docker { .. } => GuestProvider::Docker, LinuxGuest::Wsl { .. } => GuestProvider::Wsl })?;
            let payload = PAYLOAD.ok_or(MISSING)?;
            let pinned = discovery::bind(&self.target, &self.stop).await?;
            self.pinned.set(pinned).map_err(|_| "Linux guest provider already bound")?;
            let mut abi = discovery::exec(self.pinned()?)?;
            abi.args(["/bin/sh", "-c", CHECK_USERSPACE]);
            discovery::probe("Check native guest userspace", abi, &self.stop).await?;
            let mut stage = self.shell(STAGE)?;
            stage.arg(payload.1.to_string()).arg(payload.2);
            resources.staging_started = true;
            process::run("Stage and verify Linux guest helper", stage, Some(payload), Duration::from_secs(120), &self.stop).await?;
            resources.owner = Some(self.start_owner().await?);
            Ok(())
        });
        drop(resources);
        if result.is_err() { self.shutdown(); }
        result
    }
    async fn start_owner(&self) -> Result<JoinHandle<bool>, String> {
        if self.is_cancelled() { return Err("Starting Linux guest helper: cancelled".into()); }
        let mut cmd = self.shell(SERVE)?;
        cmd.stdin(Stdio::piped());
        let mut owner = process::spawn("Start Linux guest helper", cmd)?;
        let lease = owner.stdin.take().expect("owner stdin piped");
        let mut output = owner.stdout.take().expect("owner stdout piped");
        let error_log = tokio::spawn(process::diagnostic(owner.stderr.take().expect("owner stderr piped")));
        let mut response = [0u8; 6];
        let ready: Result<(), String> = tokio::select! {
            biased;
            _ = process::cancelled(self.stop.subscribe()) => Err("cancelled".into()),
            _ = tokio::time::sleep(Duration::from_secs(20)) => Err("timed out waiting for private debugger socket".into()),
            r = output.read_exact(&mut response) => match r {
                Ok(_) if &response == b"READY\n" => Ok(()),
                Ok(_) => Err("invalid helper readiness response".into()),
                Err(e) => Err(format!("no ready response: {e}")),
            },
        };
        drop(output);
        if let Err(reason) = ready {
            drop(lease);
            let status = finish_owner(&mut owner).await;
            let tail = owner_diagnostics(error_log).await;
            return Err(format!("Start Linux guest helper (check executable /tmp and glibc loader/dependencies): {reason}; {status:?}: {tail}"));
        }
        self.ready.store(true, Ordering::Release);
        let gate = self.ready.clone();
        let stop = self.stop.clone();
        let relays = self.relays.clone();
        let notify = self.on_exit.lock().unwrap().take();
        Ok(tokio::spawn(async move {
            let result = tokio::select! {
                biased;
                _ = process::cancelled(stop.subscribe()) => { drop(lease); finish_owner(&mut owner).await }
                result = owner.wait() => result,
            };
            gate.store(false, Ordering::Release);
            let expected = stop.send_replace(true);
            relays.cancel();
            let tail = owner_diagnostics(error_log).await;
            if !expected {
                if let Some(notify) = notify { notify(format!("Linux guest debugger exited: {result:?}: {tail}")); }
            }
            result.is_ok_and(|status| status.success())
        }))
    }
    fn helper_command(&self, role: &str, argument: &str) -> Result<Command, String> {
        if self.is_cancelled() || !self.ready.load(Ordering::Acquire) { return Err("Linux guest debugger is not available".into()); }
        let mut cmd = discovery::exec(self.pinned()?)?;
        cmd.arg(format!("{}/jlua", self.directory)).args([role, argument]);
        Ok(cmd)
    }
    pub fn connect(&self) -> Result<FramedJsonStream, String> {
        let cmd = self.helper_command("--guest-connect", &format!("{}/server", self.directory))?;
        FramedJsonStream::from_relay(cmd, &self.relays).map_err(|e| format!("Connect Linux guest relay: {e}"))
    }
    pub(crate) fn read_file_command(&self, path: &crate::guest_files::AuthorizedFilePath<'_>) -> Result<Command, String> {
        self.helper_command("--guest-read-file", path.as_str())
    }
    pub fn cancel(&self) {
        self.stop.send_replace(true);
        self.relays.cancel();
    }
    pub fn shutdown(&self) {
        self.cancel();
        let mut resources = self.resources.lock().unwrap();
        if resources.retired { return; }
        resources.retired = true;
        self.relays.cancel_and_wait();
        self.files.retire();
        let owner = resources.owner.take();
        let staged = resources.staging_started;
        tauri::async_runtime::block_on(async {
            // Normal lease EOF makes the guest wrapper clean the directory itself. Fallback
            // is needed only for interrupted staging, failed exec or lost owner. It will
            // not start a stopped WSL distro just to tidy a temporary directory.
            if let Some(owner) = owner { if owner.await.unwrap_or(false) { return; } }
            if staged {
                let fresh = watch::channel(false).0;
                let cleanup = async {
                    if !discovery::running_for_cleanup(self.pinned()?, &fresh).await? { return Ok(()); }
                    process::run("Remove owned guest helper", self.shell("clean\n")?, None, process::PROBE, &fresh).await?;
                    Ok::<_, String>(())
                }.await;
                if let Err(e) = cleanup { tracing::warn!("Guest helper cleanup: {e}"); }
            }
        });
    }
}
impl Drop for GuestRun { fn drop(&mut self) { self.cancel(); } }

async fn finish_owner(owner: &mut Child) -> io::Result<std::process::ExitStatus> {
    match tokio::time::timeout(Duration::from_secs(5), owner.wait()).await {
        Ok(result) => result,
        Err(_) => { owner.start_kill()?; owner.wait().await }
    }
}
async fn owner_diagnostics(mut task: JoinHandle<Vec<u8>>) -> String {
    match tokio::time::timeout(Duration::from_secs(1), &mut task).await {
        Ok(Ok(bytes)) => process::error_tail(&bytes),
        _ => { task.abort(); String::new() }
    }
}

#[cfg(test)]
mod discovery_concurrency_tests {
    use super::*;

    #[test]
    fn reopened_dialog_joins_stalled_probe_but_can_refresh_after_failure() {
        let slot = ProbeSlot::new();
        let (first, owner) = slot.subscribe();
        drop(first); // dialog closed, native invoke might still be waiting
        let (second, duplicate) = slot.subscribe();
        assert!(duplicate.is_none());
        slot.finish(owner.unwrap(), Err("engine unavailable".into()));
        assert!(matches!(second.borrow().as_ref(), Some(Err(message)) if message == "engine unavailable"));
        let (third, new_owner) = slot.subscribe();
        assert!(third.borrow().is_none());
        assert!(new_owner.is_some());
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::{fs, io::Write, os::unix::fs::PermissionsExt, path::Path};

    // Exercise the actual guest-side bootstrap against a test-owned directory; no Docker
    // daemon, WSL installation, preinstalled debugger, or user container is involved.
    fn shell(script: &str, dir: &Path, token: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", &format!("{SHELL_HEADER}{script}"), "joybug"]).arg(dir).arg(token);
        command
    }
    fn stage(dir: &Path, data: &[u8], digest: &str) -> bool {
        let mut child = shell(STAGE, dir, "owned").arg(data.len().to_string()).arg(digest)
            .stdin(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
        // An exclusive-directory failure is allowed to close the pipe immediately.
        let _ = child.stdin.take().unwrap().write_all(data);
        child.wait().unwrap().success()
    }
    #[test]
    fn stage_checks_content_permissions_and_exclusive_ownership() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("run");
        let data = b"private helper payload\n";
        let digest = format!("{:x}", Sha256::digest(data));
        assert!(!stage(&dir, data, &"0".repeat(64)));
        assert!(!dir.exists(), "failed upload left its partial directory");
        assert!(stage(&dir, data, &digest));
        assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(fs::metadata(dir.join("jlua")).unwrap().permissions().mode() & 0o777, 0o700);
        assert!(!stage(&dir, b"replacement", &digest));
        assert!(shell("clean\n", &dir, "other").status().unwrap().success());
        assert_eq!(fs::read(dir.join("jlua")).unwrap(), data);
        assert!(shell("clean\n", &dir, "owned").status().unwrap().success());
        assert!(!dir.exists());
    }
}
