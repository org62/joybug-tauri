//! A raw document owns a single open handle. Neither paging nor saving reopens
//! its path, and the only buffers are the bounded ranges crossing IPC.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{de, Deserialize, Serialize};
use tauri::State;

use super::{parse_hex_u64, run_blocking};
use crate::error::{Error, Result};

const MAX_BYTES: usize = 64 * 1024;
const TOO_LARGE: &str = "A file request cannot exceed 64 KiB";
const NOT_REGULAR: &str = "Open a regular file, not a directory, device or pipe";

#[derive(Default, Clone)]
pub struct RawFilesState {
    registry: Arc<Mutex<Registry>>,
}

#[derive(Default)]
struct Registry {
    generation: u64,
    files: HashMap<String, Arc<RawFile>>,
}

struct RawFile {
    handle: Mutex<Option<File>>,
    retired: AtomicBool,
    length: u64,
    writable: bool,
}

#[derive(Serialize)]
pub struct RawFileInfo {
    id: String,
    path: String,
    length: String,
    writable: bool,
}

fn closed() -> Error {
    Error::InvalidParameter("File is not open".into())
}

fn changed() -> Error {
    Error::InvalidParameter("The file changed size. Reopen it to continue.".into())
}

fn io_error(error: io::Error) -> Error {
    Error::InvalidParameter(error.to_string())
}

impl RawFilesState {
    fn generation(&self) -> u64 {
        self.registry.lock().unwrap().generation
    }

    pub(crate) fn retire_page(&self) {
        let files = {
            let mut registry = self.registry.lock().unwrap();
            registry.generation += 1;
            for file in registry.files.values() {
                file.retired.store(true, Ordering::Release);
            }
            std::mem::take(&mut registry.files)
        };
        // An active worker holds the last reference until its I/O finishes.
        drop(files);
    }

    fn open(&self, path: String, generation: u64) -> Result<RawFileInfo> {
        let file = Arc::new(RawFile::open(Path::new(&path))?);
        let info = RawFileInfo {
            id: uuid::Uuid::new_v4().to_string(),
            path,
            length: format!("{:#x}", file.length),
            writable: file.writable,
        };
        let mut registry = self.registry.lock().unwrap();
        if registry.generation != generation {
            return Err(closed());
        }
        registry.files.insert(info.id.clone(), file);
        Ok(info)
    }

    fn get(&self, id: &str) -> Result<Arc<RawFile>> {
        self.registry.lock().unwrap().files.get(id).cloned().ok_or_else(closed)
    }

    fn close(&self, id: &str) -> Result<()> {
        let file = {
            let mut registry = self.registry.lock().unwrap();
            let file = registry.files.remove(id).ok_or_else(closed)?;
            file.retired.store(true, Ordering::Release);
            file
        };
        // Wait out any active I/O without holding the registry lock. A worker
        // that captured this Arc but hasn't started yet must not keep writing.
        file.handle.lock().unwrap().take();
        Ok(())
    }
}

// On Windows even a metadata query can open a device. Exclude the device
// namespaces, remote pipe shares and DOS device aliases before probing.
#[cfg(windows)]
fn device_path(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    if let Some(Component::Prefix(prefix)) = path.components().next() {
        match prefix.kind() {
            Prefix::DeviceNS(_) | Prefix::Verbatim(_) => return true,
            Prefix::UNC(_, share) | Prefix::VerbatimUNC(_, share) => {
                if share.eq_ignore_ascii_case("pipe") || share.eq_ignore_ascii_case("mailslot") {
                    return true;
                }
            }
            _ => {}
        }
    }
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else { return false };
    let base = name.split(['.', ':']).next().unwrap().trim_end_matches(' ');
    ["CON", "CONIN$", "CONOUT$", "PRN", "AUX", "NUL"].iter().any(|s| base.eq_ignore_ascii_case(s))
        || base.strip_suffix(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '¹', '²', '³'])
            .is_some_and(|s| s.eq_ignore_ascii_case("COM") || s.eq_ignore_ascii_case("LPT"))
}

