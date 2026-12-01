// Watching folders for the preview: the interface names the folders its included files and patterns live in,
// the shell tells it which paths changed, and the interface reads them again. The interface asks per document:
// a larger generation drops every earlier folder, the current one adds, a smaller one is refused.
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

// changes closer together than this go to the interface as one
const QUIET: Duration = Duration::from_millis(200);

#[derive(Deserialize, Clone, Debug, PartialEq, Eq, Hash)]
pub struct WatchRoot {
    pub path: String,
    pub recursive: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Step {
    Restart,
    Add,
    Refuse,
}

pub fn step(current: u64, asked: u64) -> Step {
    if asked > current {
        Step::Restart
    } else if asked == current {
        Step::Add
    } else {
        Step::Refuse
    }
}

// A folder that is not there yet is seen through its nearest existing parent, and only that parent's own
// entries: when the folder appears, the interface lists the pattern again and names the folder itself.
pub fn effective_root(root: &WatchRoot) -> Option<(PathBuf, RecursiveMode)> {
    let path = Path::new(&root.path);
    if path.exists() {
        let mode = if root.recursive { RecursiveMode::Recursive } else { RecursiveMode::NonRecursive };
        return Some((path.to_path_buf(), mode));
    }
    path.ancestors().skip(1).find(|p| p.exists()).map(|p| (p.to_path_buf(), RecursiveMode::NonRecursive))
}

// What one quiet spell of changes tells the interface: every path touched (both sides of a rename), or no
// paths at all when the watcher may have missed something and everything has to be read again.
pub fn changed_paths(batch: &[notify::Result<Event>]) -> Option<Vec<String>> {
    let mut seen = HashSet::new();
    let mut paths = Vec::new();
    for item in batch {
        let event = match item {
            Err(_) => return Some(Vec::new()),
            Ok(event) if event.need_rescan() => return Some(Vec::new()),
            Ok(event) => event,
        };
        if event.kind.is_access() {
            continue;
        }
        for path in &event.paths {
            let path = path.to_string_lossy().into_owned();
            if seen.insert(path.clone()) {
                paths.push(path);
            }
        }
    }
    if paths.is_empty() {
        None
    } else {
        Some(paths)
    }
}

// Gathers events until the watcher is quiet, then tells them; ends when the watcher is dropped. A library
// debouncer was tried first: on macOS it dropped the removal of a folder and the old side of a rename.
pub(crate) fn tell_quiet_spells(rx: mpsc::Receiver<notify::Result<Event>>, tell: Arc<Tell>) {
    while let Ok(first) = rx.recv() {
        let mut batch = vec![first];
        let ended = loop {
            match rx.recv_timeout(QUIET) {
                Ok(event) => batch.push(event),
                Err(mpsc::RecvTimeoutError::Timeout) => break false,
                Err(mpsc::RecvTimeoutError::Disconnected) => break true,
            }
        };
        if let Some(paths) = changed_paths(&batch) {
            tell(paths);
        }
        if ended {
            return;
        }
    }
}

// Brings one root under watch: the nearest existing folder, deep or not. A path keeps one watch, and a deep one
// takes in a shallow one, never the other way: notify keeps one mode per path and a second watch replaces the
// first. A missing folder may appear while its parent is being watched, so the nearest existing folder is looked
// for again until it stays the same.
pub fn cover(
    watched: &mut HashMap<PathBuf, bool>,
    root: &WatchRoot,
    install: &mut dyn FnMut(&Path, RecursiveMode) -> Result<(), String>,
) -> Result<(), String> {
    loop {
        let (path, mode) = effective_root(root).ok_or_else(|| format!("{}: nothing to watch", root.path))?;
        let deep = mode == RecursiveMode::Recursive;
        match watched.get(&path) {
            Some(true) => {}
            Some(false) if !deep => {}
            _ => {
                install(&path, mode)?;
                watched.insert(path.clone(), deep);
            }
        }
        if effective_root(root).map(|(p, _)| p) == Some(path) {
            return Ok(());
        }
    }
}

pub(crate) type Tell = Box<dyn Fn(Vec<String>) + Send + Sync>;

pub struct Watching {
    generation: u64,
    watcher: Option<RecommendedWatcher>,
    // what the watcher has taken: each folder actually watched and whether deep, not the root asked for, so a
    // root asked again after its missing folder appeared is watched closer
    watched: HashMap<PathBuf, bool>,
}

pub struct Watch {
    state: Mutex<Watching>,
    tell: Arc<Tell>,
}

impl Watch {
    pub fn new(tell: impl Fn(Vec<String>) + Send + Sync + 'static) -> Self {
        Watch {
            state: Mutex::new(Watching { generation: 0, watcher: None, watched: HashMap::new() }),
            tell: Arc::new(Box::new(tell)),
        }
    }

