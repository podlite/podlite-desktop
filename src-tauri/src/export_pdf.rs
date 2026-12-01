// PDF export (plan D-84): the export HTML is printed by the webview engine itself into a file with an explicit A4 page,
// the shell checks the file and writes it to the place the user chose. Each export has a record in the shell's
// Exports; the record's phase moves in short steps under its lock, and the lock is never held while the engine is
// called: the engine may call back before the start returns. The request of the user and the engine's work end apart:
// a limit answers the user with a refusal, while the engine may still hold the record — so the record, and what the
// engine's callback needs, stays until the callback comes (or until the process ends, for an engine that never calls
// back). A folder of its own per export holds the page and the PDF; it goes in every outcome, and a removal that fails
// is tried again by a late callback, at quit, and by the next start (the folder's name carries the process number).
// The Tauri side — the print window and the engines of the three systems — is export_print.rs; this part is tested
// with a printer that stands in for it.
use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Phase {
    // the page is loading and getting ready
    Waiting,
    // the start of the print is reserved: the engine is being called
    Starting,
    // the engine prints
    Printing,
    // the file is checked and written to the chosen place; a quit waits for it
    Publishing,
    Done,
    // given up (a limit, a quit): no start after it, no outcome to the user from a late callback
    Abandoned,
}

#[derive(Debug)]
pub struct Job {
    pub id: u64,
    pub phase: Phase,
    // a limit came while the start was being called: the start goes to its end, then the record is given up
    cancel: bool,
    // the start was reserved: from then on the engine may hold the record until it calls back
    reached: bool,
    // the engine called back, or was never called: what it holds may be let go
    released: bool,
    // the engine's outcome, kept until the worker takes it (a callback may come before the start returns)
    outcome: Option<Result<(), String>>,
    // the window is gone and the folder removed without an error
    cleaned: bool,
    pub dir: PathBuf,
    pub label: String,
}

pub type JobCell = Arc<Mutex<Job>>;

// Reserves the start of the print: true only from Waiting (a record given up never starts).
pub fn reserve(job: &JobCell) -> bool {
    let mut job = job.lock().unwrap();
    if job.phase != Phase::Waiting {
        return false;
    }
    job.phase = Phase::Starting;
    job.reached = true;
    true
}

// The start returned: printing goes on, or the record is given up when a limit came meanwhile; a start that failed
// is the engine's outcome and lets go of the engine.
pub fn started(job: &JobCell, result: Result<(), String>) {
    let mut job = job.lock().unwrap();
    if let Err(e) = result {
        job.released = true;
        job.outcome.get_or_insert(Err(e));
    }
    if job.phase == Phase::Starting {
        job.phase = if job.cancel { Phase::Abandoned } else { Phase::Printing };
    }
}

// The engine's callback: its outcome is kept once, and the engine lets go of the record. A late callback of a record
// given up finishes its cleanup instead (the caller passes the cleanup).
pub fn engine_done(job: &JobCell, result: Result<(), String>, late_cleanup: impl FnOnce(&JobCell)) {
    let abandoned = {
        let mut cell = job.lock().unwrap();
        cell.released = true;
        cell.outcome.get_or_insert(result);
        cell.phase == Phase::Abandoned && !cell.cleaned
    };
    if abandoned {
        late_cleanup(job);
    }
}

// Gives the record up at a limit or a quit: Waiting and Printing at once, Starting once its start returns.
fn abandon(job: &JobCell) {
    let mut job = job.lock().unwrap();
    match job.phase {
        Phase::Starting => job.cancel = true,
        Phase::Waiting | Phase::Printing => job.phase = Phase::Abandoned,
        Phase::Publishing | Phase::Done | Phase::Abandoned => {}
    }
}

// A PDF is complete when it ends with %%EOF (only whitespace after it) and its size did not change since the last
// look of the same export.
#[derive(Default)]
pub struct FileCheck {
    last: Option<u64>,
}

impl FileCheck {
    pub fn complete(&mut self, path: &Path) -> Option<Vec<u8>> {
        let bytes = fs::read(path).ok()?;
        let end = bytes.iter().rposition(|b| !b.is_ascii_whitespace()).map_or(0, |i| i + 1);
        let ends = bytes[..end].ends_with(b"%%EOF");
        let same = self.last == Some(bytes.len() as u64);
        self.last = Some(bytes.len() as u64);
        (ends && same).then_some(bytes)
    }
}

