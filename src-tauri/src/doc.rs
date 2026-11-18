// The document of the window as the shell knows it: its file and the bytes last read or written there. A change on
// disk is told to the window only when the bytes there differ from these, so the shell's own save is never taken for
// an outside edit, without a time window and without pausing the watcher. Saving and comparing hold one lock: a
// change seen while a save runs waits for it and finds the bytes it wrote.
use crate::save;
use crate::watch::{tell_quiet_spells, Tell};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};

#[derive(Default)]
struct Current {
    path: Option<PathBuf>,
    bytes: Vec<u8>,
    generation: u64,
    // orders the states of one document: grows with every save and every change sent, under the lock
    version: u64,
    watcher: Option<RecommendedWatcher>,
    // whether the folder of the document is watched; a watcher that cannot start leaves the window to say so
    watching: bool,
    // the bytes remembered last were not delivered to the window: the next comparison tells them again
    untold: bool,
}

// a file read for the window and not yet taken: the window takes exactly these bytes, not what the disk holds later
struct Offer {
    path: PathBuf,
    bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Change {
    pub content: String,
    pub file_path: String,
    pub generation: u64,
    pub version: u64,
}

// tells the window; false when the change did not reach it
pub type TellChange = Arc<dyn Fn(Change) -> bool + Send + Sync>;

const KEPT_OFFERS: usize = 4;

pub struct Documents {
    current: Arc<Mutex<Current>>,
    offers: Mutex<HashMap<u64, Offer>>,
    next_offer: AtomicU64,
    tell: TellChange,
    // a test looks in between the write and the new bytes being remembered
    #[cfg(test)]
    after_write: Mutex<Option<Box<dyn Fn() + Send>>>,
}

// one line of the shell's log for each decision; the acceptance kit reads it to see how a save was taken
fn log_decision(path: &Path, generation: u64, decision: &str) {
    eprintln!("podlite document: {} generation {generation}: {decision}", path.display());
}

// whether a path from the watcher names the document: the path itself, or a file of the same name in the same folder
// (a path that is gone cannot be resolved, its folder can)
fn names(event_path: &Path, target: &Path) -> bool {
    if event_path == target {
        return true;
    }
    match (event_path.parent(), event_path.file_name()) {
        (Some(parent), Some(name)) => std::fs::canonicalize(parent).map(|p| p.join(name) == target).unwrap_or(false),
        _ => false,
    }
}

// Compares the disk with the bytes of the document and remembers the disk when it differs. Called with the lock held.
fn compare(current: &mut Current) -> Option<Change> {
    let path = current.path.clone()?;
    let Ok(bytes) = std::fs::read(&path) else {
        log_decision(&path, current.generation, "unreadable");
        return None;
    };
    if bytes == current.bytes && !current.untold && !cfg!(feature = "red-selfwrite") {
        log_decision(&path, current.generation, "equal, suppressed");
        return None;
    }
    current.bytes = bytes;
    current.untold = false;
    current.version += 1;
    log_decision(&path, current.generation, "differs, sent");
    Some(Change {
        content: String::from_utf8_lossy(&current.bytes).into_owned(),
        file_path: path.to_string_lossy().into_owned(),
        generation: current.generation,
        version: current.version,
    })
}

impl Documents {
    pub fn new(tell: impl Fn(Change) -> bool + Send + Sync + 'static) -> Self {
        Documents {
            current: Arc::new(Mutex::new(Current::default())),
            offers: Mutex::new(HashMap::new()),
            next_offer: AtomicU64::new(1),
            tell: Arc::new(tell),
            #[cfg(test)]
            after_write: Mutex::new(None),
        }
    }

    // reads a file for the window; the offer is taken by document_opened once the window shows it
    pub fn offer(&self, path: &Path) -> std::io::Result<(u64, String)> {
        let bytes = std::fs::read(path)?;
        let path = save::save_target(path)?;
        let content = String::from_utf8_lossy(&bytes).into_owned();
        let id = self.next_offer.fetch_add(1, Ordering::Relaxed);
        let mut offers = self.offers.lock().unwrap();
        // an offer the window turned down is never taken; only the latest few are kept
        while offers.len() >= KEPT_OFFERS {
            let oldest = *offers.keys().min().unwrap();
            offers.remove(&oldest);
        }
        offers.insert(id, Offer { path, bytes });
        Ok((id, content))
    }

    pub fn path(&self) -> Option<PathBuf> {
        self.current.lock().unwrap().path.clone()
    }

    // the file of the newest offer the window has not taken or turned down yet
    pub fn offered(&self) -> Option<PathBuf> {
        let offers = self.offers.lock().unwrap();
        offers.keys().max().map(|id| offers[id].path.clone())
    }

    pub fn watching(&self) -> bool {
        self.current.lock().unwrap().watching
    }