    // answers once the watcher has taken every root, so a change made after the answer is told
    pub fn watch(&self, generation: u64, roots: Vec<WatchRoot>) -> Result<(), String> {
        let mut state = self.state.lock().unwrap();
        match step(state.generation, generation) {
            Step::Refuse => return Err(format!("generation {generation} is older than {}", state.generation)),
            Step::Restart => {
                // dropping the old watcher stops it, and its spell thread ends
                state.watcher = None;
                state.watched.clear();
                state.generation = generation;
                let (tx, rx) = mpsc::channel();
                let watcher = notify::recommended_watcher(tx).map_err(|e| e.to_string())?;
                let tell = self.tell.clone();
                std::thread::spawn(move || tell_quiet_spells(rx, tell));
                state.watcher = Some(watcher);
            }
            Step::Add => {}
        }
        let Watching { watcher, watched, .. } = &mut *state;
        let watcher = watcher.as_mut().ok_or("no watcher for this generation")?;
        let mut install = |path: &Path, mode: RecursiveMode| {
            watcher.watch(path, mode).map_err(|e| format!("{}: {e}", path.display()))
        };
        for root in roots {
            cover(watched, &root, &mut install)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{CreateKind, EventKind, Flag};

    #[test]
    fn a_larger_generation_restarts_the_current_adds_a_smaller_is_refused() {
        assert_eq!(step(1, 2), Step::Restart);
        assert_eq!(step(2, 2), Step::Add);
        assert_eq!(step(2, 1), Step::Refuse);
    }

    fn event(kind: EventKind, paths: &[&str]) -> notify::Result<Event> {
        let mut e = Event::new(kind);
        for p in paths {
            e = e.add_path(PathBuf::from(p));
        }
        Ok(e)
    }

    #[test]
    fn every_touched_path_goes_to_the_interface_once() {
        let create = EventKind::Create(CreateKind::File);
        let batch = vec![event(create, &["/n/a.podlite"]), event(create, &["/n/a.podlite", "/n/b.podlite"])];
        assert_eq!(changed_paths(&batch), Some(vec!["/n/a.podlite".to_string(), "/n/b.podlite".to_string()]));
    }

    #[test]
    fn a_missed_change_asks_to_read_everything_again() {
        let create = EventKind::Create(CreateKind::File);
        let rescan = Ok(Event::new(EventKind::Other).set_flag(Flag::Rescan));
        assert_eq!(changed_paths(&[event(create, &["/n/a.podlite"]), rescan]), Some(vec![]));
        assert_eq!(changed_paths(&[Err(notify::Error::generic("lost"))]), Some(vec![]));
        assert_eq!(changed_paths(&[]), None);
    }

    #[test]
    fn a_missing_folder_is_seen_through_its_nearest_parent_alone() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("not/yet");
        let root = WatchRoot { path: missing.to_string_lossy().into_owned(), recursive: true };
        assert_eq!(effective_root(&root), Some((dir.path().to_path_buf(), RecursiveMode::NonRecursive)));
        let here = WatchRoot { path: dir.path().to_string_lossy().into_owned(), recursive: true };
        assert_eq!(effective_root(&here), Some((dir.path().to_path_buf(), RecursiveMode::Recursive)));
    }

    // Waits for the next change that covers the wanted path, at most a bounded number of quiet spells; the bound only
    // ends a hung wait. A told folder covers what lies below it, as the interface reads it (documents.ts: a path drops
    // the texts below it): on Linux a file written at once into a new folder may come before the folder is watched,
    // and only the folder is told.
    fn next(rx: &mpsc::Receiver<Vec<String>>, wanted: &Path) -> Vec<String> {
        let wanted = wanted.to_string_lossy().into_owned();
        let wanted = wanted.trim_start_matches("/private");
        let covers = |p: &String| {
            let p = p.trim_start_matches("/private");
            wanted == p || wanted.starts_with(&format!("{p}/"))
        };
        let mut told = Vec::new();
        for _ in 0..50 {
            if let Ok(paths) = rx.recv_timeout(Duration::from_millis(200)) {
                if paths.is_empty() || paths.iter().any(covers) {
                    return paths;
                }
                told.push(paths);
            }
        }
        panic!("no change told for {wanted}; told: {told:?}");
    }

    #[test]
    fn creating_renaming_and_removing_are_told_with_their_paths() {
        // a rename tells its old side too
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let watch = Watch::new(move |paths| {
            let _ = tx.lock().unwrap().send(paths);
        });
        watch.watch(1, vec![WatchRoot { path: root.to_string_lossy().into_owned(), recursive: true }]).unwrap();
        let sub = root.join("inc");
        std::fs::create_dir(&sub).unwrap();
        let a = sub.join("a.podlite");
        std::fs::write(&a, "=para a").unwrap();
        next(&rx, &a);
        let b = sub.join("b.podlite");
        std::fs::rename(&a, &b).unwrap();
        let renamed = next(&rx, &b);
        // as a path: Windows tells it with its own separator
        assert!(renamed.iter().any(|p| Path::new(p).ends_with("inc/a.podlite")), "{renamed:?}");
        std::fs::remove_dir_all(&sub).unwrap();
        next(&rx, &sub);
    }

    #[test]
    fn an_older_generation_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let watch = Watch::new(|_| {});
        let root = WatchRoot { path: dir.path().to_string_lossy().into_owned(), recursive: true };
        watch.watch(2, vec![root.clone()]).unwrap();
        assert!(watch.watch(1, vec![root.clone()]).is_err());
        assert_eq!(watch.state.lock().unwrap().generation, 2);
        // the same root again in the current generation is not watched twice
        watch.watch(2, vec![root.clone()]).unwrap();
        assert_eq!(watch.state.lock().unwrap().watched.len(), 1);
        // a larger generation drops the earlier roots
        watch.watch(3, vec![]).unwrap();
        assert!(watch.state.lock().unwrap().watched.is_empty());
    }

