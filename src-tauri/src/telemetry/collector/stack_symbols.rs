//! Resolve only against the summarizer's own, byte-identical image. A recording
//! never supplies a filesystem path, and this lookup never contacts a symbol server.
use joybug_core::interfaces::ModuleSymbol;
use sha2::{Digest, Sha256};
use std::{fs::File, path::Path, sync::LazyLock};

#[cfg(windows)]
static IMAGE: LazyLock<Option<File>> = LazyLock::new(|| {
    use std::os::windows::fs::OpenOptionsExt;
    const SHARE_READ_DELETE: u32 = 1 | 4;
    File::options().read(true).share_mode(SHARE_READ_DELETE).open(std::env::current_exe().ok()?).ok()
});

/// Take the file handle before Joybug's in-place updater can rename this exe.
/// Sharing DELETE allows the update; the handle keeps identifying the old file.
pub(crate) fn pin_stack_image() {
    #[cfg(windows)]
    LazyLock::force(&IMAGE);
}

/// Compare the loaded image's backing file object to the pinned handle. Another
/// process could already have replaced the path *before* this instance pinned
/// it. No path, timestamps, or source revision can establish that identity.
#[cfg(windows)]
fn is_loaded_image(file: &File) -> Option<bool> {
    use std::{ffi::c_void, os::windows::io::AsRawHandle, ptr::null};
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::{
        LibraryLoader::{GetModuleHandleA, GetProcAddress},
        Memory::{CreateFileMappingW, MapViewOfFile, UnmapViewOfFile, FILE_MAP_READ, PAGE_READONLY},
    };
    // NtAreMappedFilesTheSame(image view, data view) asks the memory manager
    // whether these views share a file. Resolve dynamically; fail closed if
    // unsupported. Only needed for the first opted-in local stack.
    type Compare = unsafe extern "system" fn(*const c_void, *const c_void) -> i32;
    unsafe {
        let ntdll = GetModuleHandleA(c"ntdll.dll".as_ptr().cast());
        let proc = GetProcAddress(ntdll, c"NtAreMappedFilesTheSame".as_ptr().cast())?;
        let compare: Compare = std::mem::transmute(proc);
        let module = GetModuleHandleA(null());
        if module.is_null() { return None; }
        let mapping = CreateFileMappingW(file.as_raw_handle(), null(), PAGE_READONLY, 0, 0, null());
        if mapping.is_null() { return None; }
        let view = MapViewOfFile(mapping, FILE_MAP_READ, 0, 0, 1);
        CloseHandle(mapping);
        if view.Value.is_null() { return None; }
        let same = compare(module.cast(), view.Value) == 0; // STATUS_SUCCESS
        UnmapViewOfFile(view);
        Some(same)
    }
}

fn stack_image() -> Option<File> {
    #[cfg(windows)]
    {
        let file = IMAGE.as_ref()?;
        if !is_loaded_image(file)? { return None; }
        file.try_clone().ok()
    }
    #[cfg(target_os = "linux")]
    { File::open("/proc/self/exe").ok() }
    #[cfg(not(any(windows, target_os = "linux")))]
    { None }
}

pub(crate) fn image_sha256() -> Option<String> {
    static SHA: LazyLock<Option<String>> = LazyLock::new(|| {
        let mut hash = Sha256::new();
        std::io::copy(&mut stack_image()?, &mut hash).ok()?;
        Some(format!("{:x}", hash.finalize()))
    });
    SHA.clone()
}

fn elf_symbols(bytes: &[u8], path: &Path) -> Option<Vec<ModuleSymbol>> {
    use joybug_core::elf::{debug_file, symbols::parse_elf_symbols_from_bytes};
    let elf = object::File::parse(bytes).ok()?;
    let build_id = debug_file::build_id(&elf).filter(|id| !id.is_empty());
    let debug_root = Path::new("/usr/lib/debug");
    // Same local search order as core's find_local, but do not commit to the
    // first *existing* cache entry: it can be stale, unreadable or stripped.
    let try_candidate = |candidate: &Path, crc: Option<u32>| {
        if candidate == path { return None; }
        let debug = std::fs::read(candidate).ok()?;
        let actual = debug_file::build_id(&object::File::parse(debug.as_slice()).ok()?);
        match (&build_id, actual) {
            (Some(want), Some(got)) if *want != got => return None,
            (Some(_), Some(_)) => {}
            _ if crc.is_none() => return None,
            _ => {}
        }
        if crc.is_some_and(|want| crc32fast::hash(&debug) != want) { return None; }
        let (symbols, _) = parse_elf_symbols_from_bytes(&debug, candidate).ok()?;
        symbols.iter().any(|symbol| symbol.is_function).then_some(symbols)
    };
    if let Some(id) = &build_id {
        use std::fmt::Write;
        let mut hex = String::with_capacity(id.len() * 2);
        for byte in id { let _ = write!(hex, "{byte:02x}"); }
        let (prefix, rest) = hex.split_at(2);
        let by_id = debug_root.join(".build-id").join(prefix).join(format!("{rest}.debug"));
        if let Some(symbols) = try_candidate(&by_id, None) { return Some(symbols); }
        let cache = std::env::var_os("DEBUGINFOD_CACHE_PATH").filter(|p| !p.is_empty()).map(std::path::PathBuf::from)
            .or_else(|| dirs::cache_dir().map(|dir| dir.join("debuginfod_client")));
        if let Some(symbols) = cache.and_then(|c| try_candidate(&c.join(hex).join("debuginfo"), None)) {
            return Some(symbols);
        }
    }
    if let (Some(dir), Some(link)) = (path.parent(), debug_file::debuglink(&elf)) {
        let candidates = [
            dir.join(&link.name),
            dir.join(".debug").join(&link.name),
            debug_root.join(dir.strip_prefix("/").unwrap_or(dir)).join(&link.name),
        ];
        if let Some(symbols) = candidates.iter().find_map(|p| try_candidate(p, Some(link.crc))) {
            return Some(symbols);
        }
    }
    parse_elf_symbols_from_bytes(bytes, path).ok().map(|(symbols, _)| symbols)
}

