use std::{collections::HashMap, process::Command};
use serde::Deserialize;
use tokio::sync::watch;

use super::{process::{command, run, text, PROBE}, GuestProvider, LinuxGuest};

fn context_ok(name: &str) -> bool {
    name.len() <= 255 && name.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.+-".contains(&b))
}
fn id_ok(s: &str) -> bool { s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) }
fn distro_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 255 && s.trim() == s && !s.starts_with('-')
        && !s.chars().any(|c| c.is_control() || matches!(c, '/' | '\\' | '"'))
        && !docker_distro(s)
}
fn docker_distro(s: &str) -> bool { s.eq_ignore_ascii_case("docker-desktop") || s.eq_ignore_ascii_case("docker-desktop-data") }

impl LinuxGuest {
    /// Pure syntax validation; restoring a saved definition never probes or starts a guest.
    pub fn validate(&self) -> Result<(), String> {
        match self {
            Self::Docker { context, container_id, container_name } => {
                if !context_ok(context) { return Err("Invalid Docker context name".into()); }
                if !id_ok(container_id) { return Err("Docker requires the full 64-digit lowercase container ID".into()); }
                if container_name.len() > 1024 || container_name.chars().any(char::is_control) { return Err("Invalid Docker container display name".into()); }
            }
            Self::Wsl { distribution } if !distro_ok(distribution) => return Err("Invalid WSL distribution name".into()),
            Self::Wsl { .. } => (),
        }
        Ok(())
    }
}

pub(super) async fn probe(stage: &str, cmd: Command, stop: &watch::Sender<bool>) -> Result<String, String> {
    text(&run(stage, cmd, None, PROBE, stop).await?).map_err(|e| format!("{stage}: {e}"))
}
fn docker_metadata(args: &[&str]) -> Command {
    let mut cmd = command("docker");
    cmd.args(args);
    cmd
}

/// `--context name` is NOT a pin: every docker invocation rereads the mutable context
/// store. Inspect the selected context once, then give all daemon operations exactly its
/// local endpoint. This also handles the virtual "default" context without creating or
/// editing any Docker configuration files.
pub(super) struct LocalEndpoint(String);

impl LocalEndpoint {
    fn docker(&self, args: &[&str]) -> Command {
        let mut cmd = command("docker");
        cmd.env_remove("DOCKER_CONTEXT").env_remove("DOCKER_HOST")
            .env_remove("DOCKER_TLS").env_remove("DOCKER_TLS_VERIFY").env_remove("DOCKER_CERT_PATH");
        cmd.args(["--host", &self.0]).args(args);
        cmd
    }
}
fn local_endpoint(host: &str) -> bool {
    host.strip_prefix("unix://").is_some_and(|path| path.starts_with('/') && !path.starts_with("//") && !path.contains('\\') && !path.chars().any(char::is_control) && path.len() > 1)
        || host.strip_prefix("npipe:////./pipe/").is_some_and(|name| !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)) && name != ".." && name != ".")
}
async fn bind_engine(context: &str, stop: &watch::Sender<bool>) -> Result<LocalEndpoint, String> {
    if !context_ok(context) { return Err("Docker returned an invalid context name".into()); }
    let endpoint = probe("Inspect Docker context", docker_metadata(&["context", "inspect", "--format", "{{(index .Endpoints \"docker\").Host}}", context]), stop).await?;
    let host = endpoint.trim();
    if !local_endpoint(host) { return Err(format!("Docker context {context} is not a local Unix socket or named pipe")); }
    if let Some(overridden) = std::env::var_os("DOCKER_HOST").filter(|s| !s.is_empty()) {
        if overridden != std::ffi::OsStr::new(host) { return Err(format!("DOCKER_HOST differs from context {context}; unset it or select its named local context")); }
    }
    let endpoint = LocalEndpoint(host.to_owned());
    // `docker info` also executes metadata probes for installed CLI plugins before it
    // contacts the daemon. The server version API gives the required OS/ABI directly.
    let info = probe("Contact Docker engine", endpoint.docker(&["version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"]), stop).await?;
    check_abi("Docker engine", info.trim())?;
    Ok(endpoint)
}
fn check_abi(what: &str, abi: &str) -> Result<(), String> {
    if matches!(abi, "linux/amd64" | "linux/x86_64") { Ok(()) }
    else { Err(format!("Unsupported {what}: {abi}; native Linux x86-64 is required")) }
}
async fn containers(stop: &watch::Sender<bool>) -> Result<Vec<LinuxGuest>, String> {
    let name = probe("Find current Docker context", docker_metadata(&["context", "show"]), stop).await?;
    let context = name.trim();
    let endpoint = bind_engine(context, stop).await?;
    let rows = probe("List running Docker containers", endpoint.docker(&["ps", "--no-trunc", "--format", "{{json .}}"]), stop).await?;
    parse_containers(context, &rows)
}
fn parse_containers(context: &str, rows: &str) -> Result<Vec<LinuxGuest>, String> {
    #[derive(Deserialize)]
    struct Row { #[serde(rename="ID")] id: String, #[serde(rename="Names")] names: String }
    rows.lines().filter(|l| !l.trim().is_empty()).map(|line| {
        let row: Row = serde_json::from_str(line).map_err(|e| format!("Invalid Docker container list: {e}"))?;
        let selector = LinuxGuest::Docker { context: context.to_owned(), container_id: row.id, container_name: row.names };
        selector.validate()?;
        Ok(selector)
    }).collect()
}

#[cfg(windows)]
fn wsl() -> Result<Command, String> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt, path::PathBuf};
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
    let mut buf = [0u16; 260];
    let len = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if len == 0 || len >= buf.len() { return Err("Cannot locate Windows system directory for wsl.exe".into()); }
    Ok(command(PathBuf::from(OsString::from_wide(&buf[..len])).join("wsl.exe")))
}
#[cfg(not(windows))]
fn wsl() -> Result<Command, String> { Err("WSL requires a Windows x64 desktop".into()) }
fn wsl_args(args: &[&str]) -> Result<Command, String> { let mut cmd = wsl()?; cmd.args(args); Ok(cmd) }