    pub fn generation(&self) -> u64 {
        self.current.lock().unwrap().generation
    }

    // the file an offer is for, as it will be held (the target of a link)
    pub fn offer_path(&self, offer_id: u64) -> Option<PathBuf> {
        self.offers.lock().unwrap().get(&offer_id).map(|o| o.path.clone())
    }

    // the window did not take an offer: it is forgotten, and the file it was for given back
    pub fn decline(&self, offer_id: u64) -> Option<PathBuf> {
        self.offers.lock().unwrap().remove(&offer_id).map(|o| o.path)
    }

    // The window shows the offered bytes: they become the document, the watcher moves to its folder, and the disk is
    // compared with them at once, so a change made after the file was read is not lost; that change comes back here.
    pub fn accept(&self, offer_id: u64) -> Result<(u64, u64, Option<Change>), String> {
        let offer = self.offers.lock().unwrap().remove(&offer_id).ok_or("no such offer")?;
        let mut current = self.current.lock().unwrap();
        current.generation += 1;
        current.version = 0;
        current.untold = false;
        current.path = Some(offer.path);
        current.bytes = offer.bytes;
        self.rewatch(&mut current);
        let change = compare(&mut current);
        Ok((current.generation, current.version, change))
    }

    // Saves the text to path; a new path is a new generation. On failure the document stays as it was. A save asked
    // for another generation than the current one (the window took another document meanwhile) writes nothing: None.
    // Gives the file written, the generation and the version of this state.
    pub fn save(&self, path: &Path, content: &str, generation: u64) -> std::io::Result<Option<(PathBuf, u64, u64)>> {
        let mut current = self.current.lock().unwrap();
        if generation != current.generation {
            return Ok(None);
        }
        let written = if cfg!(feature = "red-inplace") {
            let target = save::save_target(path)?;
            std::fs::write(&target, content)?;
            target
        } else {
            save::write_atomically(path, content.as_bytes())?
        };
        #[cfg(test)]
        if let Some(look) = self.after_write.lock().unwrap().as_ref() {
            look()
        }
        if current.path.as_ref() != Some(&written) {
            current.generation += 1;
            current.version = 0;
            current.path = Some(written.clone());
            self.rewatch(&mut current);
        }
        current.bytes = content.as_bytes().to_vec();
        current.untold = false;
        current.version += 1;
        Ok(Some((written, current.generation, current.version)))
    }

    // what the watcher of the document's folder says: paths that changed, or none when it may have missed something
    fn on_change(current: &Mutex<Current>, tell: &TellChange, paths: Vec<String>) {
        let change = {
            let mut current = current.lock().unwrap();
            let Some(target) = current.path.clone() else { return };
            if !paths.is_empty() && !paths.iter().any(|p| names(Path::new(p), &target)) {
                return;
            }
            compare(&mut current)
        };
        if let Some(change) = change {
            let version = change.version;
            if !tell(change) {
                let mut current = current.lock().unwrap();
                if current.version == version {
                    current.untold = true;
                }
            }
        }
    }

    // the folder of the document, not the file: an editor that saves by renaming a new file over the old one
    // replaces the file a file watch would hold
    fn rewatch(&self, current: &mut Current) {
        current.watcher = None;
        current.watching = false;
        let Some(folder) = current.path.as_ref().and_then(|p| p.parent()).map(Path::to_path_buf) else { return };
        let (tx, rx) = mpsc::channel();
        let Ok(mut watcher) = notify::recommended_watcher(tx) else {
            eprintln!("podlite document: {}: no watcher", folder.display());
            return;
        };
        if let Err(e) = watcher.watch(&folder, RecursiveMode::NonRecursive) {
            eprintln!("podlite document: {}: {e}", folder.display());
            return;
        }
        let state = Arc::clone(&self.current);
        let tell = Arc::clone(&self.tell);
        let on_spell: Tell = Box::new(move |paths| Documents::on_change(&state, &tell, paths));
        std::thread::spawn(move || tell_quiet_spells(rx, Arc::new(on_spell)));
        current.watcher = Some(watcher);
        current.watching = true;
    }

    #[cfg(test)]
    fn told(&self, paths: Vec<String>) {
        Documents::on_change(&self.current, &self.tell, paths)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::Duration;

    // a store of what the shell told, and the documents under test
    fn documents() -> (Documents, Arc<Mutex<Vec<Change>>>) {
        let told = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&told);
        (
            Documents::new(move |c| {
                sink.lock().unwrap().push(c);
                true
            }),
            told,
        )
    }

    fn opened(docs: &Documents, path: &Path) -> u64 {
        let (id, _) = docs.offer(path).unwrap();
        docs.accept(id).unwrap().0
    }