impl RawFile {
    fn open(path: &Path) -> Result<Self> {
        #[cfg(windows)]
        if device_path(path) {
            return Err(Error::InvalidParameter(NOT_REGULAR.into()));
        }
        let meta = fs::metadata(path).map_err(io_error)?;
        if !meta.is_file() {
            return Err(Error::InvalidParameter(NOT_REGULAR.into()));
        }
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::OpenOptionsExt;
            // The path could have been replaced by a FIFO after metadata().
            options.custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY);
        }
        let writable = !meta.permissions().readonly();
        let (file, writable) = match options.write(writable).open(path) {
            Ok(file) => (file, writable),
            Err(_) if writable => (options.write(false).open(path).map_err(io_error)?, false),
            Err(error) => return Err(io_error(error)),
        };
        let meta = file.metadata().map_err(io_error)?;
        if !meta.is_file() {
            return Err(Error::InvalidParameter(NOT_REGULAR.into()));
        }
        Ok(Self {
            handle: Mutex::new(Some(file)),
            retired: AtomicBool::new(false),
            length: meta.len(),
            writable,
        })
    }

    fn with_handle<T>(&self, f: impl FnOnce(&mut File) -> Result<T>) -> Result<T> {
        let mut guard = self.handle.lock().unwrap();
        if self.retired.load(Ordering::Acquire) {
            return Err(closed());
        }
        let file = guard.as_mut().ok_or_else(closed)?;
        f(file)
    }

    fn check_length(&self, file: &File) -> Result<()> {
        if file.metadata().map_err(io_error)?.len() != self.length {
            return Err(changed());
        }
        Ok(())
    }

    fn read(&self, offset: u64, size: usize) -> Result<Vec<u8>> {
        if size > MAX_BYTES {
            return Err(Error::InvalidParameter(TOO_LARGE.into()));
        }
        self.with_handle(|file| {
            self.check_length(file)?;
            let count = self.length.saturating_sub(offset).min(size as u64) as usize;
            if count == 0 {
                return Ok(Vec::new());
            }
            file.seek(SeekFrom::Start(offset)).map_err(io_error)?;
            let mut bytes = vec![0; count];
            file.read_exact(&mut bytes).map_err(|e| match e.kind() {
                io::ErrorKind::UnexpectedEof => changed(),
                _ => io_error(e),
            })?;
            Ok(bytes)
        })
    }

    fn write(&self, offset: u64, data: &RawFileBytes) -> Result<()> {
        self.with_handle(|file| {
            if !self.writable {
                return Err(Error::InvalidParameter("The file is read-only".into()));
            }
            if offset.checked_add(data.0.len() as u64).is_none_or(|end| end > self.length) {
                return Err(Error::InvalidParameter("A write cannot extend the file".into()));
            }
            file.seek(SeekFrom::Start(offset)).map_err(io_error)?;
            // Check immediately before writing. A different process can still
            // race the syscall; regular files don't offer conditional writes.
            self.check_length(file)?;
            file.write_all(&data.0).map_err(io_error)?;
            self.check_length(file)
        })
    }
}

/// Same number-array wire format as Vec<u8>, but reject oversized arrays
/// before serde can reserve a second, unbounded buffer for the command.
pub struct RawFileBytes(Vec<u8>);

impl<'de> Deserialize<'de> for RawFileBytes {
    fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        struct Bytes;
        impl<'de> de::Visitor<'de> for Bytes {
            type Value = RawFileBytes;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("an array of up to 64 KiB of bytes")
            }

            fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> std::result::Result<Self::Value, A::Error> {
                let size = seq.size_hint().unwrap_or(0);
                if size > MAX_BYTES {
                    return Err(de::Error::custom(TOO_LARGE));
                }
                let mut data = Vec::with_capacity(size);
                while let Some(byte) = seq.next_element()? {
                    if data.len() == MAX_BYTES {
                        return Err(de::Error::custom(TOO_LARGE));
                    }
                    data.push(byte);
                }
                Ok(RawFileBytes(data))
            }
        }
        deserializer.deserialize_seq(Bytes)
    }
}

#[tauri::command]
pub async fn raw_file_open(path: String, raw_files: State<'_, RawFilesState>) -> Result<RawFileInfo> {
    let files = raw_files.inner().clone();
    let generation = files.generation();
    run_blocking(move || files.open(path, generation)).await
}