// What the worker needs from the windows and the engine; export_print.rs gives the real one.
pub trait Printer: Send + Sync {
    // makes the print window of the record for the page
    fn open(&self, job: &JobCell, page: &Path) -> Result<(), String>;
    // the page said it is ready
    fn ready(&self, job: &JobCell) -> bool;
    // asks for the print into out: the window's thread reserves the start, calls the engine and reports the start;
    // the engine's callback goes to engine_done
    fn print(&self, job: &JobCell, out: &Path) -> Result<(), String>;
    // closes the print window and waits until it is gone; true when it is
    fn close(&self, job: &JobCell) -> bool;
}

#[derive(Clone, Copy)]
pub struct Limits {
    pub ready: Duration,
    pub start: Duration,
    pub signal: Duration,
    pub file: Duration,
    pub step: Duration,
}

impl Limits {
    pub const REAL: Limits = Limits {
        ready: Duration::from_secs(30),
        start: Duration::from_secs(30),
        signal: Duration::from_secs(120),
        file: Duration::from_secs(30),
        step: Duration::from_millis(250),
    };
}

// polls a state each step until it holds; the limit only ends a hung wait
fn wait_until(limit: Duration, step: Duration, mut ready: impl FnMut() -> bool) -> bool {
    let tries = if step.is_zero() { 1 } else { (limit.as_millis() / step.as_millis().max(1)).max(1) as u64 };
    for _ in 0..=tries {
        if ready() {
            return true;
        }
        std::thread::sleep(step);
    }
    false
}

pub struct Exports {
    next: AtomicU64,
    jobs: Mutex<HashMap<u64, JobCell>>,
    // the quit attempt during which new exports are refused (D-80: Going); Blocked takes it back
    refused: Mutex<Option<u64>>,
    root: PathBuf,
}

impl Exports {
    pub fn new(root: PathBuf) -> Self {
        Exports { next: AtomicU64::new(1), jobs: Mutex::new(HashMap::new()), refused: Mutex::new(None), root }
    }

    // A record and its folder podlite-export-<pid>-<n>, made only if the name is free. The refusal is held while the
    // record joins: a quit that goes (close_for) cannot come between the check and the record, so no export starts
    // outside the records the quit gives up and cleans.
    fn begin(&self) -> Result<JobCell, String> {
        let refused = self.refused.lock().unwrap();
        if let Some(attempt) = *refused {
            return Err(format!("the app is quitting (quit {attempt})"));
        }
        let pid = std::process::id();
        loop {
            let id = self.next.fetch_add(1, Ordering::Relaxed);
            let dir = self.root.join(format!("podlite-export-{pid}-{id}"));
            match fs::create_dir(&dir) {
                Ok(()) => {
                    let job = Arc::new(Mutex::new(Job {
                        id,
                        phase: Phase::Waiting,
                        cancel: false,
                        reached: false,
                        released: false,
                        outcome: None,
                        cleaned: false,
                        dir,
                        label: format!("export-pdf-{id}"),
                    }));
                    self.jobs.lock().unwrap().insert(id, Arc::clone(&job));
                    drop(refused);
                    return Ok(job);
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(format!("no folder for the export: {e}")),
            }
        }
    }

    // a quit goes (D-80 Going): new exports of this attempt are refused
    pub fn close_for(&self, attempt: u64) {
        *self.refused.lock().unwrap() = Some(attempt);
    }

    // the quit stopped (Blocked): exports are taken again; the ones given up stay given up
    pub fn reopen(&self) {
        *self.refused.lock().unwrap() = None;
    }

    pub fn active(&self) -> Vec<JobCell> {
        self.jobs.lock().unwrap().values().cloned().collect()
    }

    // The window closed and the folder removed; a failure leaves the record to be cleaned again. Only once the
    // engine let go: what the engine holds is not taken from under it.
    pub fn cleanup(&self, printer: &dyn Printer, job: &JobCell) {
        let (released, dir, id, cleaned) = {
            let j = job.lock().unwrap();
            (j.released, j.dir.clone(), j.id, j.cleaned)
        };
        if cleaned || !released {
            return;
        }
        let closed = printer.close(job);
        let removed = if cfg!(feature = "red-export-temp") {
            Ok(())
        } else {
            match fs::remove_dir_all(&dir) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
                other => other,
            }
        };
        match (&removed, closed) {
            (Ok(()), true) => {
                job.lock().unwrap().cleaned = true;
                let mut jobs = self.jobs.lock().unwrap();
                let done = jobs.get(&id).map(|j| matches!(j.lock().unwrap().phase, Phase::Done | Phase::Abandoned));
                if done == Some(true) {
                    jobs.remove(&id);
                }
            }
            (Err(e), _) => crate::windows::log(format!("export {id}: {} not removed: {e}", dir.display())),
            (_, false) => crate::windows::log(format!("export {id}: the print window did not close")),
        }
    }