    #[test]
    fn a_missing_root_asked_again_is_watched_closer_once_its_folder_is_there() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let watch = Watch::new(|_| {});
        let root = WatchRoot { path: base.join("a/b").to_string_lossy().into_owned(), recursive: true };
        watch.watch(1, vec![root.clone()]).unwrap();
        std::fs::create_dir(base.join("a")).unwrap();
        watch.watch(1, vec![root.clone()]).unwrap();
        std::fs::create_dir(base.join("a/b")).unwrap();
        watch.watch(1, vec![root.clone()]).unwrap();
        let watched = &watch.state.lock().unwrap().watched;
        assert_eq!(watched.get(&base), Some(&false));
        assert_eq!(watched.get(&base.join("a")), Some(&false));
        assert_eq!(watched.get(&base.join("a/b")), Some(&true));
    }

    // what cover asks of the watcher, in order
    fn installs(watched: &mut HashMap<PathBuf, bool>, roots: &[WatchRoot]) -> Vec<(PathBuf, bool)> {
        let mut asked = Vec::new();
        let mut install = |p: &Path, m: RecursiveMode| {
            asked.push((p.to_path_buf(), m == RecursiveMode::Recursive));
            Ok(())
        };
        for root in roots {
            cover(watched, root, &mut install).unwrap();
        }
        asked
    }

    #[test]
    fn a_deep_watch_is_never_replaced_by_a_shallow_one_in_either_order() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let deep = WatchRoot { path: base.to_string_lossy().into_owned(), recursive: true };
        let missing = WatchRoot { path: base.join("a").to_string_lossy().into_owned(), recursive: true };
        let mut watched = HashMap::new();
        assert_eq!(installs(&mut watched, &[deep.clone(), missing.clone()]), vec![(base.clone(), true)]);
        assert_eq!(watched.get(&base), Some(&true));
        let mut watched = HashMap::new();
        assert_eq!(installs(&mut watched, &[missing, deep]), vec![(base.clone(), false), (base.clone(), true)]);
        assert_eq!(watched.get(&base), Some(&true));
    }

    #[test]
    fn a_folder_that_appears_while_its_parent_is_being_watched_is_watched_itself() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let root = WatchRoot { path: base.join("a/b").to_string_lossy().into_owned(), recursive: true };
        let mut asked = Vec::new();
        let mut install = |p: &Path, m: RecursiveMode| {
            // another program makes the whole missing tree while the shell starts watching the parent
            if asked.is_empty() {
                std::fs::create_dir_all(base.join("a/b")).unwrap();
            }
            asked.push((p.to_path_buf(), m == RecursiveMode::Recursive));
            Ok(())
        };
        cover(&mut HashMap::new(), &root, &mut install).unwrap();
        assert_eq!(asked, vec![(base.clone(), false), (base.join("a/b"), true)]);
    }

    #[test]
    fn a_nested_change_is_told_whichever_order_two_roots_of_one_folder_came_in() {
        for missing_first in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let base = dir.path().canonicalize().unwrap();
            std::fs::create_dir(base.join("sub")).unwrap();
            let (tx, rx) = mpsc::channel();
            let tx = Mutex::new(tx);
            let watch = Watch::new(move |paths| {
                let _ = tx.lock().unwrap().send(paths);
            });
            let deep = WatchRoot { path: base.to_string_lossy().into_owned(), recursive: true };
            let missing = WatchRoot { path: base.join("a").to_string_lossy().into_owned(), recursive: true };
            let roots = if missing_first { vec![missing, deep] } else { vec![deep, missing] };
            for root in roots {
                watch.watch(1, vec![root]).unwrap();
            }
            let part = base.join("sub/part.podlite");
            std::fs::write(&part, "=para x").unwrap();
            next(&rx, &part);
        }
    }
}
