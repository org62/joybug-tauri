//! Materialized module/source files. A run owns its cache; a caller must first
//! obtain a live mapping from debugger state (and DWARF membership for source).
use crate::{linux_guest::GuestRun, state::SessionStateUI};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, io::{self, Read, Write}, path::Path, process::Stdio, sync::{Arc, Condvar, Mutex}, time::{Duration, Instant}};
use tempfile::{TempDir, TempPath};

type State = Arc<Mutex<SessionStateUI>>;
use joybug_core::protocol::{GuestFileIdentity, MAX_GUEST_FILE_BYTES as MAX, GUEST_FILE_MAGIC};
const RESERVE: u64 = 16 << 20;
pub(crate) const SOURCE_HANDLE_PREFIX: &str = "guest-source:";

/// Constructed only from an owned mapping or one of its issued DWARF paths.
pub(crate) struct AuthorizedFilePath<'a>(&'a str, Option<GuestFileIdentity>);
impl AuthorizedFilePath<'_> { pub(crate) fn as_str(&self) -> &str { self.0 } }

use std::sync::atomic::{AtomicBool, Ordering};
#[derive(Debug)]
pub(crate) struct CopyFile {
    path: TempPath,
    _root: Arc<TempDir>,
    identity: [u64; 7],
    source_id: std::sync::OnceLock<String>,
    retired: AtomicBool,
    pub digest: String,
}
impl CopyFile {
    pub fn path(&self) -> &Path { &self.path }
    pub fn source_id(&self) -> &str { self.source_id.get_or_init(|| format!("{SOURCE_HANDLE_PREFIX}{}", uuid::Uuid::new_v4())) }
    pub fn is_retired(&self) -> bool { self.retired.load(Ordering::Acquire) }
}

#[derive(Clone, Hash, PartialEq, Eq)]
struct Key { token: u64, base: u64, path: String }
impl joybug_core::decompiler::ImageLease for CopyFile {
    fn retired(&self) -> bool { self.is_retired() }
}
#[derive(Default)]
struct Flight {
    result: std::sync::OnceLock<Result<Arc<CopyFile>, String>>,
    cancelled: AtomicBool,
}
#[derive(Default)]
struct Entries {
    closed: bool,
    root: Option<Arc<TempDir>>,
    ready: HashMap<Key, Arc<CopyFile>>,
    loading: HashMap<Key, Arc<Flight>>,
    owner: std::sync::Weak<Mutex<SessionStateUI>>,
    /// Only DWARF records returned for this run may become guest file reads.
    grants: std::collections::HashSet<Key>,
    source_windows: HashMap<String, (u64, Arc<CopyFile>, usize)>,
    images: HashMap<(u64,u64), Option<String>>,
}
#[derive(Default)]
pub(crate) struct GuestFileCache { entries: Mutex<Entries>, changed: Condvar }