    // The quit is final: exports being written to their place are waited for (limit), the others given up; every
    // record not cleaned is cleaned once more. A folder still left is named in the log and goes at the next start.
    pub fn finish_for_exit(&self, printer: &dyn Printer, publish_limit: Duration, step: Duration) {
        for job in self.active() {
            abandon(&job);
        }
        let publishing = || self.active().iter().any(|j| j.lock().unwrap().phase == Phase::Publishing);
        if !wait_until(publish_limit, step, || !publishing()) {
            crate::windows::log("quit: an export was still writing its file");
        }
        for job in self.active() {
            {
                // a record that never reached the engine, or whose engine did not call back, is let go at exit:
                // the process ends with it
                let mut j = job.lock().unwrap();
                if j.phase == Phase::Abandoned {
                    j.released = true;
                }
            }
            self.cleanup(printer, &job);
            let j = job.lock().unwrap();
            if !j.cleaned {
                crate::windows::log(format!("quit: {} is left for the next start", j.dir.display()));
            }
        }
    }

    // The worker of one export: the page in the record's folder, the print window, the engine, the file check, the
    // file written to the chosen place.
    pub fn run(&self, printer: &dyn Printer, page_html: &str, target: &Path, limits: Limits) -> Result<(), String> {
        let job = self.begin()?;
        let id = job.lock().unwrap().id;
        let result = self.run_job(printer, &job, page_html, target, limits);
        if result.is_err() {
            abandon(&job);
        }
        {
            let mut j = job.lock().unwrap();
            // the engine was never reached (a failure before the print, or a start refused): nothing holds the record
            if !j.reached {
                j.released = true;
            }
        }
        self.cleanup(printer, &job);
        crate::windows::log(match &result {
            Ok(()) => format!("export {id}: done"),
            Err(e) => format!("export {id}: failed: {e}"),
        });
        result
    }

    fn run_job(
        &self,
        printer: &dyn Printer,
        job: &JobCell,
        page_html: &str,
        target: &Path,
        limits: Limits,
    ) -> Result<(), String> {
        let (dir, id) = {
            let j = job.lock().unwrap();
            (j.dir.clone(), j.id)
        };
        let page = dir.join("page.html");
        let out = dir.join("out.pdf");
        fs::write(&page, page_html).map_err(|e| format!("the print page was not written: {e}"))?;
        printer.open(job, &page)?;
        crate::windows::log(format!("export {id}: window"));
        if !wait_until(limits.ready, limits.step, || printer.ready(job)) {
            return Err("the print page never got ready".into());
        }
        // the control build that prints without the page's word has its «ready» from the page itself (export_print.rs)
        if !cfg!(feature = "red-pdf-noready") {
            crate::windows::log(format!("export {id}: ready"));
        }
        printer.print(job, &out)?;
        if !wait_until(limits.start, limits.step, || job.lock().unwrap().phase != Phase::Waiting) {
            return Err("the print never started".into());
        }
        let outcome = || job.lock().unwrap().outcome.clone();
        if !wait_until(limits.signal, limits.step, || outcome().is_some()) {
            return Err("the engine never reported the end".into());
        }
        outcome().unwrap()?;
        let mut check = FileCheck::default();
        let mut bytes = None;
        if !wait_until(limits.file, limits.step, || {
            bytes = check.complete(&out);
            bytes.is_some()
        }) {
            return Err("the PDF never completed".into());
        }
        {
            let mut j = job.lock().unwrap();
            if j.phase == Phase::Abandoned || j.cancel {
                return Err("the export was given up".into());
            }
            j.phase = Phase::Publishing;
        }
        let written = crate::save::write_atomically(target, &bytes.unwrap());
        job.lock().unwrap().phase = Phase::Done;
        written.map(|_| ()).map_err(|e| format!("{} was not written: {e}", target.display()))
    }
}