#[tauri::command]
pub async fn raw_file_read(
    id: String,
    offset: String,
    size: usize,
    raw_files: State<'_, RawFilesState>,
) -> Result<tauri::ipc::Response> {
    let offset = parse_hex_u64(&offset, "file offset")?;
    let file = raw_files.get(&id)?;
    let bytes = run_blocking(move || file.read(offset, size)).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn raw_file_write(
    id: String,
    offset: String,
    data: RawFileBytes,
    raw_files: State<'_, RawFilesState>,
) -> Result<()> {
    let offset = parse_hex_u64(&offset, "file offset")?;
    let file = raw_files.get(&id)?;
    run_blocking(move || file.write(offset, &data)).await
}

#[tauri::command]
pub async fn raw_file_close(id: String, raw_files: State<'_, RawFilesState>) -> Result<()> {
    let files = raw_files.inner().clone();
    run_blocking(move || files.close(&id)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::TempDir;

    #[test]
    fn empty_and_partial_reads_do_not_seek_past_eof() {
        let dir = TempDir::new("raw-file");
        let empty = RawFile::open(&dir.file("empty", b"")).unwrap();
        assert!(empty.read(0, MAX_BYTES).unwrap().is_empty());
        assert!(empty.write(0, &RawFileBytes(vec![1])).is_err());
        assert_eq!(fs::metadata(dir.0.join("empty")).unwrap().len(), 0);

        let file = RawFile::open(&dir.file("odd", b"abcde")).unwrap();
        assert_eq!(file.read(2, 3).unwrap(), b"cde");
        assert_eq!(file.read(3, MAX_BYTES).unwrap(), b"de");
        assert!(file.read(5, 1).unwrap().is_empty());
        assert!(file.read(u64::MAX, 1).unwrap().is_empty());
    }

    #[test]
    fn request_bound_applies_before_eof_clamping_or_writing() {
        let dir = TempDir::new("raw-file");
        let path = dir.file("bounded", &vec![0; MAX_BYTES + 1]);
        let file = RawFile::open(&path).unwrap();
        assert!(file.read(1, usize::MAX).is_err());
        let oversized = serde_json::json!(vec![1; MAX_BYTES + 1]);
        assert!(serde_json::from_value::<RawFileBytes>(oversized).is_err());
        let bytes = serde_json::from_value(serde_json::json!(vec![2; MAX_BYTES])).unwrap();
        file.write(1, &bytes).unwrap();
        assert_eq!(file.read(1, MAX_BYTES).unwrap(), vec![2; MAX_BYTES]);
        assert_eq!(file.read(0, 1).unwrap(), [0]);
        assert_eq!(fs::metadata(path).unwrap().len(), (MAX_BYTES + 1) as u64);
    }

    #[test]
    fn overflowing_and_out_of_bounds_writes_leave_file_intact() {
        let dir = TempDir::new("raw-file");
        let path = dir.file("fixed", b"abcd");
        let file = RawFile::open(&path).unwrap();
        for offset in [3, 4, 5, u64::MAX] {
            assert!(file.write(offset, &RawFileBytes(vec![1, 2])).is_err());
        }
        assert_eq!(fs::read(path).unwrap(), b"abcd");
    }

    #[test]
    fn changed_size_invalidates_even_in_bounds_writes_and_eof_reads() {
        let dir = TempDir::new("raw-file");
        let path = dir.file("resized", b"abcd");
        let file = RawFile::open(&path).unwrap();
        for content in [b"ab".as_slice(), b"abcdef"] {
            fs::write(&path, content).unwrap();
            assert!(file.read(4, 1).unwrap_err().to_string().contains("Reopen"));
            assert!(file.write(0, &RawFileBytes(vec![1])).is_err());
            assert!(file.write(3, &RawFileBytes(vec![2])).is_err());
            assert_eq!(fs::read(&path).unwrap(), content);
        }
    }

    #[test]
    fn read_only_open_never_gains_write_access() {
        let dir = TempDir::new("raw-file");
        let path = dir.file("readonly", b"abcd");
        let original = fs::metadata(&path).unwrap().permissions();
        let mut readonly = original.clone();
        readonly.set_readonly(true);
        fs::set_permissions(&path, readonly).unwrap();
        let file = RawFile::open(&path);
        fs::set_permissions(&path, original).unwrap();
        let file = file.unwrap();
        assert!(!file.writable);
        assert_eq!(file.read(1, 2).unwrap(), b"bc");
        assert!(file.write(0, &RawFileBytes(vec![1])).is_err());
        assert_eq!(fs::read(path).unwrap(), b"abcd");
    }

    #[test]
    fn closing_one_open_retires_its_pending_work_not_the_other_handle() {
        let dir = TempDir::new("raw-file");
        let path = dir.file("shared", b"abcdefghij");
        let files = RawFilesState::default();
        let generation = files.generation();
        let first = files.open(path.to_str().unwrap().into(), generation).unwrap();
        let second = files.open(first.path.clone(), generation).unwrap();
        let stale = files.get(&first.id).unwrap();
        let current = files.get(&second.id).unwrap();
        stale.write(1, &RawFileBytes(vec![b'B'])).unwrap();
        current.write(8, &RawFileBytes(vec![b'I', b'J'])).unwrap();
        assert_eq!(stale.read(7, 3).unwrap(), b"hIJ");
        files.close(&first.id).unwrap();
        assert!(files.get(&first.id).is_err());
        assert!(files.close(&first.id).is_err());
        assert!(stale.read(0, 1).is_err());
        assert!(stale.write(1, &RawFileBytes(vec![0])).is_err());
        files.get(&second.id).unwrap().write(4, &RawFileBytes(vec![b'E'])).unwrap();
        files.retire_page();
        assert!(files.get(&second.id).is_err());
        assert!(current.write(0, &RawFileBytes(vec![0])).is_err());
        assert!(files.open(second.path, generation).is_err());
        assert_eq!(fs::read(path).unwrap(), b"aBcdEfghIJ");
    }

    #[test]
    fn rejects_non_files_and_does_not_create_missing_paths() {
        let dir = TempDir::new("raw-file");
        assert!(RawFile::open(&dir.0).is_err());
        let absent = dir.0.join("missing");
        assert!(RawFile::open(&absent).is_err());
        assert!(!absent.exists());
        #[cfg(windows)]
        for name in ["NUL", "com1.txt", r"\\.\PhysicalDrive0", r"\\?\pipe\test", r"\\host\pipe\test"] {
            assert!(device_path(Path::new(name)));
        }
        #[cfg(target_os = "linux")]
        {
            let fifo = dir.0.join("fifo");
            let name = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).unwrap();
            // SAFETY: name is a live, NUL-terminated path inside our scratch directory.
            assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
            assert!(RawFile::open(&fifo).is_err());
            assert!(RawFile::open(Path::new("/dev/null")).is_err());
        }
    }
}