    fn generation_of(docs: &Documents) -> u64 {
        docs.current.lock().unwrap().generation
    }

    fn path_string(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

    #[test]
    fn a_save_is_not_taken_for_an_outside_change_and_an_outside_write_is() {
        let dir = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(dir.path()).unwrap().join("a.podlite");
        fs::write(&path, "first").unwrap();
        let (docs, told) = documents();
        let generation = opened(&docs, &path);
        docs.save(&path, "saved by us", generation_of(&docs)).unwrap().unwrap();
        docs.told(vec![path_string(&path)]);
        assert!(told.lock().unwrap().is_empty());
        fs::write(&path, "from outside").unwrap();
        docs.told(vec![path_string(&path)]);
        docs.told(vec![path_string(&path)]);
        let told = told.lock().unwrap();
        assert_eq!(told.len(), 1, "the same bytes again are not told twice");
        assert_eq!(told[0].content, "from outside");
        assert_eq!(told[0].generation, generation);
    }

    #[test]
    fn the_lock_is_held_from_the_write_until_the_new_bytes_are_remembered() {
        let dir = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(dir.path()).unwrap().join("a.podlite");
        fs::write(&path, "first").unwrap();
        let (docs, told) = documents();
        opened(&docs, &path);
        // between the write and the new bytes, a turn of the watcher must not get the lock
        let state = Arc::clone(&docs.current);
        let free = Arc::new(Mutex::new(None));
        let seen = Arc::clone(&free);
        *docs.after_write.lock().unwrap() = Some(Box::new(move || {
            *seen.lock().unwrap() = Some(state.try_lock().is_ok());
        }));
        docs.save(&path, "saved by us", generation_of(&docs)).unwrap().unwrap();
        assert_eq!(*free.lock().unwrap(), Some(false), "the watcher could compare between the write and the new bytes");
        docs.told(vec![path_string(&path)]);
        assert!(told.lock().unwrap().is_empty());
    }

    #[test]
    fn a_save_and_a_change_of_one_document_are_ordered_by_their_version() {
        let dir = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(dir.path()).unwrap().join("a.podlite");
        fs::write(&path, "first").unwrap();
        let (docs, told) = documents();
        let generation = opened(&docs, &path);
        // an outside write seen before the save: its version is older than the save's
        fs::write(&path, "outside before").unwrap();
        docs.told(vec![path_string(&path)]);
        let (_, _, saved) = docs.save(&path, "saved by us", generation).unwrap().unwrap();
        // an outside write after the save: newer than the save
        fs::write(&path, "outside after").unwrap();
        docs.told(vec![path_string(&path)]);
        let told = told.lock().unwrap();
        assert!(told[0].version < saved, "the change seen before the save is older than it");
        assert!(told[1].version > saved, "the change seen after the save is newer than it");
    }

    #[test]
    fn a_rename_over_the_document_is_told_and_a_removal_is_not() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let path = root.join("a.podlite");
        fs::write(&path, "first").unwrap();
        let (docs, told) = documents();
        opened(&docs, &path);
        let temp = root.join("a.podlite.tmp");
        fs::write(&temp, "renamed over").unwrap();
        fs::rename(&temp, &path).unwrap();
        docs.told(vec![path_string(&temp), path_string(&path)]);
        fs::remove_file(&path).unwrap();
        docs.told(vec![path_string(&path)]);
        let told = told.lock().unwrap();
        assert_eq!(told.len(), 1);
        assert_eq!(told[0].content, "renamed over");
    }

    #[test]
    fn a_missed_change_compares_the_document_and_other_files_do_not() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let path = root.join("a.podlite");
        fs::write(&path, "first").unwrap();
        let (docs, told) = documents();
        opened(&docs, &path);
        fs::write(&path, "changed").unwrap();
        docs.told(vec![path_string(&root.join("other.podlite"))]);
        assert!(told.lock().unwrap().is_empty());
        docs.told(vec![]);
        assert_eq!(told.lock().unwrap()[0].content, "changed");
    }

    #[test]
    fn a_change_made_after_the_file_was_read_comes_back_with_the_taking() {
        let dir = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(dir.path()).unwrap().join("a.podlite");
        fs::write(&path, "read").unwrap();
        let (docs, _) = documents();
        let (id, content) = docs.offer(&path).unwrap();
        assert_eq!(content, "read");
        fs::write(&path, "changed meanwhile").unwrap();
        let (_, _, change) = docs.accept(id).unwrap();
        assert_eq!(change.unwrap().content, "changed meanwhile");
        assert!(docs.accept(id).is_err(), "an offer is taken once");
    }