// Folders of exports left by an earlier run whose process is gone (the last removal at its quit failed).
pub fn sweep_stale(root: &Path, alive: impl Fn(u32) -> bool) -> Vec<PathBuf> {
    let own = std::process::id();
    let mut removed = Vec::new();
    let Ok(entries) = fs::read_dir(root) else { return removed };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(pid) =
            name.strip_prefix("podlite-export-").and_then(|r| r.split('-').next()).and_then(|p| p.parse().ok())
        else {
            continue;
        };
        if pid == own || alive(pid) || !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        if fs::remove_dir_all(entry.path()).is_ok() {
            removed.push(entry.path());
        }
    }
    removed
}

#[cfg(unix)]
pub fn process_alive(pid: u32) -> bool {
    // SAFETY: signal 0 only asks whether the process is there
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    rc == 0 || io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

// Windows: a process that is running, or one the system will not say about, keeps its folder; only a process that is
// gone (no such number, or ended) gives it up. A number given again to a new process keeps the folder: a known limit.
#[cfg(windows)]
pub fn process_alive(pid: u32) -> bool {
    crate::win_fs::process(pid) != crate::win_fs::Process::Gone
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;

    // What the stand-in engine does when asked to print.
    #[derive(Clone, Copy, PartialEq)]
    enum Engine {
        // calls back after the start returned, the PDF written
        Prints,
        // calls back before the start returns (AppKit may do it on the calling thread)
        CallsBackAtOnce,
        // writes a broken file and calls back with success
        Broken,
        // never calls back
        Silent,
        // the start itself fails
        StartFails,
    }

    struct Fake {
        engine: Engine,
        ready: bool,
        // the window thread runs the print later than asked, after the worker gave up
        start_late: bool,
        closed: AtomicBool,
        pending: Mutex<Vec<(JobCell, PathBuf)>>,
    }

    impl Fake {
        fn new(engine: Engine) -> Self {
            Fake {
                engine,
                ready: true,
                start_late: false,
                closed: AtomicBool::new(false),
                pending: Mutex::new(Vec::new()),
            }
        }
        fn run_start(&self, job: &JobCell, out: &Path) {
            if !reserve(job) {
                return;
            }
            // no lock of the record is held here: a callback before the return must not hang
            let result = match self.engine {
                Engine::StartFails => Err("no print operation".to_string()),
                Engine::CallsBackAtOnce => {
                    fs::write(out, b"%PDF-1.4 body %%EOF\n").unwrap();
                    engine_done(job, Ok(()), |_| {});
                    Ok(())
                }
                _ => Ok(()),
            };
            started(job, result);
            match self.engine {
                Engine::Prints => {
                    fs::write(out, b"%PDF-1.4 body %%EOF\n").unwrap();
                    engine_done(job, Ok(()), |_| {});
                }
                Engine::Broken => {
                    fs::write(out, b"%PDF-1.4 cut short").unwrap();
                    engine_done(job, Ok(()), |_| {});
                }
                _ => {}
            }
        }
    }

    impl Printer for Fake {
        fn open(&self, _job: &JobCell, page: &Path) -> Result<(), String> {
            assert!(page.exists());
            Ok(())
        }
        fn ready(&self, _job: &JobCell) -> bool {
            self.ready
        }
        fn print(&self, job: &JobCell, out: &Path) -> Result<(), String> {
            if self.start_late {
                self.pending.lock().unwrap().push((Arc::clone(job), out.to_path_buf()));
            } else {
                self.run_start(job, out);
            }
            Ok(())
        }
        fn close(&self, _job: &JobCell) -> bool {
            self.closed.store(true, Ordering::SeqCst);
            true
        }
    }

    const FAST: Limits = Limits {
        ready: Duration::from_millis(0),
        start: Duration::from_millis(0),
        signal: Duration::from_millis(0),
        file: Duration::from_millis(0),
        step: Duration::from_millis(0),
    };

    fn folders(root: &Path) -> Vec<String> {
        let mut names: Vec<String> =
            fs::read_dir(root).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    }

    fn setup() -> (tempfile::TempDir, tempfile::TempDir, Exports) {
        let root = tempfile::tempdir().unwrap();
        let place = tempfile::tempdir().unwrap();
        let exports = Exports::new(root.path().to_path_buf());
        (root, place, exports)
    }

    #[test]
    fn a_printed_pdf_is_written_to_the_chosen_place_and_nothing_is_left() {
        let (root, place, exports) = setup();
        let target = place.path().join("doc.pdf");
        let fake = Fake::new(Engine::Prints);
        exports.run(&fake, "<p>x</p>", &target, FAST).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"%PDF-1.4 body %%EOF\n");
        assert_eq!(folders(root.path()), Vec::<String>::new(), "the export's folder is gone");
        assert!(fake.closed.load(Ordering::SeqCst), "the print window is closed");
        assert!(exports.active().is_empty());
    }

    #[test]
    fn a_callback_before_the_start_returns_does_not_hang_and_still_goes_through_the_check_and_the_write() {
        let (root, place, exports) = setup();
        let target = place.path().join("doc.pdf");
        exports.run(&Fake::new(Engine::CallsBackAtOnce), "<p>x</p>", &target, FAST).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"%PDF-1.4 body %%EOF\n");
        assert_eq!(folders(root.path()), Vec::<String>::new());
    }

    #[test]
    fn a_broken_pdf_is_refused_and_the_old_file_at_the_place_stays() {
        let (root, place, exports) = setup();
        let target = place.path().join("doc.pdf");
        fs::write(&target, b"old").unwrap();
        let refused = exports.run(&Fake::new(Engine::Broken), "<p>x</p>", &target, FAST).unwrap_err();
        assert!(refused.contains("never completed"), "{refused}");
        assert_eq!(fs::read(&target).unwrap(), b"old");
        assert_eq!(folders(root.path()), Vec::<String>::new());
        assert_eq!(folders(place.path()), ["doc.pdf"], "no temporary beside the chosen file");
    }

    #[test]
    fn every_step_that_fails_refuses_and_removes_the_folder() {
        for (engine, ready, says) in [
            (Engine::Prints, false, "never got ready"),
            (Engine::StartFails, true, "no print operation"),
            (Engine::Silent, true, "never reported the end"),
        ] {
            let (root, place, exports) = setup();
            let fake = Fake { ready, ..Fake::new(engine) };
            let refused = exports.run(&fake, "<p>x</p>", &place.path().join("doc.pdf"), FAST).unwrap_err();
            assert!(refused.contains(says), "{refused}");
            if engine == Engine::Silent {
                // the engine may still hold the record: the folder waits for its callback or the quit
                assert_eq!(folders(root.path()).len(), 1);
                assert_eq!(exports.active().len(), 1);
            } else {
                assert_eq!(folders(root.path()), Vec::<String>::new(), "{says}");
            }
            assert!(!place.path().join("doc.pdf").exists());
        }
    }

    #[test]
    fn a_late_callback_after_the_limit_sends_nothing_and_finishes_the_cleanup() {
        let (root, place, exports) = setup();
        let fake = Fake::new(Engine::Silent);
        exports.run(&fake, "<p>x</p>", &place.path().join("doc.pdf"), FAST).unwrap_err();
        let job = exports.active().pop().unwrap();
        assert_eq!(job.lock().unwrap().phase, Phase::Abandoned);
        let mut cleaned = false;
        engine_done(&job, Ok(()), |job| {
            exports.cleanup(&fake, job);
            cleaned = true;
        });
        assert!(cleaned);
        assert_eq!(folders(root.path()), Vec::<String>::new());
        assert!(!place.path().join("doc.pdf").exists(), "a late success writes nothing");
    }

    #[test]
    fn a_start_that_comes_after_the_limit_does_not_print() {
        let (_root, place, exports) = setup();
        let fake = Fake { start_late: true, ..Fake::new(Engine::Prints) };
        exports.run(&fake, "<p>x</p>", &place.path().join("doc.pdf"), FAST).unwrap_err();
        let (job, out) = fake.pending.lock().unwrap().pop().unwrap();
        fake.run_start(&job, &out);
        assert!(!out.exists(), "no print after the record was given up");
        assert_eq!(job.lock().unwrap().phase, Phase::Abandoned);
    }

    #[test]
    fn a_limit_during_the_start_waits_for_the_start_to_return() {
        let (root, _place, exports) = setup();
        let job = exports.begin().unwrap();
        assert!(reserve(&job));
        abandon(&job);
        assert_eq!(job.lock().unwrap().phase, Phase::Starting, "the reserved start goes on");
        started(&job, Ok(()));
        assert_eq!(job.lock().unwrap().phase, Phase::Abandoned);
        // the engine holds the record until it calls back: no cleanup before
        let fake = Fake::new(Engine::Prints);
        exports.cleanup(&fake, &job);
        assert_eq!(folders(root.path()).len(), 1);
        engine_done(&job, Ok(()), |job| exports.cleanup(&fake, job));
        assert_eq!(folders(root.path()), Vec::<String>::new());
    }

    #[test]
    fn a_quit_refuses_new_exports_of_its_attempt_and_a_stopped_quit_takes_them_again() {
        let (_root, place, exports) = setup();
        let target = place.path().join("doc.pdf");
        exports.close_for(3);
        let refused = exports.run(&Fake::new(Engine::Prints), "<p>x</p>", &target, FAST).unwrap_err();
        assert!(refused.contains("quitting"), "{refused}");
        exports.reopen();
        exports.run(&Fake::new(Engine::Prints), "<p>x</p>", &target, FAST).unwrap();
    }

    #[test]
    fn the_final_quit_gives_up_and_cleans_every_export() {
        let (root, place, exports) = setup();
        let fake = Fake::new(Engine::Silent);
        exports.run(&fake, "<p>x</p>", &place.path().join("doc.pdf"), FAST).unwrap_err();
        let waiting = exports.begin().unwrap();
        assert_eq!(folders(root.path()).len(), 2);
        exports.finish_for_exit(&fake, Duration::ZERO, Duration::ZERO);
        assert_eq!(folders(root.path()), Vec::<String>::new());
        assert_eq!(waiting.lock().unwrap().phase, Phase::Abandoned);
    }

    // permissions as unix sets them
    #[cfg(unix)]
    #[test]
    fn a_folder_that_cannot_be_removed_is_cleaned_again_later() {
        use std::os::unix::fs::PermissionsExt;
        let (root, _place, exports) = setup();
        let job = exports.begin().unwrap();
        let dir = job.lock().unwrap().dir.clone();
        fs::create_dir(dir.join("held")).unwrap();
        fs::write(dir.join("held/out.pdf"), b"x").unwrap();
        // a folder whose files cannot be removed: as a PDF the engine still holds on Windows
        fs::set_permissions(dir.join("held"), fs::Permissions::from_mode(0o555)).unwrap();
        abandon(&job);
        job.lock().unwrap().released = true;
        let fake = Fake::new(Engine::Prints);
        exports.cleanup(&fake, &job);
        assert!(!job.lock().unwrap().cleaned);
        assert_eq!(exports.active().len(), 1, "the record stays to be cleaned again");
        fs::set_permissions(dir.join("held"), fs::Permissions::from_mode(0o755)).unwrap();
        exports.finish_for_exit(&fake, Duration::ZERO, Duration::ZERO);
        assert_eq!(folders(root.path()), Vec::<String>::new());
        assert!(exports.active().is_empty());
    }

    // Windows: the engine holds the PDF open without sharing its deletion, as WebView2 may
    #[cfg(windows)]
    #[test]
    fn a_folder_with_a_file_still_held_is_cleaned_again_once_it_is_let_go() {
        use std::os::windows::fs::OpenOptionsExt;
        let (root, _place, exports) = setup();
        let job = exports.begin().unwrap();
        let dir = job.lock().unwrap().dir.clone();
        fs::write(dir.join("out.pdf"), b"x").unwrap();
        // shared for reading and writing, not for deletion
        let held = fs::OpenOptions::new().read(true).share_mode(0x3).open(dir.join("out.pdf")).unwrap();
        abandon(&job);
        job.lock().unwrap().released = true;
        let fake = Fake::new(Engine::Prints);
        exports.cleanup(&fake, &job);
        assert!(!job.lock().unwrap().cleaned);
        assert_eq!(exports.active().len(), 1, "the record stays to be cleaned again");
        drop(held);
        exports.finish_for_exit(&fake, Duration::ZERO, Duration::ZERO);
        assert_eq!(folders(root.path()), Vec::<String>::new());
        assert!(exports.active().is_empty());
    }

    // the same on Unix (plan D-87, H12): a running child keeps its folder, an ended one gives it up, and a process the
    // system will not let us signal (EPERM: init, not ours) is taken as there
    #[cfg(unix)]
    #[test]
    fn the_sweep_asks_the_system_whether_a_process_is_there_on_unix() {
        // the child goes with the test, also when an assertion fails before its kill
        struct Reaped(std::process::Child);
        impl Drop for Reaped {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let root = tempfile::tempdir().unwrap();
        let mut child = Reaped(std::process::Command::new("sleep").arg("30").spawn().unwrap());
        let name = format!("podlite-export-{}-1", child.0.id());
        fs::create_dir(root.path().join(&name)).unwrap();
        fs::create_dir(root.path().join("podlite-export-1-1")).unwrap();
        assert!(sweep_stale(root.path(), process_alive).is_empty(), "running and not ours: kept");
        child.0.kill().unwrap();
        child.0.wait().unwrap();
        assert_eq!(sweep_stale(root.path(), process_alive), [root.path().join(&name)], "ended: swept, init's kept");
    }

    // the real check of processes against the sweep: a running child keeps its folder, an ended one gives it up
    #[cfg(windows)]
    #[test]
    fn the_sweep_asks_the_system_whether_a_process_is_there() {
        let root = tempfile::tempdir().unwrap();
        let mut child = std::process::Command::new("cmd").args(["/c", "ping -n 30 127.0.0.1 >nul"]).spawn().unwrap();
        let name = format!("podlite-export-{}-1", child.id());
        fs::create_dir(root.path().join(&name)).unwrap();
        assert!(sweep_stale(root.path(), process_alive).is_empty(), "running: kept");
        child.kill().unwrap();
        child.wait().unwrap();
        assert_eq!(sweep_stale(root.path(), process_alive), [root.path().join(&name)], "ended: swept");
    }

    #[test]
    fn two_exports_at_once_have_folders_of_their_own() {
        let (_root, _place, exports) = setup();
        let a = exports.begin().unwrap();
        let b = exports.begin().unwrap();
        assert_ne!(a.lock().unwrap().dir, b.lock().unwrap().dir);
        assert_ne!(a.lock().unwrap().label, b.lock().unwrap().label);
    }

    #[test]
    fn a_pdf_is_complete_at_eof_at_its_end_and_a_size_seen_twice() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (dir.path().join("a.pdf"), dir.path().join("b.pdf"));
        fs::write(&a, b"%PDF %%EOF\n").unwrap();
        fs::write(&b, b"%PDF %%EOF trailing").unwrap();
        let (mut ca, mut cb) = (FileCheck::default(), FileCheck::default());
        assert!(ca.complete(&a).is_none(), "first look");
        assert!(cb.complete(&b).is_none());
        assert!(ca.complete(&a).is_some(), "the other file's looks do not reset it");
        assert!(cb.complete(&b).is_none(), "%%EOF not at the end");
    }

    #[test]
    fn folders_of_gone_processes_are_swept_and_others_kept() {
        let root = tempfile::tempdir().unwrap();
        for name in ["podlite-export-99999-1", "podlite-export-4242-7", "other-1"] {
            fs::create_dir(root.path().join(name)).unwrap();
        }
        fs::create_dir(root.path().join(format!("podlite-export-{}-3", std::process::id()))).unwrap();
        let removed = sweep_stale(root.path(), |pid| pid == 4242);
        assert_eq!(removed, [root.path().join("podlite-export-99999-1")]);
        let mut kept = vec![
            "other-1".to_string(),
            "podlite-export-4242-7".into(),
            format!("podlite-export-{}-3", std::process::id()),
        ];
        kept.sort();
        assert_eq!(folders(root.path()), kept);
    }
}