fn load(bytes: Vec<u8>, path: &Path) -> Option<Vec<ModuleSymbol>> {
    if bytes.starts_with(b"\x7fELF") { return elf_symbols(&bytes, path); }
    use joybug_core::static_pe::{load_pdb_for_image, PeImage};
    let pe = PeImage::from_bytes(path.to_str()?, bytes, None).ok()?;
    let id = pe.pdb_identifier().ok()?;
    // The name comes from the verified PE, not the recording. Validation is
    // GUID + age on the opened PDB, never a name-only match.
    let original = path.with_file_name(&id.name);
    load_pdb_for_image(&id, &original).ok().or_else(|| {
        let renamed = path.with_extension("pdb");
        (renamed != original).then(|| load_pdb_for_image(&id, &renamed).ok()).flatten()
    })
}

pub(super) struct Symbols {
    pub(super) status: &'static str,
    functions: Vec<ModuleSymbol>,
}

impl Symbols {
    pub(super) fn for_recording(expected: Option<&str>) -> Self {
        let mut result = Self { status: "image identity not recorded; RVAs only", functions: Vec::new() };
        let Some(expected) = expected else { return result };
        result.status = "matching image unavailable; RVAs only";
        let Ok(path) = std::env::current_exe() else { return result };
        #[cfg(target_os = "linux")]
        let source = Path::new("/proc/self/exe");
        #[cfg(not(target_os = "linux"))]
        let source = path.as_path();
        if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) { return result; }
        let Ok(bytes) = std::fs::read(source) else { return result };
        result.load_verified(bytes, &path, expected)
    }

    // Hash exactly the buffer passed to the parser (no reopen-by-path race).
    fn load_verified(mut self, bytes: Vec<u8>, path: &Path, expected: &str) -> Self {
        if format!("{:x}", Sha256::digest(&bytes)) != expected { return self; }
        self.status = "exact image, no matching local function symbols; RVAs only";
        if let Some(mut symbols) = load(bytes, path) {
            symbols.retain(|s| s.is_function);
            if !symbols.is_empty() {
                symbols.sort_unstable_by_key(|s| s.rva);
                self.status = "exact image, nearest local function symbols";
                self.functions = symbols;
            }
        }
        self
    }

    pub(super) fn nearest(&self, rva: u64) -> Option<(&str, u64)> {
        let index = self.functions.partition_point(|s| u64::from(s.rva) <= rva).checked_sub(1)?;
        let symbol = &self.functions[index];
        Some((&symbol.name, rva - u64::from(symbol.rva)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn pinned_handle_must_back_the_loaded_image() {
        let this_exe = File::open(std::env::current_exe().unwrap()).unwrap();
        assert_eq!(is_loaded_image(&this_exe), Some(true));
        let other = tempfile::tempfile().unwrap();
        other.set_len(4096).unwrap();
        assert_eq!(is_loaded_image(&other), Some(false));
    }

    #[test]
    fn source_revision_cannot_substitute_for_a_matching_image_hash() {
        let bytes = b"not an image";
        let digest = format!("{:x}", Sha256::digest(bytes));
        for (input, matched) in [(bytes.as_slice(), true), (&b"different build"[..], false)] {
            let symbols = Symbols { status: "not verified", functions: vec![] }
                .load_verified(input.to_vec(), Path::new("joybug"), &digest);
            assert_eq!(symbols.status.starts_with("exact image"), matched);
            assert_eq!(symbols.nearest(42), None);
        }
    }
}