#[derive(Clone)]
pub(crate) struct Mapping {
    pub run: Arc<GuestRun>, pub base: u64, pub token: u64, pub name: String,
    expected: Option<GuestFileIdentity>,
}
impl Mapping {
    pub fn for_base(state: &SessionStateUI, base: u64) -> Result<Option<Self>, String> {
        if state.linux_guest.is_none() { return Ok(None); }
        let run = state.guest_lifecycle.active_run().ok_or("Guest run is no longer active")?;
        let (module, token, expected) = state.breakpoint_modules.file_mapping(base).ok_or("Guest module mapping is no longer available")?;
        Ok(Some(Self { run, base, token, expected, name: module.name.clone() }))
    }
    pub fn current(&self, state: &SessionStateUI) -> bool {
        !self.run.is_cancelled() && state.guest_lifecycle.active_run().is_some_and(|run| Arc::ptr_eq(&run, &self.run)) && state.breakpoint_modules.file_mapping(self.base).is_some_and(|(_, token, _)| token == self.token)
    }
    pub fn module(&self, state: &State) -> Result<Arc<CopyFile>, String> {
        let expected = self.expected.ok_or_else(|| format!("Guest path {} no longer names the loaded file", self.name))?;
        let file = self.fetch(state, AuthorizedFilePath(&self.name, Some(expected)), false)?;
        if file.identity != expected { return Err(format!("Guest image {} changed since it was loaded", self.name)); }
        Ok(file)
    }
    pub(crate) fn scope_for(run: &GuestRun, token: u64) -> String { format!("{}/{token}", run.id()) }
    pub fn scope(&self) -> String { Self::scope_for(&self.run, self.token) }
    pub(crate) fn grant_source(&self, dwarf_file: &joybug_core::interfaces::SourceFileEntry) -> String {
        let key = Key { base: self.base, token: self.token, path: dwarf_file.path.clone() };
        self.run.files.entries.lock().unwrap().grants.insert(key);
        self.scope()
    }
    pub(crate) fn source(&self, state: &State, dwarf_path: &str, grant: Option<&str>, refresh: bool) -> Result<Arc<CopyFile>, String> {
        self.fetch(state, self.authorize_source(dwarf_path, grant)?, refresh)
    }
    fn authorize_source<'a>(&self, dwarf_path: &'a str, grant: Option<&str>) -> Result<AuthorizedFilePath<'a>, String> {
        let key = Key { base: self.base, token: self.token, path: dwarf_path.into() };
        if grant != Some(self.scope().as_str()) || !self.run.files.entries.lock().unwrap().grants.contains(&key) {
            return Err("Source is not a DWARF file of the current guest mapping".into());
        }
        Ok(AuthorizedFilePath(dwarf_path, None))
    }
    pub fn pin_window(&self, file: Arc<CopyFile>) -> Result<(), String> {
        let mut e = self.run.files.entries.lock().unwrap();
        if let Some((_, _, refs)) = e.source_windows.get_mut(file.source_id()) {
            *refs = refs.checked_add(1).ok_or("Source handle count overflow")?;
            return Ok(());
        }
        if e.source_windows.len() >= 256 { return Err("Too many open guest source files".into()); }
        e.source_windows.insert(file.source_id().into(), (self.base, file, 1));
        Ok(())
    }
    fn fetch(&self, state: &State, path: AuthorizedFilePath<'_>, refresh: bool) -> Result<Arc<CopyFile>, String> {
        if !self.current(&state.lock().unwrap()) { return Err("Guest mapping retired".into()); }
        let key = Key { base: self.base, token: self.token, path: path.0.into() };
        let result = self.run.files.get(self, state, key, &path, refresh).map_err(|e| format!("Guest file {} unavailable: {e}", path.0))?;
        if !self.current(&state.lock().unwrap()) { return Err("Guest mapping retired during file fetch".into()); }
        Ok(result)
    }
    pub fn begin_image(&self) -> Result<bool, String> {
        let mut cache = self.run.files.entries.lock().unwrap();
        match cache.images.entry((self.base,self.token)) {
            std::collections::hash_map::Entry::Vacant(v) => { v.insert(None); Ok(true) }
            std::collections::hash_map::Entry::Occupied(entry) => match entry.get() {
                None => Ok(false), Some(error) => Err(error.clone()),
            },
        }
    }
    pub fn finish_image(&self, error: Option<&str>) {
        let mut entries = self.run.files.entries.lock().unwrap();
        if let Some(slot) = entries.images.get_mut(&(self.base,self.token)) { *slot = error.map(str::to_owned); }
    }
    pub fn cached_fingerprint(&self) -> Option<String> {
        self.run.files.entries.lock().unwrap().ready.get(&Key { base: self.base, token: self.token, path: self.name.clone() })
            .filter(|file| Some(file.identity) == self.expected).map(|f| f.digest.clone())
    }
}