/// Use registered names from --quiet; neither the headings nor the localized, potentially
/// multi-word state in --verbose are identifiers. The longest complete name wins.
fn versions(quiet: &str, verbose: &str) -> Result<Vec<(String, u32)>, String> {
    let mut names: Vec<_> = quiet.lines().map(str::trim).filter(|s| !s.is_empty() && !docker_distro(s)).collect();
    if names.iter().any(|name| !distro_ok(name)) { return Err("WSL reported an invalid registered name".into()); }
    names.sort_by_key(|s| std::cmp::Reverse(s.len()));
    let mut seen = HashMap::new();
    for row in verbose.lines() {
        let row = row.trim();
        let row = row.strip_prefix('*').filter(|s| s.starts_with(char::is_whitespace)).map(str::trim_start).unwrap_or(row);
        let Some((before, version)) = row.rsplit_once(char::is_whitespace) else { continue };
        let Ok(version) = version.parse::<u32>() else { continue };
        if let Some(&name) = names.iter().find(|&&s| before.strip_prefix(s).is_some_and(|rest| rest.starts_with(char::is_whitespace) && !rest.trim().is_empty())) {
            if seen.insert(name, version).is_some() { return Err(format!("Ambiguous WSL version for {name}")); }
        }
    }
    names.into_iter().map(|name| seen.remove(name).map(|v| (name.to_owned(), v)).ok_or_else(|| format!("Cannot determine WSL version for {name}; refresh the distribution list"))).collect()
}
async fn distributions(stop: &watch::Sender<bool>) -> Result<Vec<(String, u32)>, String> {
    let quiet = probe("List registered WSL distributions", wsl_args(&["--list", "--quiet"] )?, stop).await?;
    if quiet.trim().is_empty() { return Ok(Vec::new()); }
    let verbose = probe("Inspect WSL versions", wsl_args(&["--list", "--verbose"] )?, stop).await?;
    versions(&quiet, &verbose)
}
pub(super) async fn list(provider: GuestProvider, stop: &watch::Sender<bool>) -> Result<Vec<LinuxGuest>, String> {
    match provider {
        GuestProvider::Docker => containers(stop).await,
        GuestProvider::Wsl => Ok(distributions(stop).await?.into_iter().filter(|(_,v)| *v == 2).map(|(distribution,_)| LinuxGuest::Wsl { distribution }).collect()),
    }
}

pub(super) enum PinnedGuest {
    Docker { endpoint: LocalEndpoint, id: String },
    Wsl { distribution: String },
}

pub(super) async fn bind(target: &LinuxGuest, stop: &watch::Sender<bool>) -> Result<PinnedGuest, String> {
    target.validate()?;
    match target {
        LinuxGuest::Docker { context, container_id, .. } => {
            let endpoint = bind_engine(context, stop).await?;
            let state = probe("Inspect selected Docker container", endpoint.docker(&["container", "inspect", "--format", "{{.Id}} {{.State.Running}} {{.Image}}", container_id]), stop).await?;
            let fields: Vec<_> = state.split_ascii_whitespace().collect();
            if fields.len() != 3 || fields[0] != container_id { return Err("Docker did not return the selected full container ID".into()); }
            if fields[1] != "true" { return Err(format!("Selected container {container_id} is not running")); }
            if !fields[2].strip_prefix("sha256:").is_some_and(id_ok) { return Err("Docker reported an invalid image ID".into()); }
            let arch = probe("Inspect container image architecture", endpoint.docker(&["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", fields[2]]), stop).await?;
            check_abi("container image", arch.trim())?;
            Ok(PinnedGuest::Docker { endpoint, id: container_id.clone() })
        }
        LinuxGuest::Wsl { distribution } => match distributions(stop).await?.into_iter().find(|(name,_)| name == distribution) {
            Some((_, 2)) => Ok(PinnedGuest::Wsl { distribution: distribution.clone() }),
            Some((_, version)) => Err(format!("{distribution} is WSL {version}; WSL 2 is required")),
            None => Err(format!("WSL distribution {distribution} is no longer registered")),
        },
    }
}

