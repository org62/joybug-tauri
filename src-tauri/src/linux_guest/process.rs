//! Finite provider commands. stdin, stdout and stderr must make progress independently:
//! an early loader error can fill stderr while the host is still writing the payload.
use std::{ffi::OsStr, io::{self, Read}, process::{Command, Stdio}, time::Duration};
use tokio::{io::{AsyncRead, AsyncReadExt, AsyncWriteExt}, process::Child, sync::watch};

use super::Payload;

pub(super) const PROBE: Duration = Duration::from_secs(15);
pub(super) const STDERR_LIMIT: usize = 8192;

pub(super) fn command(program: impl AsRef<OsStr>) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW, including the long-lived relay.
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    cmd
}

pub(super) fn spawn(stage: &str, cmd: Command) -> Result<Child, String> {
    let program = cmd.get_program().to_string_lossy().into_owned();
    tokio::process::Command::from(cmd).kill_on_drop(true).spawn()
        .map_err(|e| format!("{stage}: cannot start {program}: {e}"))
}

pub(super) async fn cancelled(mut rx: watch::Receiver<bool>) {
    let _ = rx.wait_for(|&stop| stop).await;
}

pub(super) async fn diagnostic(mut stream: impl AsyncRead + Unpin) -> Vec<u8> {
    let mut tail = Vec::new();
    let mut block = [0u8; 4096];
    while let Ok(count) = stream.read(&mut block).await {
        if count == 0 { break; }
        let discard = (tail.len() + count).saturating_sub(STDERR_LIMIT);
        if discard != 0 { tail.drain(..discard); }
        tail.extend_from_slice(&block[..count]);
    }
    tail
}

pub(super) fn text(bytes: &[u8]) -> Result<String, String> {
    // wsl.exe normally writes UTF-16LE without a BOM, but WSL_UTF8 and newer versions
    // can produce UTF-8. Newlines in UTF-16 contain a zero byte even in non-Latin locales.
    if bytes.starts_with(&[0xff, 0xfe]) || bytes.contains(&0) {
        let bytes = bytes.strip_prefix(&[0xff, 0xfe]).unwrap_or(bytes);
        if bytes.len() % 2 != 0 { return Err("Truncated UTF-16 CLI output".into()); }
        String::from_utf16(&bytes.chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect::<Vec<_>>())
            .map_err(|_| "Invalid UTF-16 CLI output".into())
    } else {
        String::from_utf8(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes).to_vec())
            .map_err(|_| "Invalid UTF-8 CLI output".into())
    }
}

pub(super) fn error_tail(bytes: &[u8]) -> String {
    text(bytes).unwrap_or_else(|_| String::from_utf8_lossy(bytes).into_owned()).trim().to_owned()
}

pub(super) async fn reap(child: &mut Child) {
    // kill_on_drop is a fallback, not our normal reaping mechanism.
    let _ = child.start_kill();
    let _ = child.wait().await;
}

pub(super) async fn run(stage: &str, mut cmd: Command, input: Option<Payload>, limit: Duration, stop: &watch::Sender<bool>) -> Result<Vec<u8>, String> {
    if *stop.borrow() { return Err(format!("{stage}: cancelled")); }
    if input.is_some() { cmd.stdin(Stdio::piped()); }
    let mut child = spawn(stage, cmd)?;
    let mut stdin = child.stdin.take();
    let stdout = child.stdout.take().expect("provider stdout piped");
    let stderr = child.stderr.take().expect("provider stderr piped");
    let send = async move {
        if let Some((gzip, expected, _)) = input {
            let mut pipe = stdin.take().expect("payload stdin piped");
            let mut decoder = flate2::read::GzDecoder::new(gzip);
            let mut block = vec![0u8; 64 * 1024];
            let mut written = 0u64;
            loop {
                let n = decoder.read(&mut block)?;
                if n == 0 { break; }
                written += n as u64;
                if written > expected { return Err(io::Error::other("embedded helper exceeds expected length")); }
                pipe.write_all(&block[..n]).await?;
            }
            if written != expected { return Err(io::Error::other("truncated embedded helper")); }
            pipe.shutdown().await?;
        }
        Ok::<_, io::Error>(())
    };
    let receive = async move {
        const MAX_LIST: usize = 4 << 20;
        let mut data = Vec::new();
        stdout.take(MAX_LIST as u64 + 1).read_to_end(&mut data).await?;
        if data.len() > MAX_LIST { return Err(io::Error::other("provider output exceeds 4 MiB")); }
        Ok::<_, io::Error>(data)
    };
    let result = tokio::select! {
        biased;
        _ = cancelled(stop.subscribe()) => Err(format!("{stage}: cancelled")),
        _ = tokio::time::sleep(limit) => Err(format!("{stage}: timed out after {} s", limit.as_secs())),
        result = async { tokio::join!(child.wait(), send, receive, diagnostic(stderr)) } => Ok(result),
    };
    let (status, sent, data, tail) = match result {
        Ok(result) => result,
        Err(e) => { reap(&mut child).await; return Err(e); }
    };
    let status = status.map_err(|e| format!("{stage}: waiting for provider: {e}"))?;
    let data = data.map_err(|e| format!("{stage}: reading output: {e}"))?;
    if !status.success() {
        // wsl.exe also writes some of its launch errors to stdout.
        let detail = if tail.is_empty() { error_tail(&data[..data.len().min(STDERR_LIMIT)]) } else { error_tail(&tail) };
        return Err(format!("{stage}: provider {status}: {detail}"));
    }
    sent.map_err(|e| format!("{stage}: writing helper: {e}"))?;
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn missing_cli_is_an_error_with_its_stage() {
        let program = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string()).join("no-cli");
        let error = run("Find provider", command(program), None, PROBE, &watch::channel(false).0).await.unwrap_err();
        assert!(error.contains("Find provider: cannot start"), "{error}");
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn cancellation_reaps_the_exact_child_before_return() {
        let temp = tempfile::tempdir().unwrap();
        let fifo = temp.path().join("ready");
        assert!(Command::new("mkfifo").arg(&fifo).status().unwrap().success());
        let mut cmd = command("/bin/sh");
        // The first open synchronizes with the test. The second blocks until cancellation,
        // without time-based test synchronization or a real provider.
        cmd.args(["-c", "printf '%s\\n' \"$$\" > \"$1\"; exec cat \"$1\"", "test"]).arg(&fifo);
        let stop = watch::channel(false).0;
        let signal = stop.clone();
        let task = tokio::spawn(async move { run("Probe", cmd, None, PROBE, &signal).await });
        let pid: u32 = tokio::task::spawn_blocking(move || std::fs::read_to_string(fifo))
            .await.unwrap().unwrap().trim().parse().unwrap();
        stop.send_replace(true);
        assert!(task.await.unwrap().unwrap_err().contains("cancelled"));
        assert!(!std::path::Path::new(&format!("/proc/{pid}")).exists(), "cancel left an unreaped provider");
    }
}
