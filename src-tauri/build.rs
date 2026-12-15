use std::env;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

use flate2::bufread::GzDecoder;
use sha2::{Digest, Sha256};

fn main() {
    // The app icon is embedded into the Windows executable as a resource by
    // tauri_build, but tauri_build emits no `rerun-if-changed` covering the
    // icon files themselves. Without this line, regenerating `src-tauri/icons`
    // (e.g. `npx tauri icon logo.png`) leaves cargo's cached build-script
    // output untouched, so every later build — `cargo build` and
    // `npm run tauri build` alike — keeps embedding the *previous* icon while
    // still happily recompiling the crate. The only other way out is
    // `cargo clean -p joybug-tauri`, which is easy to forget and costs a full
    // rebuild.
    println!("cargo:rerun-if-changed=icons");

    build_id();
    linux_guest_payload();
    tauri_build::build();

    // Let the library test harness link Tauri's generated resource.lib too.
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        println!("cargo:rustc-link-search=native={}", env::var("OUT_DIR").unwrap());
    }
}

/// Embed the *verified copy* of the helper, not a reference to the artifact path
/// (which need not exist on the machine running Joybug).
fn linux_guest_payload() {
    const INPUT: &str = "JOYBUG_LINUX_GUEST_PAYLOAD";
    println!("cargo:rerun-if-env-changed={INPUT}");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let definition = out.join("linux_guest_payload.rs");
    let supported = env::var("CARGO_CFG_TARGET_ARCH").unwrap() == "x86_64"
        && matches!(env::var("CARGO_CFG_TARGET_OS").unwrap().as_str(), "linux" | "windows");
    let Some(path) = env::var_os(INPUT).filter(|_| supported) else {
        fs::write(definition, "None").unwrap();
        return;
    };

    let path = Path::new(&path);
    let checksum = path.with_extension("sha256");
    for input in [path, &checksum] {
        println!("cargo:rerun-if-changed={}", input.display());
    }
    let (length, hash) = verify_payload(path, &checksum, &out)
        .unwrap_or_else(|e| panic!("invalid {INPUT} at {}: {e}", path.display()));
    fs::write(definition, format!(
        r#"Some((include_bytes!(concat!(env!("OUT_DIR"), "/linux_guest.gz")), {length}, "{hash}"))"#
    )).unwrap();
}

fn verify_payload(path: &Path, checksum: &Path, out: &Path) -> Result<(u64, String), Box<dyn std::error::Error>> {
    const LIMIT: u64 = 512 * 1024 * 1024;
    if fs::metadata(path)?.len() > LIMIT {
        return Err("compressed helper exceeds 512 MiB".into());
    }
    let copy = out.join("linux_guest.gz");
    fs::copy(path, &copy)?;
    let mut elf = GzDecoder::new(BufReader::new(File::open(copy)?));
    let mut header = [0u8; 64];
    elf.read_exact(&mut header)?;
    // ELF64, little-endian, current version, executable or PIE, EM_X86_64.
    if &header[..7] != b"\x7fELF\x02\x01\x01"
        || !matches!(u16::from_le_bytes([header[16], header[17]]), 2 | 3)
        || u16::from_le_bytes([header[18], header[19]]) != 62
    {
        return Err("expected a Linux x86-64 ELF executable".into());
    }
    let mut length = header.len() as u64;
    let mut hash = Sha256::new();
    hash.update(header);
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = elf.read(&mut buf)?;
        if n == 0 { break; }
        length += n as u64;
        if length > LIMIT { return Err("helper exceeds 512 MiB".into()); }
        hash.update(&buf[..n]);
    }
    if !elf.into_inner().fill_buf()?.is_empty() {
        return Err("unexpected data after gzip member".into());
    }
    let hash = format!("{:x}", hash.finalize());
    let expected = fs::read_to_string(checksum)
        .map_err(|e| format!("reading {}: {e}", checksum.display()))?;
    if expected.split_ascii_whitespace().next() != Some(hash.as_str()) {
        return Err(format!("uncompressed SHA-256 does not match {}", checksum.display()).into());
    }
    Ok((length, hash))
}

/// `JOYBUG_BUILD_ID` for the telemetry run line: which code this exe is, even
/// for a local build that reports version 0.0.0. `<app commit>[+<diff hash>]
/// core <core commit>[+<diff hash>] <build time>`; the diff hash tells two
/// builds of the same commit with different uncommitted changes apart.
fn build_id() {
    // Whatever goes into the exe: the build id is recomputed with it.
    for path in ["src", "../src", "../external/joybug-core/src", "../.git/HEAD", "../.git/index", "../.git/modules/external/joybug-core/HEAD", "../.git/modules/external/joybug-core/index"] {
        println!("cargo:rerun-if-changed={path}");
    }
    let git = |dir: &str, args: &[&str]| -> Option<Vec<u8>> {
        let out = std::process::Command::new("git").arg("-C").arg(dir).args(args).output().ok()?;
        out.status.success().then_some(out.stdout)
    };
    let describe = |dir: &str| -> String {
        let Some(commit) = git(dir, &["rev-parse", "--short=10", "HEAD"]) else { return "unknown".into() };
        let commit = String::from_utf8_lossy(&commit).trim().to_string();
        let diff = git(dir, &["diff", "HEAD"]).unwrap_or_default();
        let untracked = git(dir, &["ls-files", "--others", "--exclude-standard"]).unwrap_or_default();
        if diff.is_empty() && untracked.is_empty() {
            return commit;
        }
        // FNV-1a over the uncommitted changes.
        let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
        for b in diff.iter().chain(&untracked) {
            hash ^= *b as u64;
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
        format!("{commit}+{:08x}", hash as u32)
    };
    let built = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    println!("cargo:rustc-env=JOYBUG_BUILD_ID={} core {} @{built}", describe(".."), describe("../external/joybug-core"));
}