impl GuestFileCache {
    pub fn source_window(&self, id: &str) -> Option<Arc<CopyFile>> {
        self.entries.lock().unwrap().source_windows.get(id).map(|(_, file, _)| file.clone())
    }
    pub fn release_window(&self, id: &str) {
        let mut e = self.entries.lock().unwrap();
        if let Some((_,_,refs)) = e.source_windows.get_mut(id) {
            *refs -= 1;
            if *refs == 0 { e.source_windows.remove(id); }
        }
    }
    pub fn unload(&self, base: u64) {
        let mut e = self.entries.lock().unwrap();
        for (key, flight) in &e.loading {
            if key.base == base { flight.cancelled.store(true, Ordering::Release); }
        }
        self.changed.notify_all();
        e.images.retain(|(b, _), _| *b != base);
        e.grants.retain(|k| k.base != base);
        e.source_windows.retain(|_, (b,_,_)| *b != base);
        e.ready.retain(|k, f| {
            if k.base != base { return true; }
            f.retired.store(true, Ordering::Release); false
        });
    }
    pub fn retire(&self) {
        let mut e = self.entries.lock().unwrap();
        e.closed = true;
        self.changed.notify_all();
        e = self.changed.wait_while(e, |e| !e.loading.is_empty()).unwrap();
        for file in e.ready.values() { file.retired.store(true, Ordering::Release); }
        e.source_windows.clear(); e.grants.clear();
        e.ready.clear(); e.root.take();
    }
    fn get(&self, mapping: &Mapping, state: &State, key: Key, path: &AuthorizedFilePath<'_>, refresh: bool) -> Result<Arc<CopyFile>, String> {
        let run = &mapping.run;
        let owner = state.lock().unwrap();
        let mut e = self.entries.lock().unwrap();
        if !mapping.current(&owner) { return Err("guest mapping retired".into()); }
        drop(owner);
        if e.closed || run.is_cancelled() { return Err("guest run ended".into()); }
        if let Some(flight) = e.loading.get(&key).cloned() {
            let _guard = self.changed.wait_while(e, |e| !e.closed && !flight.cancelled.load(Ordering::Acquire) && flight.result.get().is_none()).unwrap();
            return flight.result.get().cloned().unwrap_or_else(|| Err("guest mapping retired".into()));
        }
        if !refresh { if let Some(file) = e.ready.get(&key) { return Ok(file.clone()); } }
        let root = if let Some(root) = &e.root { root.clone() } else {
            let mut builder = tempfile::Builder::new(); builder.prefix("joybug-files-");
            #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; builder.permissions(std::fs::Permissions::from_mode(0o700)); }
            let root = Arc::new(builder.tempdir().map_err(|e| e.to_string())?);
            e.root = Some(root.clone()); root
        };
        let flight = Arc::new(Flight::default());
        e.owner = Arc::downgrade(state);
        e.loading.insert(key.clone(), flight.clone());
        drop(e);
        let result = transfer(run, self, &root, path, &flight);
        // The state -> cache lock order matches unload. Never publish bytes
        // from an old load at a reused base, even for the same pathname.
        let state = state.lock().unwrap();
        let mut e = self.entries.lock().unwrap();
        e.loading.remove(&key);
        let result = if e.closed || flight.cancelled.load(Ordering::Acquire) || !mapping.current(&state) {
            Err("guest module was unloaded or the run ended".into())
        } else { Self::publish(&mut e, key, result) };
        let _ = flight.result.set(result.clone());
        self.changed.notify_all();
        result
    }

    fn publish(e: &mut Entries, key: Key, result: Result<CopyFile, String>) -> Result<Arc<CopyFile>, String> {
        if let Some(old) = e.ready.get(&key) {
            if result.as_ref().is_ok_and(|f| f.identity == old.identity && f.digest == old.digest) {
                return Ok(old.clone());
            }
            old.retired.store(true, Ordering::Release);
        }
        e.source_windows.retain(|_,(_,file,_)| !file.is_retired());
        match result {
            Ok(file) => {
                let file = Arc::new(file); e.ready.insert(key, file.clone()); Ok(file)
            }
            Err(err) => { e.ready.remove(&key); Err(err) }
        }
    }
    fn capacity(&self, root: &Path, len: u64) -> io::Result<()> {
        let needed = len + RESERVE;
        if fs4::available_space(root)? < needed {
            let owner = self.entries.lock().unwrap().owner.upgrade();
            if let Some(owner) = owner {
                let mut s = owner.lock().unwrap();
                if s.guest_lifecycle.active_run().is_some_and(|run| std::ptr::eq(&run.files, self)) {
                    let mut e = self.entries.lock().unwrap();
                    let SessionStateUI { breakpoint_modules: mappings, original_images, .. } = &mut *s;
                    original_images.retain(|base, image| {
                        if Arc::strong_count(image) > 1 { return true; }
                        if let Some((_,token,_)) = mappings.file_mapping(*base) { e.images.remove(&(*base,token)); }
                        false
                    });
                }
            }
            self.entries.lock().unwrap().ready.retain(|_, file| Arc::strong_count(file) > 1);
            if fs4::available_space(root)? < needed { return Err(io::Error::other("not enough space in the desktop guest-file cache")); }
        }
        Ok(())
    }
}

fn header(reader: &mut impl Read) -> io::Result<[u64; 7]> {
    let mut buf = [0; 64]; reader.read_exact(&mut buf)?;
    if &buf[..8] != GUEST_FILE_MAGIC { return Err(io::Error::other("invalid guest file header")); }
    let fields = std::array::from_fn(|i| u64::from_le_bytes(buf[8+i*8..16+i*8].try_into().unwrap()));
    if fields[2] > MAX { return Err(io::Error::other("guest file exceeds 8 GiB")); }
    Ok(fields)
}