    #[test]
    fn a_save_to_another_path_is_a_new_generation_and_the_old_path_is_quiet() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let old = root.join("a.podlite");
        fs::write(&old, "first").unwrap();
        let (docs, told) = documents();
        let first = opened(&docs, &old);
        let (written, second, _) = docs.save(&root.join("b.podlite"), "as b", first).unwrap().unwrap();
        assert_eq!(written, root.join("b.podlite"));
        assert_eq!(second, first + 1);
        fs::write(&old, "old file changed").unwrap();
        docs.told(vec![path_string(&old)]);
        assert!(told.lock().unwrap().is_empty());
    }

    #[test]
    fn a_save_for_a_document_the_window_left_writes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let a = root.join("a.podlite");
        let b = root.join("b.podlite");
        fs::write(&a, "a").unwrap();
        fs::write(&b, "b").unwrap();
        let (docs, _) = documents();
        let of_a = opened(&docs, &a);
        let of_b = opened(&docs, &b);
        assert_eq!(docs.save(&a, "late save of a", of_a).unwrap(), None);
        assert_eq!(fs::read(&a).unwrap(), b"a");
        let current = docs.current.lock().unwrap();
        assert_eq!((current.path.clone(), current.generation, current.bytes.clone()), (Some(b), of_b, b"b".to_vec()));
    }

    #[test]
    fn a_folder_that_cannot_be_watched_is_known() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let sub = root.join("sub");
        fs::create_dir(&sub).unwrap();
        let path = sub.join("a.podlite");
        fs::write(&path, "a").unwrap();
        let (docs, _) = documents();
        opened(&docs, &path);
        assert!(docs.watching());
        let (id, _) = docs.offer(&path).unwrap();
        fs::remove_dir_all(&sub).unwrap();
        docs.accept(id).unwrap();
        assert!(!docs.watching(), "a folder gone before the taking cannot be watched");
    }

    #[test]
    fn only_the_latest_offers_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(dir.path()).unwrap().join("a.podlite");
        fs::write(&path, "a").unwrap();
        let (docs, _) = documents();
        let ids: Vec<u64> = (0..6).map(|_| docs.offer(&path).unwrap().0).collect();
        assert_eq!(docs.offers.lock().unwrap().len(), KEPT_OFFERS);
        assert!(docs.accept(ids[0]).is_err(), "the oldest offer is gone");
        assert!(docs.accept(ids[5]).is_ok());
    }

    #[test]
    fn a_change_that_did_not_reach_the_window_is_told_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(dir.path()).unwrap().join("a.podlite");
        fs::write(&path, "first").unwrap();
        let delivered = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&delivered);
        let first_fails = Arc::new(Mutex::new(true));
        let docs = Documents::new(move |c| {
            let mut fail = first_fails.lock().unwrap();
            if *fail {
                *fail = false;
                return false;
            }
            sink.lock().unwrap().push(c.content);
            true
        });
        opened(&docs, &path);
        fs::write(&path, "from outside").unwrap();
        docs.told(vec![path_string(&path)]);
        docs.told(vec![path_string(&path)]);
        docs.told(vec![path_string(&path)]);
        assert_eq!(*delivered.lock().unwrap(), vec!["from outside".to_string()]);
    }

    #[test]
    fn a_document_taken_after_an_untold_change_starts_clean() {
        let dir = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(dir.path()).unwrap().join("a.podlite");
        fs::write(&path, "first").unwrap();
        let docs = Documents::new(|_| false);
        opened(&docs, &path);
        fs::write(&path, "from outside").unwrap();
        docs.told(vec![path_string(&path)]);
        let (id, _) = docs.offer(&path).unwrap();
        let (_, _, change) = docs.accept(id).unwrap();
        assert_eq!(change, None, "the offered bytes are the disk's");
    }

    #[test]
    fn a_failed_save_keeps_the_document_as_it_was() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let path = root.join("a.podlite");
        fs::write(&path, "first").unwrap();
        let (docs, told) = documents();
        let generation = opened(&docs, &path);
        fs::set_permissions(&root, fs::Permissions::from_mode(0o555)).unwrap();
        let result = docs.save(&path, "not written", generation);
        fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(result.is_err());
        assert_eq!(docs.current.lock().unwrap().generation, generation);
        docs.told(vec![path_string(&path)]);
        assert!(told.lock().unwrap().is_empty(), "the disk still holds the bytes the document knows");
    }

    #[test]
    fn the_watcher_of_the_folder_tells_an_outside_write() {
        let dir = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(dir.path()).unwrap().join("a.podlite");
        fs::write(&path, "first").unwrap();
        let (docs, told) = documents();
        opened(&docs, &path);
        fs::write(&path, "from outside").unwrap();
        // the bound only ends a hung wait
        for _ in 0..100 {
            if !told.lock().unwrap().is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert_eq!(told.lock().unwrap().first().map(|c| c.content.clone()), Some("from outside".into()));
    }
}