pub(super) async fn running_for_cleanup(target: &PinnedGuest, stop: &watch::Sender<bool>) -> Result<bool, String> {
    match target {
        PinnedGuest::Wsl { distribution } => {
            let running = probe("Check running WSL distributions", wsl_args(&["--list", "--running", "--quiet"])?, stop).await?;
            Ok(running.lines().any(|name| name.trim() == distribution))
        }
        // docker exec cannot wake a container and will use the original local endpoint.
        PinnedGuest::Docker { .. } => Ok(true),
    }
}

/// The only construction site for guest exec; no command text is interpreted on the host.
pub(super) fn exec(target: &PinnedGuest) -> Result<Command, String> {
    match target {
        PinnedGuest::Docker { endpoint, id } => Ok(endpoint.docker(&["exec", "-i", id])),
        PinnedGuest::Wsl { distribution } => wsl_args(&["--distribution", distribution, "--cd", "~", "--exec"]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn empty_docker_list_is_success_but_bad_rows_are_not() {
        assert!(parse_containers("default", "\n").unwrap().is_empty());
        assert!(parse_containers("default", r#"{"ID":"abcd","Names":"box"}"#).is_err());
        assert!(parse_containers("default", "provider warning").is_err());
        let id = "a".repeat(64);
        let row = serde_json::json!({"ID": id, "Names": "friendly-hint"}).to_string();
        let selected = parse_containers("local", &row).unwrap().pop().unwrap();
        assert!(matches!(selected, LinuxGuest::Docker { container_id, .. } if container_id == id));
        let host = "unix:///run/user/1000/docker.sock";
        let pinned = PinnedGuest::Docker { endpoint: LocalEndpoint(host.into()), id: id.clone() };
        let cmd = exec(&pinned).unwrap();
        assert_eq!(cmd.get_args().collect::<Vec<_>>(), ["--host", host, "exec", "-i", &id]);
        assert!(cmd.get_envs().any(|(key, value)| key == "DOCKER_CONTEXT" && value.is_none()));
    }
    #[test]
    fn local_socket_only() {
        for ok in ["unix:///var/run/docker.sock", "npipe:////./pipe/dockerDesktopLinuxEngine"] { assert!(local_endpoint(ok)); }
        for bad in ["tcp://localhost:2375", "ssh://localhost", "unix://remote/run/socket", "unix:////server/path", "npipe:////host/pipe/docker_engine", "npipe:////./pipe/../server"] { assert!(!local_endpoint(bad)); }
    }
    #[test]
    fn wsl_names_are_complete_and_localization_independent() {
        let rows = versions("Dev\r\nDev Box\r\nfoo bar\r\ndocker-desktop\r\n", " NOMBRE ESTADO VERSIÓN\n* Dev Box   En ejecución   2\n  Dev Otro estado 1\n foo bar  Detenida 2\n docker-desktop Running 2\n").unwrap();
        assert!(rows.contains(&("Dev".into(),1))); assert!(rows.contains(&("Dev Box".into(),2))); assert!(rows.contains(&("foo bar".into(),2))); assert_eq!(rows.len(),3);
        assert!(versions("missing", "notmissing Running 2").is_err());
        assert_eq!(versions("", "").unwrap(), vec![]);
    }
    #[test]
    fn rejects_unpinned_or_option_like_selectors_and_foreign_images() {
        assert!(!id_ok("f65476")); assert!(id_ok(&"a".repeat(64))); assert!(!context_ok("--host"));
        assert!(!distro_ok("--system")); assert!(!distro_ok("DOCKER-Desktop-Data")); assert!(!distro_ok("other\nname"));
        assert!(check_abi("test", "linux/arm64").is_err()); assert!(check_abi("test", "windows/amd64").is_err());
    }
    #[test]
    fn decodes_utf16_without_bom() {
        let name = "Dév boîte\r\n";
        let bytes: Vec<_> = name.encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert_eq!(text(&bytes).unwrap(), name); assert_eq!(text(name.as_bytes()).unwrap(), name);
        assert!(text(&[b'a',0,b'b']).is_err());
    }
}