fn receive(mut input: impl Read, root: &Arc<TempDir>, cache: &GuestFileCache, progress: &Mutex<Instant>, expected: Option<GuestFileIdentity>) -> io::Result<CopyFile> {
    let identity = header(&mut input)?;
    if expected.is_some_and(|wanted| identity != wanted) {
        return Err(io::Error::other("guest path no longer names the loaded image"));
    }
    cache.capacity(root.path(), identity[2])?;
    let mut temp = tempfile::NamedTempFile::new_in(root.path())?;
    let mut left = identity[2]; let mut hash = Sha256::new(); let mut buf = [0; 64 * 1024];
    while left > 0 {
        if cache.entries.lock().unwrap().closed { return Err(io::Error::new(io::ErrorKind::Interrupted, "guest run retired")); }
        if left != identity[2] && (identity[2] - left) % (16 << 20) == 0 {
            cache.capacity(root.path(), left)?;
        }
        let count = left.min(buf.len() as u64) as usize;
        input.read_exact(&mut buf[..count])?; temp.write_all(&buf[..count])?;
        hash.update(&buf[..count]); left -= count as u64; *progress.lock().unwrap() = Instant::now();
    }
    if input.read(&mut [0])? != 0 { return Err(io::Error::other("extra data after guest file")); }
    temp.flush()?;
    Ok(CopyFile { path: temp.into_temp_path(), _root: root.clone(), identity, source_id: Default::default(), retired: AtomicBool::new(false), digest: format!("sha256:{:x}", hash.finalize()) })
}

fn transfer(run: &GuestRun, cache: &GuestFileCache, root: &Arc<TempDir>, path: &AuthorizedFilePath<'_>, flight: &Flight) -> Result<CopyFile,String> {
    let mut child = run.read_file_command(path)?.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| e.to_string())?;
    let stdout = child.stdout.take().unwrap(); let mut stderr = child.stderr.take().unwrap();
    let progress = Mutex::new(Instant::now());
    let read_failed = AtomicBool::new(false);
    std::thread::scope(|scope| {
        let body = scope.spawn(|| {
            let result = receive(stdout, root, cache, &progress, path.1);
            if result.is_err() { read_failed.store(true, Ordering::Release); }
            result
        });
        let errors = scope.spawn(move || {
            let mut tail = Vec::new(); let mut buf = [0;2048];
            while let Ok(n) = stderr.read(&mut buf) { if n==0 { break; } if tail.len()+n>4096 { tail.drain(..tail.len()+n-4096); } tail.extend_from_slice(&buf[..n]); }
            String::from_utf8_lossy(&tail).into_owned()
        });
        let mut failed = None;
        let status = loop {
            if read_failed.load(Ordering::Acquire) { let _ = child.kill(); break child.wait(); }
            if flight.cancelled.load(Ordering::Acquire) || run.is_cancelled() || cache.entries.lock().unwrap().closed || progress.lock().unwrap().elapsed()>Duration::from_secs(30) {
                failed = Some("guest file transfer cancelled or stalled".to_owned()); let _=child.kill(); break child.wait();
            }
            match child.try_wait() { Ok(Some(status))=> break Ok(status), Err(e)=> { let _=child.kill(); let _=child.wait(); break Err(e); }, Ok(None)=>std::thread::sleep(Duration::from_millis(25)) }
        };
        let message = errors.join().unwrap_or_default(); let body = body.join().map_err(|_| "guest file reader stopped")?;
        if let Some(e) = failed { return Err(e); }
        let status=status.map_err(|e|e.to_string())?;
        let file = match body {
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof && !message.is_empty() => return Err(message.trim().into()),
            other => other.map_err(|e| e.to_string())?,
        };
        if !status.success() && !message.is_empty() { return Err(message.trim().into()); }
        if !status.success() { return Err(format!("guest reader exited with {status}")); }
        Ok(file)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn wire(len:u64, body:&[u8])->Vec<u8> { let mut b=vec![0;64]; b[..8].copy_from_slice(b"JBGFILE1"); b[24..32].copy_from_slice(&len.to_le_bytes()); b.extend(body); b }
    #[test] fn bad_streams_leave_no_partial_file() {
        let root=Arc::new(tempfile::tempdir().unwrap());
        for bytes in [vec![1;64],wire(MAX+1,&[]),wire(2,&[1]),wire(0,&[1])] {
            assert!(receive(bytes.as_slice(), &root,&Default::default(),&Mutex::new(Instant::now()), None).is_err());
            assert_eq!(std::fs::read_dir(root.path()).unwrap().count(),0);
        }
    }
    #[test] fn file_lease_removes_generated_file_and_retains_directory() {
        let root=Arc::new(tempfile::tempdir().unwrap()); let dir=root.path().to_owned();
        let f=receive(wire(3,b"abc").as_slice(),&root,&Default::default(),&Mutex::new(Instant::now()), None).unwrap();
        drop(root); assert_eq!(std::fs::read(f.path()).unwrap(),b"abc"); drop(f); assert!(!dir.exists());
    }
    #[test]
    fn changed_backing_is_rejected_before_creating_a_file() {
        let root = Arc::new(tempfile::tempdir().unwrap());
        assert!(receive(wire(3, b"abc").as_slice(), &root, &Default::default(), &Mutex::new(Instant::now()), Some([42;7]))
            .unwrap_err().to_string().contains("loaded image"));
        assert_eq!(root.path().read_dir().unwrap().count(), 0);
    }
    #[test]
    fn cancelled_and_unwritable_cache_never_publish() {
        let root = Arc::new(tempfile::tempdir().unwrap());
        let cache = GuestFileCache::default();
        cache.retire();
        assert_eq!(receive(wire(1, b"x").as_slice(), &root, &cache, &Mutex::new(Instant::now()), None)
            .unwrap_err().kind(), io::ErrorKind::Interrupted);
        assert_eq!(root.path().read_dir().unwrap().count(), 0);
        std::fs::remove_dir(root.path()).unwrap();
        assert!(receive(wire(1,b"x").as_slice(), &root, &Default::default(), &Mutex::new(Instant::now()), None).is_err());
    }

    #[test]
    fn source_grants_require_exact_dwarf_record_and_live_load() {
        // Creating an attempt allocates IDs only. No CLI or distro is touched.
        let selector = crate::state::LinuxGuest::Wsl { distribution: "unregistered-test".into() };
        let run = GuestRun::new(selector.clone()).unwrap();
        let m = Mapping { run: run.clone(), base: 0x1000, token: 11, name: "/tmp/app".into(), expected: None };
        let entry = joybug_core::interfaces::SourceFileEntry {
            path: "/tmp/Src.c".into(), checksum_kind: "none".into(), checksum: String::new(),
        };
        let scope = m.grant_source(&entry);
        assert_eq!(m.authorize_source(&entry.path, Some(&scope)).unwrap().as_str(), entry.path);
        for path in ["/tmp/src.c", "/tmp/../secret", r"\\server\share\Src.c"] {
            assert!(m.authorize_source(path, Some(&scope)).is_err());
        }
        assert!(m.authorize_source(&entry.path, None).is_err());
        let root = Arc::new(tempfile::tempdir().unwrap());
        let copy = |body: &[u8]| receive(wire(body.len() as u64, body).as_slice(), &root, &run.files, &Mutex::new(Instant::now()), None).unwrap();
        let key = Key { base: m.base, token: m.token, path: entry.path.clone() };
        let old = copy(b"old");
        let file = GuestFileCache::publish(&mut run.files.entries.lock().unwrap(), key.clone(), Ok(old)).unwrap();
        let id = file.source_id().to_owned();
        m.pin_window(file.clone()).unwrap();
        m.pin_window(file.clone()).unwrap();
        run.files.release_window(&id);
        assert!(run.files.source_window(&id).is_some());
        run.files.release_window(&id);
        assert!(run.files.source_window(&id).is_none());
        m.pin_window(file.clone()).unwrap();
        let next = copy(b"new");
        GuestFileCache::publish(&mut run.files.entries.lock().unwrap(), key.clone(), Ok(next)).unwrap();
        assert!(file.is_retired() && run.files.source_window(&id).is_none());
        let flight = Arc::new(Flight::default());
        run.files.entries.lock().unwrap().loading.insert(key.clone(), flight.clone());
        run.files.unload(m.base);
        assert!(flight.cancelled.load(Ordering::Acquire));
        run.files.entries.lock().unwrap().loading.remove(&key);
        let reloaded = Mapping { token: 12, ..m.clone() };
        reloaded.grant_source(&entry);
        assert!(reloaded.authorize_source(&entry.path, Some(&scope)).is_err());
        assert!(m.authorize_source(&entry.path, Some(&scope)).is_err());
        let restarted = Mapping { run: GuestRun::new(selector).unwrap(), ..m };
        restarted.grant_source(&entry);
        assert!(restarted.authorize_source(&entry.path, Some(&scope)).is_err());
    }
}
