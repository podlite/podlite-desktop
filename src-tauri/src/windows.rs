// The windows of the app: each has its own document, include watch, offers waiting for it, editor snapshot and place.
// The registry decides where files go and which window a menu command reaches; the session writer keeps what is open
// for the next start. Events go to one window by its label, and commands know their window from Tauri, not from
// what the page says.
use crate::exit::{Barrier, Closes, OnClose, OnCloseAnswer, Outcome, Purpose, Then};
use crate::menu_spec::{this_os, Os};
use crate::registry::{Claim, OpenTo, Registry};
use crate::session::{self, Bounds, Exit, Session, WindowEntry, Writer};
#[cfg(target_os = "macos")]
use crate::system_open::Pushed;
use crate::system_open::{Receiver, Request};
use crate::{doc, save, watch, Changed, FilePayload};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, RunEvent, WebviewWindow, WindowEvent};

// what the editor of a window last told, with the document generation it was told for and its number in the window
#[derive(Debug, Clone)]
struct Snapshot {
    generation: u64,
    seq: u64,
    state: Value,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct Geometry {
    // the last normal place: a maximized, full-screen or minimized window does not change it
    bounds: Option<Bounds>,
    maximized: bool,
    full_screen: bool,
    // the normal place before the last one (record_place); not in the session
    before: Option<Bounds>,
}

// What a window's place event leaves in its geometry: a normal place is recorded (the one before it kept), a mode only
// sets its flag. On Linux the configure event with a mode's size comes before the window's state (measured 27.11 under
// Xfce, probes/d87/maximize-probe.py), so the size a window took to maximize or go full screen was recorded as its normal
// place first: when the mode shows and the recorded place is the window's present one, the place before it comes back
pub(crate) fn record_place(
    os: Os,
    g: Geometry,
    now: Option<Bounds>,
    maximized: bool,
    full_screen: bool,
    minimized: bool,
) -> Geometry {
    let mut out = Geometry { maximized, full_screen, ..g };
    let near = |a: &Bounds, b: &Bounds| {
        (a.x - b.x).abs() <= 1.0
            && (a.y - b.y).abs() <= 1.0
            && (a.width - b.width).abs() <= 1.0
            && (a.height - b.height).abs() <= 1.0
    };
    if !(maximized || full_screen || minimized) {
        // on Linux a place recorded again unchanged keeps the one before it (the give-back below needs it)
        if let Some(b) = now.filter(|b| os != Os::Linux || g.bounds.as_ref().is_none_or(|kept| !near(kept, b))) {
            out.before = g.bounds;
            out.bounds = Some(b);
        }
    } else if os == Os::Linux && (maximized || full_screen) && !(g.maximized || g.full_screen) {
        if let (Some(kept), Some(present), Some(before)) = (g.bounds, now, g.before) {
            if near(&kept, &present) {
                out.bounds = Some(before);
                out.before = None;
            }
        }
    }
    out
}

struct OneWindow {
    // the page listens to the shell: it said so with page_ready (plan D-82), after it subscribed to every event
    ready: bool,
    docs: Arc<doc::Documents>,
    watch: Arc<watch::Watch>,
    // the offers the window has not taken or turned down yet: kept until it answers (plan D-82)
    offers: Vec<FilePayload>,
    snapshot: Option<Snapshot>,
    geometry: Geometry,
}

pub struct Shell {
    registry: Mutex<Registry>,
    windows: Mutex<HashMap<String, OneWindow>>,
    writer: Writer,
    exit: Mutex<Exit>,
    open_in_preview: AtomicBool,
    barrier: Mutex<Barrier>,
    started: std::time::Instant,
    ticking: AtomicBool,
    // macOS waits for one answer to the quit it asked for (Dock, logout)
    system_waiting: AtomicBool,
    // windows whose Tauri window is being built off the call (off_the_call): the last window gone does not end the app
    // while one is on its way
    on_the_way: AtomicUsize,
    closes: Mutex<Closes>,
    // the empty window the start made when it had nothing to open, until its page listens (plan D-82)
    startup: Mutex<Option<String>>,
}

// labels w1, w2, …: in the session the windows keep the order they were made in
fn label_number(label: &str) -> u64 {
    label.trim_start_matches('w').parse().unwrap_or(u64::MAX)
}

// A window that closes lets go of the app menu first: on Windows it would take the menu of every window with it
// (win_menu.rs). Called on the window's own thread, where its close is decided.
#[cfg_attr(not(windows), allow(unused_variables))]
fn let_go_of_menu(app: &AppHandle, label: &str) {
    #[cfg(windows)]
    if let Some(window) = app.get_webview_window(label) {
        crate::win_menu::detach(&window);
    }
}

pub fn log(line: impl AsRef<str>) {
    eprintln!("podlite session: {}", line.as_ref());
}

impl Shell {
    pub fn new(writer: Writer, open_in_preview: bool) -> Shell {
        Shell {
            registry: Mutex::new(Registry::default()),
            windows: Mutex::new(HashMap::new()),
            writer,
            exit: Mutex::new(Exit::Running),
            open_in_preview: AtomicBool::new(open_in_preview),
            barrier: Mutex::new(Barrier::default()),
            started: std::time::Instant::now(),
            ticking: AtomicBool::new(false),
            system_waiting: AtomicBool::new(false),
            on_the_way: AtomicUsize::new(0),
            closes: Mutex::new(Closes::default()),
            startup: Mutex::new(None),
        }
    }

    // the protocol's clock: milliseconds since the shell started
    fn now(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    pub fn open_in_preview(&self) -> bool {
        self.open_in_preview.load(Ordering::Relaxed)
    }

    pub fn set_open_in_preview(&self, on: bool) {
        self.open_in_preview.store(on, Ordering::Relaxed);
        self.changed();
    }

    // The session as it stands: every window, in the order they were made. It is read from the registry, where Open
    // routes and claims a file in one step: a window keeps the file being opened in it, read or not, and a window
    // routed but not yet made is there with its file, so a Quit or a crash meanwhile brings the file back
    // (locks: registry, then windows).
    pub fn session(&self) -> Session {
        let registry = self.registry.lock().unwrap();
        let windows = self.windows.lock().unwrap();
        let mut labels = registry.labels();
        labels.sort_by_key(|l| label_number(l));
        Session {
            windows: labels
                .iter()
                .filter_map(|label| {
                    let w = windows.get(label);
                    let file = w.and_then(|w| w.docs.path()).or_else(|| registry.being_opened_in(label));
                    let file_path = file.map(|p| p.to_string_lossy().into_owned());
                    match w {
                        Some(w) => Some(WindowEntry {
                            file_path,
                            bounds: w.geometry.bounds,
                            is_maximized: w.geometry.maximized,
                            is_full_screen: w.geometry.full_screen,
                            editor_state: w.snapshot.as_ref().map(|s| s.state.clone()),
                        }),
                        None => file_path.map(|file_path| WindowEntry {
                            file_path: Some(file_path),
                            bounds: None,
                            is_maximized: false,
                            is_full_screen: false,
                            editor_state: None,
                        }),
                    }
                })
                .collect(),
            open_in_preview: self.open_in_preview(),
        }
    }

    // something of the session changed: the writer gets the new version, unless the last one is being written
    fn changed(&self) {
        if *self.exit.lock().unwrap() == Exit::Running && !cfg!(feature = "red-background") {
            self.writer.changed(self.session());
        }
    }

    pub fn docs(&self, label: &str) -> Option<Arc<doc::Documents>> {
        self.windows.lock().unwrap().get(label).map(|w| Arc::clone(&w.docs))
    }

    pub fn watch(&self, label: &str) -> Option<Arc<watch::Watch>> {
        self.windows.lock().unwrap().get(label).map(|w| Arc::clone(&w.watch))
    }

    pub fn take_files(&self, label: &str) -> Vec<FilePayload> {
        // given, not taken away: an answer lost on its way leaves them here for the next take
        self.windows.lock().unwrap().get(label).map(|w| w.offers.clone()).unwrap_or_default()
    }

    // a file read for a window and claimed for it; a file it cannot read gives the error back
    fn offer(&self, label: &str, path: &Path, editor_state: Option<Value>) -> std::io::Result<FilePayload> {
        let docs = self.docs(label).ok_or_else(|| std::io::Error::other("no such window"))?;
        let mut file = crate::read_document(&docs, path)?;
        if let Some(target) = docs.offer_path(file.offer_id) {
            let _ = self.registry.lock().unwrap().claim(&target, label, Claim::Offered(file.offer_id));
        }
        file.editor_state = editor_state;
        file.open_in_preview = self.open_in_preview();
        self.changed();
        Ok(file)
    }

    // the window answered an offer: it leaves the window's list
    fn answered(&self, label: &str, offer_id: u64) {
        if let Some(w) = self.windows.lock().unwrap().get_mut(label) {
            w.offers.retain(|o| o.offer_id != offer_id);
        }
    }

    // The page subscribed to every event of the shell: from now on a close asks it (D-80), and the window is no longer
    // the start's window a late file from the system may still go into.
    pub fn page_ready(&self, label: &str) {
        if let Some(w) = self.windows.lock().unwrap().get_mut(label) {
            w.ready = true;
        }
        let mut startup = self.startup.lock().unwrap();
        if startup.as_deref() == Some(label) {
            *startup = None;
        }
    }

    pub fn accept(&self, label: &str, offer_id: u64) -> Result<(u64, u64, Option<doc::Change>, bool), String> {
        self.answered(label, offer_id);
        let docs = self.docs(label).ok_or("no such window")?;
        let (generation, version, change) = docs.accept(offer_id)?;
        if let Some(path) = docs.path() {
            self.registry.lock().unwrap().holds(label, &path);
        }
        self.changed();
        Ok((generation, version, change, docs.watching()))
    }

    pub fn decline(&self, app: &AppHandle, label: &str, offer_id: u64) {
        self.answered(label, offer_id);
        let Some(path) = self.docs(label).and_then(|d| d.decline(offer_id)) else { return };
        let reopen = self.release(&path, label);
        if reopen {
            open_file(app, None, &path);
        }
    }

    // a claim on a file being opened ends: the session no longer has the file, and the writer gets that version
    fn release(&self, path: &Path, label: &str) -> bool {
        let reopen = self.registry.lock().unwrap().release(path, label);
        self.changed();
        reopen
    }

    // Claims the file a save writes into: refused while another window holds or claims it
    pub fn claim_for_save(&self, label: &str, target: &Path) -> Result<(), String> {
        self.registry.lock().unwrap().claim(target, label, Claim::Saving)
    }

    // A save ended: the window holds the file it wrote (if it still lives), the claim goes either way, and a file
    // waiting for this save to end is opened now.
    pub fn save_ended(&self, app: &AppHandle, label: &str, target: &Path, written: Option<&Path>) {
        let reopen = {
            let mut registry = self.registry.lock().unwrap();
            if let Some(path) = written.filter(|_| registry.has(label)) {
                registry.holds(label, path);
            }
            registry.release(target, label)
        };
        if written.is_some() {
            self.changed();
        }
        if reopen {
            open_file(app, None, target);
        }
    }

    // A snapshot of a window's editor: taken only for the document the window holds now and newer than the last one;
    // a window still waiting for the document it is to restore sends none that count.
    pub fn snapshot(&self, label: &str, generation: u64, seq: u64, state: Value) -> bool {
        let waiting = self.registry.lock().unwrap().waits_for_offer(label);
        let taken = {
            let mut windows = self.windows.lock().unwrap();
            let Some(w) = windows.get_mut(label) else { return false };
            let newer = match &w.snapshot {
                Some(s) => generation > s.generation || (generation == s.generation && seq > s.seq),
                None => true,
            };
            if waiting || generation != w.docs.generation() || !newer {
                false
            } else {
                w.snapshot = Some(Snapshot { generation, seq, state });
                true
            }
        };
        if taken {
            self.changed();
        }
        taken
    }

    // the page of a window (re)loads: until it asks for its files again it does not listen
    pub fn page_loading(&self, label: &str) {
        if let Some(w) = self.windows.lock().unwrap().get_mut(label) {
            w.ready = false;
        }
    }

    pub fn focus(&self, label: &str, focused: bool) {
        self.registry.lock().unwrap().focus(label, focused);
    }

    // a quit attempt runs (D-80): no new window comes meanwhile
    pub fn quit_running(&self) -> bool {
        self.barrier.lock().unwrap().holds_closes()
    }

    pub fn has_dialog(&self, label: &str) -> bool {
        self.barrier.lock().unwrap().has_dialog(label)
    }

    pub fn menu_target(&self) -> Option<String> {
        self.registry.lock().unwrap().menu_target()
    }

    pub fn labels(&self) -> Vec<String> {
        self.registry.lock().unwrap().labels()
    }

    pub fn first_empty(&self) -> Option<String> {
        let registry = self.registry.lock().unwrap();
        let mut labels = registry.labels();
        labels.sort_by_key(|l| label_number(l));
        labels.into_iter().find(|l| registry.is_empty(l))
    }

    fn place_changed(&self, window: &WebviewWindow) {
        let maximized = window.is_maximized().unwrap_or(false);
        let full_screen = observed_full_screen(window).unwrap_or_else(|| window.is_fullscreen().unwrap_or(false));
        let minimized = window.is_minimized().unwrap_or(false);
        let now = logical_bounds(window);
        let bounds = if maximized || full_screen || minimized { None } else { now };
        log(format!("place of {}: {bounds:?} maximized {maximized} full screen {full_screen}", window.label()));
        if let Some(w) = self.windows.lock().unwrap().get_mut(window.label()) {
            w.geometry = record_place(this_os(), w.geometry, now, maximized, full_screen, minimized);
        }
        self.changed();
    }

    // A window is gone. While the app runs it leaves the session, and the offers it had not taken go to a new window;
    // when the app quits, the session was already written with it.
    fn destroyed(self: &Arc<Self>, app: &AppHandle, label: &str) {
        self.closes.lock().unwrap().gone(label);
        let outcome =
            if cfg!(feature = "red-barrier") { Outcome::Pending } else { self.barrier.lock().unwrap().gone(label) };
        self.apply(app, outcome);
        if *self.exit.lock().unwrap() != Exit::Running {
            return;
        }
        let waiting = self.registry.lock().unwrap().remove(label);
        self.windows.lock().unwrap().remove(label);
        self.changed();
        // from the window's event handler (off_the_call)
        inside_a_call(|| {
            for (path, _) in waiting {
                open_file(app, None, &path);
            }
        });
    }

    // An exit request (the Quit item, the last window on Windows and Linux): held and turned into an attempt of the
    // quit protocol, unless the protocol has let the exit go.
    pub fn exit_requested(self: &Arc<Self>, app: &AppHandle, api: &tauri::ExitRequestApi) {
        let allowed = *self.exit.lock().unwrap() == Exit::Allowed;
        log(format!("exit requested: {}", if allowed { "let" } else { "held" }));
        if allowed || cfg!(feature = "red-quit-nowait") {
            return;
        }
        api.prevent_exit();
        self.begin(app, Purpose::Quit, false);
    }

    // A quit macOS asks for (Dock, logout, AppleScript): true when it is to wait for the protocol's answer, false
    // when the protocol has already let the exit go. (Only macOS asks: the hook is quit_hook.rs.)
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn system_quit(self: &Arc<Self>, app: &AppHandle) -> bool {
        if *self.exit.lock().unwrap() == Exit::Allowed {
            return false;
        }
        self.system_waiting.store(true, Ordering::SeqCst);
        self.begin(app, Purpose::Quit, true);
        true
    }

    // Restart to Update (plan D-85): an attempt of its own, told to the update before anything of it is carried out;
    // during another attempt nothing starts (the update would only join it)
    #[cfg_attr(not(feature = "updater"), allow(dead_code))]
    pub fn begin_update(self: &Arc<Self>, app: &AppHandle, started: impl FnOnce(u64)) {
        let windows = self.labels();
        let outcome = {
            let mut barrier = self.barrier.lock().unwrap();
            if barrier.running().is_some() || barrier.holds_closes() {
                log("update: an attempt runs; restart not started");
                return;
            }
            let outcome = barrier.start(Purpose::Update, windows, false, self.now());
            if let Some((attempt, Purpose::Update)) = barrier.running() {
                started(attempt);
            }
            outcome
        };
        self.apply(app, outcome);
        self.tick_while_needed(app);
    }

    // the update question waits while an attempt runs or a dialog of the shell is open
    #[cfg_attr(not(feature = "updater"), allow(dead_code))]
    pub fn update_busy(&self) -> bool {
        let barrier = self.barrier.lock().unwrap();
        barrier.holds_closes() || barrier.any_dialog()
    }

    #[cfg_attr(not(feature = "updater"), allow(dead_code))]
    pub fn attempt_running(&self) -> bool {
        self.barrier.lock().unwrap().holds_closes()
    }

    pub fn begin(self: &Arc<Self>, app: &AppHandle, purpose: Purpose, from_system: bool) {
        let windows = self.labels();
        let outcome = self.barrier.lock().unwrap().start(purpose, windows, from_system, self.now());
        self.apply(app, outcome);
        self.tick_while_needed(app);
    }

    // the answer of a window to the quit question
    pub fn quit_answer(self: &Arc<Self>, app: &AppHandle, label: &str, attempt: u64, ready: bool, reason: &str) {
        // the control's own fault is the early close; the window still lets go of the menu first, on its own thread
        if cfg!(feature = "red-barrier") && ready {
            if let Some(window) = app.get_webview_window(label) {
                let (app, label, w) = (app.clone(), label.to_string(), window.clone());
                let _ = window.run_on_main_thread(move || {
                    let_go_of_menu(&app, &label);
                    let _ = w.destroy();
                });
            }
        }
        let outcome = self.barrier.lock().unwrap().answer(attempt, label, ready, reason, self.now());
        self.apply(app, outcome);
    }

    // a dialog of the shell opens or closes in a window: its clock stands while one is open
    pub fn dialog(&self, label: &str, open: bool) {
        self.barrier.lock().unwrap().dialog(label, open, self.now());
    }

    fn apply(self: &Arc<Self>, app: &AppHandle, outcome: Outcome) {
        match outcome {
            Outcome::Ask { attempt, window } => {
                log(format!("quit {attempt}: asking {window}"));
                let _ = app.emit_to(window.as_str(), "quit-requested", serde_json::json!({ "attempt": attempt }));
            }
            Outcome::Go { attempt, .. } => self.go(app, attempt),
            Outcome::Blocked { attempt, window, reason } => {
                log(format!("quit {attempt} stopped by {}: {reason}", window.as_deref().unwrap_or("the shell")));
                self.registry.lock().unwrap().unquit();
                self.exit.lock().unwrap().back();
                for label in self.labels() {
                    let _ = app.emit_to(label.as_str(), "quit-blocked", serde_json::json!({ "attempt": attempt }));
                }
                self.answer_system(app, false);
                // PDF exports are taken again (plan D-84)
                app.state::<Arc<crate::export_pdf::Exports>>().reopen();
                // files from the system that waited for the quit go on now
                app.state::<Mutex<Receiver>>().lock().unwrap().reopen();
                wake_requests(app);
                // an update this attempt carried goes no further; one waiting to ask may ask now (plan D-85)
                crate::update::stopped(app, attempt);
                crate::update::freed(app);
            }
            Outcome::Pending | Outcome::Stale => {}
        }
    }

    // Every window said ready. Under the registry's lock the windows are checked against the ones that agreed and no
    // new window or document comes in; then the last session is written and the purpose carried out, once.
    fn go(self: &Arc<Self>, app: &AppHandle, attempt: u64) {
        // under the barrier's lock, so macOS's time cannot stop the attempt between the check and the start of the write
        // (locks: barrier, then registry and exit)
        let outcome = {
            let mut barrier = self.barrier.lock().unwrap();
            let Some(agreed) = barrier.going_with(attempt) else { return };
            let mut registry = self.registry.lock().unwrap();
            if registry.labels().into_iter().collect::<std::collections::BTreeSet<_>>() != agreed {
                drop(registry);
                barrier.failed(attempt, "the windows changed")
            } else {
                registry.quit();
                drop(registry);
                // no new PDF export joins a quit that goes (plan D-84)
                app.state::<Arc<crate::export_pdf::Exports>>().close_for(attempt);
                // what came from the system while the windows were asked goes no further: the app quits; what comes
                // later is dropped as it comes (and said so)
                let dropped = app.state::<Mutex<Receiver>>().lock().unwrap().close_for_quit();
                if dropped > 0 {
                    log(format!("{dropped} request(s) from the system dropped: the app quits"));
                }
                if !self.exit.lock().unwrap().writing() {
                    return;
                }
                Outcome::Pending
            }
        };
        if outcome != Outcome::Pending {
            return self.apply(app, outcome);
        }
        for label in self.labels() {
            if let Some(window) = app.get_webview_window(&label) {
                self.place_changed_quietly(&window);
            }
        }
        let last = self.session();
        let shell = Arc::clone(self);
        let app = app.clone();
        std::thread::spawn(move || {
            if !cfg!(feature = "red-exit") {
                match shell.writer.last(last) {
                    Ok(()) => log("last version written"),
                    Err(e) => log(format!("last version not written: {e}")),
                }
            }
            // the quit is decided and the exit allowed in one step, so macOS's time cannot run out in between
            let then = {
                let mut barrier = shell.barrier.lock().unwrap();
                let then = barrier.written(attempt);
                if then == Some(Then::Exit) {
                    shell.exit.lock().unwrap().written();
                }
                then
            };
            match then {
                Some(Then::Exit) => {
                    // an export writing its file is waited for, the others given up and their folders removed
                    let exports = Arc::clone(&app.state::<Arc<crate::export_pdf::Exports>>());
                    let printer = crate::export_print::TauriPrinter::new(app.clone(), Arc::clone(&exports));
                    exports.finish_for_exit(
                        &printer,
                        std::time::Duration::from_secs(10),
                        std::time::Duration::from_millis(250),
                    );
                    if !shell.answer_system(&app, true) {
                        app.exit(0);
                    }
                }
                // the update's installer (plan D-85), after what a quit does before it ends: an export writing its file
                // is waited for, the others given up. Installed on macOS and Linux: the app restarts (or ends, when macOS
                // asked it to quit); on Windows a started installer ends the process itself. A failure brings the
                // windows back.
                Some(Then::Install) => {
                    let exports = Arc::clone(&app.state::<Arc<crate::export_pdf::Exports>>());
                    let printer = crate::export_print::TauriPrinter::new(app.clone(), Arc::clone(&exports));
                    exports.finish_for_exit(
                        &printer,
                        std::time::Duration::from_secs(10),
                        std::time::Duration::from_millis(250),
                    );
                    match crate::update::install(&app, attempt) {
                        Ok(()) => {
                            shell.exit.lock().unwrap().written();
                            if !shell.answer_system(&app, true) {
                                app.request_restart();
                            }
                        }
                        Err(e) => {
                            log(format!("update not installed: {e}"));
                            let outcome = shell.barrier.lock().unwrap().failed(attempt, &e);
                            shell.apply(&app, outcome);
                        }
                    }
                }
                // stopped while it was written: the app runs on
                None => {}
            }
        });
    }

    // macOS gets its one answer, if it waits for one; true when it did
    fn answer_system(&self, app: &AppHandle, quit: bool) -> bool {
        if !self.system_waiting.swap(false, Ordering::SeqCst) {
            return false;
        }
        self.barrier.lock().unwrap().system_answered();
        crate::quit_hook::reply(app, quit);
        true
    }

    // the protocol's time passes on a thread of its own while an attempt runs or macOS waits
    fn tick_while_needed(self: &Arc<Self>, app: &AppHandle) {
        if self.ticking.swap(true, Ordering::SeqCst) {
            return;
        }
        let shell = Arc::clone(self);
        let app = app.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(250));
            let outcome = shell.barrier.lock().unwrap().tick(shell.now());
            shell.apply(&app, outcome);
            let needed = |shell: &Shell| {
                let barrier = shell.barrier.lock().unwrap();
                barrier.holds_closes() || barrier.waits_for_system()
            };
            if !needed(&shell) {
                shell.ticking.store(false, Ordering::SeqCst);
                // an attempt that started meanwhile found the flag still set and no thread of its own: this one goes on
                if !needed(&shell) || shell.ticking.swap(true, Ordering::SeqCst) {
                    return;
                }
            }
        });
    }

    // A window is asked to close (its button, Close Window): held while a quit runs; otherwise held and the window
    // asked about its unsaved text, once; its yes lets the next close through (exit.rs, Closes).
    fn close_requested(&self, app: &AppHandle, label: &str, api: &tauri::CloseRequestApi) {
        if cfg!(feature = "red-close") {
            return let_go_of_menu(app, label);
        }
        // a page not listening yet holds no text anyone typed, and would never answer: the window closes
        let ready = self.windows.lock().unwrap().get(label).is_some_and(|w| w.ready);
        if !ready {
            let_go_of_menu(app, label);
            return log(format!("close {label}: the page does not listen yet"));
        }
        let quitting = self.barrier.lock().unwrap().holds_closes();
        let on = self.closes.lock().unwrap().requested(label, quitting);
        log(format!("close {label}: {on:?}"));
        match on {
            OnClose::Let => let_go_of_menu(app, label),
            OnClose::Hold => api.prevent_close(),
            OnClose::Ask(request) => {
                api.prevent_close();
                let _ = app.emit_to(label, "close-requested", serde_json::json!({ "request": request }));
            }
        }
    }

    // the window's answer about closing
    pub fn close_answer(&self, app: &AppHandle, label: &str, request: u64, ok: bool) {
        let quitting = self.barrier.lock().unwrap().holds_closes();
        let answer = self.closes.lock().unwrap().answered(label, request, ok, quitting);
        log(format!("close {label} answered {ok}: {answer:?}"));
        match answer {
            OnCloseAnswer::Close => {
                if let Some(window) = app.get_webview_window(label) {
                    let _ = window.close();
                }
            }
            OnCloseAnswer::Blocked => {
                let _ = app.emit_to(label, "close-blocked", serde_json::json!({ "request": request }));
            }
            OnCloseAnswer::Stay | OnCloseAnswer::Stale => {}
        }
    }

    fn place_changed_quietly(&self, window: &WebviewWindow) {
        let maximized = window.is_maximized().unwrap_or(false);
        let full_screen = window.is_fullscreen().unwrap_or(false);
        if let Some(w) = self.windows.lock().unwrap().get_mut(window.label()) {
            w.geometry.maximized = maximized;
            w.geometry.full_screen = full_screen;
        }
    }
}

// The place of a window the session keeps, in logical units, as Electron's getBounds gave it: the outer box on macOS and
// Windows, the client box on Linux (measured 27.11, probes/d87/electron-bounds.sh). On Linux the shell keeps the
// frame's corner and the client's size: tao 0.37.2 holds the window's corner as its outer size until the first configure
// event, and a window built at that corner with that client size needs its frame nowhere (plan D-87, S05)
pub fn kept_bounds(os: Os, outer_position: (f64, f64), inner_size: (f64, f64), outer_size: (f64, f64)) -> Bounds {
    let (width, height) = if os == Os::Linux { inner_size } else { outer_size };
    Bounds { x: outer_position.0, y: outer_position.1, width, height }
}

fn logical_bounds(window: &WebviewWindow) -> Option<Bounds> {
    let scale = window.scale_factor().ok()?;
    let position = window.outer_position().ok()?.to_logical::<f64>(scale);
    let inner = window.inner_size().ok()?.to_logical::<f64>(scale);
    let outer = window.outer_size().ok()?.to_logical::<f64>(scale);
    Some(kept_bounds(this_os(), (position.x, position.y), (inner.width, inner.height), (outer.width, outer.height)))
}

// whether a place shows on one of the monitors (position and size in logical units): a place left on a monitor that is
// gone puts the window in the middle instead
fn on_a_monitor(monitors: &[tauri::Monitor], b: &Bounds) -> bool {
    monitors.iter().any(|m| {
        let scale = m.scale_factor();
        let p = m.position().to_logical::<f64>(scale);
        let s = m.size().to_logical::<f64>(scale);
        b.x < p.x + s.width && b.x + b.width > p.x && b.y < p.y + s.height && b.y + b.height > p.y
    })
}

// How a window is built for its kept place. On Linux the place goes into the build itself (the client size, and the
// frame's corner or the middle of the screen); elsewhere the window is built as any other and placed after (place)
#[derive(Debug, Clone, PartialEq)]
pub enum BuildPlace {
    Default,
    At { x: f64, y: f64, width: f64, height: f64 },
    Centered { width: f64, height: f64 },
}

pub fn build_place(os: Os, bounds: Option<&Bounds>, on_monitor: bool) -> BuildPlace {
    match bounds {
        Some(b) if os == Os::Linux && on_monitor => BuildPlace::At { x: b.x, y: b.y, width: b.width, height: b.height },
        Some(b) if os == Os::Linux => BuildPlace::Centered { width: b.width, height: b.height },
        _ => BuildPlace::Default,
    }
}

// The inner size that gives a window the kept outer size: the frame, measured on the window just made in physical
// pixels, is taken off in logical units
pub fn inner_for(outer: &Bounds, outer_physical: (u32, u32), inner_physical: (u32, u32), scale: f64) -> (f64, f64) {
    let frame_w = (outer_physical.0 as f64 - inner_physical.0 as f64) / scale;
    let frame_h = (outer_physical.1 as f64 - inner_physical.1 as f64) / scale;
    (outer.width - frame_w, outer.height - frame_h)
}

// The window gets its place: the outer size is what was kept, so the frame measured on the window just made is taken
// off the inner size; then maximized or full screen. On Linux the place came with the build (build_place): the frame
// of a window just made is not known there (kept_bounds)
fn place(window: &WebviewWindow, geometry: &Geometry) {
    if let (Some(b), false) = (geometry.bounds, this_os() == Os::Linux) {
        if window.available_monitors().map(|monitors| on_a_monitor(&monitors, &b)).unwrap_or(true) {
            let _ = window.set_position(LogicalPosition::new(b.x, b.y));
            if let (Ok(scale), Ok(outer), Ok(inner)) = (window.scale_factor(), window.outer_size(), window.inner_size())
            {
                let (width, height) = inner_for(&b, (outer.width, outer.height), (inner.width, inner.height), scale);
                let _ = window.set_size(LogicalSize::new(width, height));
            }
        } else {
            let _ = window.center();
        }
    }
    if geometry.maximized {
        let _ = window.maximize();
    }
    if geometry.full_screen {
        let _ = window.set_fullscreen(true);
    }
}

// Full screen as the window manager has it: on Linux tao's getter gives the last request, the GDK window its state
// (plan D-87, S05); None off Linux, or off the main thread, where GTK cannot be asked
fn observed_full_screen(window: &WebviewWindow) -> Option<bool> {
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::WidgetExt;
        if !gtk::is_initialized_main_thread() {
            return None;
        }
        let gdk = window.gtk_window().ok()?.window()?;
        Some(gdk.state().contains(gtk::gdk::WindowState::FULLSCREEN))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = window;
        None
    }
}

// On Linux full screen turned on or off brings no Moved or Resized from tao: the GDK window's own state event tells the
// session (plan D-87, S05)
fn watch_full_screen(app: &AppHandle, window: &WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        let (app, label, of) = (app.clone(), window.label().to_string(), window.clone());
        let _ = window.run_on_main_thread(move || {
            use gtk::prelude::WidgetExt;
            let Ok(gtk_window) = of.gtk_window() else { return };
            gtk_window.connect_window_state_event(move |_, event| {
                if event.changed_mask().contains(gtk::gdk::WindowState::FULLSCREEN) {
                    if let Some(window) = app.get_webview_window(&label) {
                        app.state::<Arc<Shell>>().place_changed(&window);
                    }
                }
                gtk::glib::Propagation::Proceed
            });
        });
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (app, window);
    }
}

// On Linux Cut, Copy and Paste show their shortcut without registering it (menu_spec::SHOWN_ONLY), as Electron's roles
// do: the label of each item in the window's own menu bar (muda makes one per window, a child of the window's box) gets
// the shortcut by hand
fn show_edit_keys(window: &WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        let of = window.clone();
        let _ = window.run_on_main_thread(move || {
            use gtk::prelude::*;
            let Ok(vbox) = of.default_vbox() else { return };
            let Some(bar) = vbox.children().into_iter().find_map(|c| c.downcast::<gtk::MenuBar>().ok()) else {
                log(format!("edit keys of {}: no menu bar", of.label()));
                return;
            };
            let mut shown = 0;
            for top in bar.children() {
                let Some(menu) = top.downcast::<gtk::MenuItem>().ok().and_then(|t| t.submenu()) else { continue };
                let Ok(menu) = menu.downcast::<gtk::Menu>() else { continue };
                for entry in menu.children() {
                    let Some(label) = entry.downcast::<gtk::Bin>().ok().and_then(|b| b.child()) else { continue };
                    let Ok(label) = label.downcast::<gtk::AccelLabel>() else { continue };
                    let text = label.text();
                    let names = [("Cut", "edit-cut"), ("Copy", "edit-copy"), ("Paste", "edit-paste")];
                    let Some((_, id)) = names.iter().find(|(name, _)| text == *name) else { continue };
                    if let Some((_, key)) = crate::menu_spec::SHOWN_ONLY.iter().find(|(i, _)| i == id) {
                        label.set_accel(
                            gtk::glib::translate::IntoGlib::into_glib(gtk::gdk::keys::Key::from_unicode(*key)),
                            gtk::gdk::ModifierType::CONTROL_MASK,
                        );
                        shown += 1;
                    }
                }
            }
            if shown != crate::menu_spec::SHOWN_ONLY.len() {
                log(format!("edit keys of {}: {shown} labels of {}", of.label(), crate::menu_spec::SHOWN_ONLY.len()));
            }
        });
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = window;
    }
}

// Makes a window. With an entry of the session it gets that place and editor state; with a file, an offer of it waits
// for the window to take it. A file that is gone leaves the window empty without a word; another refusal is said in
// the window.
// Windows: a webview built inside a synchronous command or an event handler never gets its page — WebView2 waits for the
// thread the call holds (Tauri's own warning on WebviewWindowBuilder::new; measured in the Windows VM, plan D-86: Ctrl+N
// gave a white window). Such a call marks itself (inside_a_call), and make_window then builds the Tauri window from a
// thread of its own; everything the registry, the session and the quit protocol see is done before, in the call, as on
// the other systems (a window whose Tauri window is on its way is to them a window whose page does not listen yet).
// While one is on its way the app is not ended by its last window going (on_run_event); if no window came of it and
// none is left, the app ends as it would have. Everywhere else the build is made at once.
thread_local! {
    static INSIDE_A_CALL: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub fn inside_a_call<T>(run: impl FnOnce() -> T) -> T {
    let before = INSIDE_A_CALL.with(|c| c.replace(true));
    let result = run();
    INSIDE_A_CALL.with(|c| c.set(before));
    result
}

// A build made at once answers how it went; one off the call answers Ok and tells its failure itself (build).
fn off_the_call(
    app: &AppHandle,
    make: impl FnOnce(&AppHandle) -> tauri::Result<()> + Send + 'static,
) -> tauri::Result<()> {
    if !cfg!(windows) || !INSIDE_A_CALL.with(|c| c.get()) {
        return make(app);
    }
    let app = app.clone();
    let shell = Arc::clone(&app.state::<Arc<Shell>>());
    shell.on_the_way.fetch_add(1, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        let _ = make(&app);
        let left = shell.on_the_way.fetch_sub(1, Ordering::SeqCst) - 1;
        if left == 0 && shell.labels().is_empty() && *shell.exit.lock().unwrap() == Exit::Running {
            log("no window came of it and none is left: the app ends");
            app.exit(0);
        }
    });
    Ok(())
}

pub fn open_window(app: &AppHandle, entry: Option<&WindowEntry>, file: Option<&Path>) -> tauri::Result<String> {
    let label = app.state::<Arc<Shell>>().registry.lock().unwrap().new_label();
    make_window(app, label, entry, file)
}

// makes the window under a label the registry gave; no window is made once the app quits
fn make_window(
    app: &AppHandle,
    label: String,
    entry: Option<&WindowEntry>,
    file: Option<&Path>,
) -> tauri::Result<String> {
    let shell = app.state::<Arc<Shell>>();
    let to = label.clone();
    let handle = app.clone();
    let docs = Arc::new(doc::Documents::new(move |change| {
        handle.emit_to(to.as_str(), "file-changed-on-disk", Changed::from(change)).is_ok()
    }));
    let to = label.clone();
    let handle = app.clone();
    let watch = Arc::new(watch::Watch::new(move |paths| {
        let _ = handle.emit_to(to.as_str(), "include-target-changed", serde_json::json!({ "absPaths": paths }));
    }));
    let geometry = entry
        .map(|e| Geometry { bounds: e.bounds, maximized: e.is_maximized, full_screen: e.is_full_screen, before: None })
        .unwrap_or_default();
    // the kept editor state stands for the window until its editor tells a newer one
    let snapshot = entry.and_then(|e| e.editor_state.clone()).map(|state| Snapshot { generation: 0, seq: 0, state });
    {
        // Quit and a new window cannot cross: under the registry's lock either the window is in before the last
        // session is taken, or the app is quitting and no window is made (locks: registry, then windows)
        let mut registry = shell.registry.lock().unwrap();
        if registry.quitting() {
            return Ok(label);
        }
        registry.add(&label);
        // a restored window claims its file here, as Open does when it routes one (see session)
        if let Some(path) = file {
            let target = save::save_target(path).unwrap_or_else(|_| path.to_path_buf());
            if registry.owner_of(&target).is_none() {
                let _ = registry.claim(&target, &label, Claim::Offered(0));
            }
        }
        shell
            .windows
            .lock()
            .unwrap()
            .insert(label.clone(), OneWindow { ready: false, docs, watch, offers: Vec::new(), snapshot, geometry });
    }
    // a window made during a quit attempt was not asked: the attempt stops
    let appeared = shell.barrier.lock().unwrap().appeared(&label);
    shell.apply(app, appeared);
    let mut refused = None;
    if let Some(path) = file {
        match shell.offer(&label, path, entry.and_then(|e| e.editor_state.clone())) {
            Ok(payload) => shell.windows.lock().unwrap().get_mut(&label).unwrap().offers.push(payload),
            Err(e) => {
                // the claim made when the file was routed here goes with the offer that did not come
                let target = save::save_target(path).unwrap_or_else(|_| path.to_path_buf());
                shell.release(&target, &label);
                if e.kind() != std::io::ErrorKind::NotFound {
                    refused = Some((path.to_path_buf(), e));
                }
            }
        }
    }
    let made = label.clone();
    off_the_call(app, move |app| build(app, &made, geometry, refused))?;
    Ok(label)
}

// The Tauri window of a window already in the registry (make_window), with its place, its events and the message about
// its file
fn build(
    app: &AppHandle,
    label: &str,
    geometry: Geometry,
    refused: Option<(PathBuf, std::io::Error)>,
) -> tauri::Result<()> {
    let shell = app.state::<Arc<Shell>>();
    let on_monitor = match (geometry.bounds.as_ref(), app.available_monitors()) {
        (Some(b), Ok(monitors)) => on_a_monitor(&monitors, b),
        _ => true,
    };
    let window = match crate::build_window(app, label, build_place(this_os(), geometry.bounds.as_ref(), on_monitor)) {
        Ok(window) => window,
        Err(e) => {
            // no window was made: nothing of it stays in the registry or the session, and a quit attempt that asks it
            // goes on as for a window gone
            log(format!("no window {label}: {e}"));
            shell.registry.lock().unwrap().remove(label);
            shell.windows.lock().unwrap().remove(label);
            let outcome = shell.barrier.lock().unwrap().gone(label);
            shell.apply(app, outcome);
            shell.changed();
            return Err(e);
        }
    };
    place(&window, &geometry);
    watch_full_screen(app, &window);
    show_edit_keys(&window);
    let events = app.clone();
    let of = label.to_string();
    window.on_window_event(move |event| {
        let shell = events.state::<Arc<Shell>>();
        match event {
            WindowEvent::Focused(focused) => shell.focus(&of, *focused),
            WindowEvent::Moved(_) | WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                if let Some(window) = events.get_webview_window(&of) {
                    shell.place_changed(&window);
                }
            }
            WindowEvent::CloseRequested { api, .. } => shell.close_requested(&events, &of, api),
            WindowEvent::Destroyed => shell.destroyed(&events, &of),
            // Linux only (the native handler is off elsewhere): the dropped files go to the window's page (drop.rs)
            WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, position }) => {
                if let Some(dropped) = crate::drop::dropped(paths, position.x, position.y, shell.has_dialog(&of)) {
                    let _ = events.emit_to(of.as_str(), "files-dropped", dropped);
                }
            }
            _ => {}
        }
    });
    if let Some((path, e)) = refused {
        crate::tell_error(&window, format!("Cannot open {}", crate::file_name(&path)), crate::read_error_detail(&e));
    }
    shell.changed();
    Ok(())
}

// A file asked for from a window (or from the command line, with no window): the window that has it is shown; an
// empty asking window takes it; otherwise a new window does. A file a closed window still saves into waits.
// A window brought forward, from the main thread: tao's set_focus on Linux asks GTK whether the window is visible first,
// and Open runs in a blocking task. tao presents with GDK_CURRENT_TIME, for which GTK takes the time of the last user
// event - after an Open dialog the Enter in it - and under Xfce the window stayed behind the dialog's parent, which the
// window manager focused later. A window asked forward by the dialog's choice is presented with the X server's time of
// a fresh event instead (plan D-87, S05: 0 of 3 before, 3 of 3 with it). Only then: a fresh time without a person's
// action would let a background request take the focus, so a second launch and the system's opens keep tao's way.
#[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
fn ask_forward(window: &WebviewWindow, by_dialog: bool) {
    let w = window.clone();
    let _ = window.run_on_main_thread(move || {
        let _ = w.unminimize();
        // a hidden window stays hidden, as tao's set_focus keeps it
        #[cfg(target_os = "linux")]
        if by_dialog && !cfg!(feature = "red-show-stale") && w.is_visible().unwrap_or(false) {
            if let Some(time) = present_with_server_time(&w) {
                log(format!("show {}: presented with server time {time}", w.label()));
                return;
            }
        }
        let focus = w.set_focus();
        log(format!("show {}: visible {:?}, focus {focus:?}", w.label(), w.is_visible()));
    });
}

// The window presented with the time the X server gives a fresh event; none when the window is not an X11 one
// (Wayland) or has no GDK window yet
#[cfg(target_os = "linux")]
fn present_with_server_time(window: &WebviewWindow) -> Option<u32> {
    use gtk::prelude::*;
    let gtk_window = window.gtk_window().ok()?;
    let x11 = gtk_window.window()?.downcast::<gdkx11::X11Window>().ok()?;
    let time = gdkx11::functions::x11_get_server_time(&x11);
    gtk_window.present_with_time(time);
    Some(time)
}

pub fn open_file(app: &AppHandle, from: Option<&str>, path: &Path) {
    open_file_asked(app, from, path, false);
}

// A file chosen in this process's Open dialog: the window that has it is brought forward with a fresh time (ask_forward)
pub fn open_file_from_dialog(app: &AppHandle, from: Option<&str>, path: &Path) {
    open_file_asked(app, from, path, true);
}

fn open_file_asked(app: &AppHandle, from: Option<&str>, path: &Path, by_dialog: bool) {
    let shell = app.state::<Arc<Shell>>();
    let target = save::save_target(path).unwrap_or_else(|_| path.to_path_buf());
    // decided and claimed in one step (see Registry::route): a new window has its label already, and no Tauri window
    let Some(to) = shell.registry.lock().unwrap().route(&target, from) else {
        log(format!("open: {} from {from:?}: nothing to do", target.display()));
        return;
    };
    log(format!("open: {} from {from:?}: {to:?}", target.display()));
    match to {
        OpenTo::Show(label) => {
            if let Some(window) = app.get_webview_window(&label) {
                ask_forward(&window, by_dialog);
            }
        }
        OpenTo::AfterSave => shell.registry.lock().unwrap().open_after_save(&target),
        // a label the shell has no window for yet is a new window (its Tauri window may be on its way, off_the_call)
        OpenTo::Into(label) if !shell.windows.lock().unwrap().contains_key(&label) => {
            // a file that cannot be read makes no window: the message goes to the window the Open came from
            let from_window = from.and_then(|f| app.get_webview_window(f));
            if let (Some(window), Err(e)) = (from_window, std::fs::File::open(path)) {
                let mut registry = shell.registry.lock().unwrap();
                registry.release(&target, &label);
                registry.remove(&label);
                drop(registry);
                shell.changed();
                crate::tell_error(
                    &window,
                    format!("Cannot open {}", crate::file_name(path)),
                    crate::read_error_detail(&e),
                );
                return;
            }
            if let Err(e) = make_window(app, label.clone(), None, Some(path)) {
                log(format!("no window for {}: {e}", path.display()));
                shell.release(&target, &label);
            }
        }
        // the offer waits in the window until it answers; the page is only woken to take it
        OpenTo::Into(label) => match shell.offer(&label, path, None) {
            Ok(payload) => {
                if let Some(w) = shell.windows.lock().unwrap().get_mut(&label) {
                    w.offers.push(payload);
                }
                let _ = app.emit_to(label.as_str(), "files-available", serde_json::json!({}));
            }
            Err(e) => {
                shell.release(&target, &label);
                if let Some(window) = app.get_webview_window(&label) {
                    crate::tell_error(
                        &window,
                        format!("Cannot open {}", crate::file_name(path)),
                        crate::read_error_detail(&e),
                    );
                }
            }
        },
        OpenTo::NewWindow => {}
    }
}

// At start: the Electron session comes in once, then the windows of the session; then the files that came before the
// start (the command line, macOS's Opened, a second launch), taken from the receiver once: the first goes to an empty
// window of the session if there is one, else each to its own window. With no window at all, one empty window: the
// start's window, which a file arriving just after the start still goes into (plan D-82).
pub fn restore(app: &AppHandle, session: &Session) -> tauri::Result<()> {
    for entry in &session.windows {
        let file = entry.file_path.as_ref().map(PathBuf::from);
        open_window(app, Some(entry), file.as_deref())?;
    }
    let early = app.state::<Mutex<Receiver>>().lock().unwrap().take_startup();
    // a second launch with no document that came during the start: the window comes to the front once there is one
    let activate = early.contains(&Request::Activate);
    let paths: Vec<PathBuf> = early
        .into_iter()
        .flat_map(|r| match r {
            Request::Paths(paths) => paths,
            Request::Activate => Vec::new(),
        })
        .collect();
    let shell = Arc::clone(&app.state::<Arc<Shell>>());
    if cfg!(feature = "red-extra-window") && shell.labels().is_empty() {
        open_window(app, None, None)?;
    }
    for path in &paths {
        if let Err(e) = std::fs::File::open(path) {
            tell_cannot_open(app, shell.first_empty(), path, &e)?;
        } else if let (Some(label), false) = (shell.first_empty(), cfg!(feature = "red-extra-window")) {
            open_file(app, Some(&label), path);
        } else {
            open_file(app, None, path);
        }
    }
    if shell.labels().is_empty() {
        let label = open_window(app, None, None)?;
        *shell.startup.lock().unwrap() = Some(label);
    }
    if activate {
        if let Some(window) = shell.labels().into_iter().find_map(|l| app.get_webview_window(&l)) {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }
    Ok(())
}

// a file asked for from the system that cannot be read: the message goes to the window named, else to an empty one
fn tell_cannot_open(app: &AppHandle, into: Option<String>, path: &Path, e: &std::io::Error) -> tauri::Result<()> {
    let label = match into {
        Some(label) => label,
        None => open_window(app, None, None)?,
    };
    if let Some(window) = app.get_webview_window(&label) {
        crate::tell_error(&window, format!("Cannot open {}", crate::file_name(path)), crate::read_error_detail(e));
    }
    Ok(())
}

// What came from the system after the start, on the main thread: each file to the window that has it, else to the
// start's window while its page does not listen yet, else to a new window (as Electron); an activation brings a
// window to the front. Nothing while a quit runs: it waits in the receiver until the quit stops.
pub fn carry_out_requests(app: &AppHandle) {
    let shell = Arc::clone(&app.state::<Arc<Shell>>());
    let requests = app.state::<Mutex<Receiver>>().lock().unwrap().drain(shell.quit_running());
    for request in requests {
        match request {
            Request::Paths(paths) => {
                for path in paths {
                    open_from_system(app, &shell, &path);
                }
            }
            Request::Activate => match shell.labels().into_iter().find_map(|l| app.get_webview_window(&l)) {
                Some(window) => {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                // a window whose Tauri window is on its way (off_the_call) comes to the front as it is made
                None if !shell.labels().is_empty() => {}
                None => {
                    if let Err(e) = open_window(app, None, None) {
                        log(format!("no window on activation: {e}"));
                    }
                }
            },
        }
    }
}

fn open_from_system(app: &AppHandle, shell: &Arc<Shell>, path: &Path) {
    if let Err(e) = std::fs::File::open(path) {
        if let Err(e) = tell_cannot_open(app, shell.menu_target(), path, &e) {
            log(format!("no window for the message about {}: {e}", path.display()));
        }
        return;
    }
    let startup = shell.startup.lock().unwrap().take();
    open_file(app, startup.as_deref(), path);
}

// wakes the main thread to carry out what came from the system (from a thread that is not the main one)
pub fn wake_requests(app: &AppHandle) {
    let handle = app.clone();
    if let Err(e) = app.run_on_main_thread(move || carry_out_requests(&handle)) {
        log(format!("files from the system wait: {e}"));
    }
}

pub fn on_run_event(app: &AppHandle, event: &RunEvent) {
    match event {
        // the last window closed: on macOS the app stays without windows, as Mac apps do (Electron did too)
        RunEvent::ExitRequested { api, code: None, .. } if cfg!(target_os = "macos") => {
            log("the last window closed: the app stays");
            api.prevent_exit();
        }
        // the last window closed while a window is on its way (off_the_call): the app waits for it
        RunEvent::ExitRequested { api, code: None, .. }
            if app.state::<Arc<Shell>>().on_the_way.load(Ordering::SeqCst) > 0 =>
        {
            log("the last window closed: a window is on its way, the app stays");
            api.prevent_exit();
        }
        RunEvent::ExitRequested { api, .. } => {
            let shell = Arc::clone(&app.state::<Arc<Shell>>());
            shell.exit_requested(app, api);
        }
        // Finder, «Open With», a drop on the Dock icon: may come before the start, so it goes to the receiver, which is
        // there from the builder on; after the start it is carried out at once (this is the main thread)
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            let paths: Vec<PathBuf> = urls.iter().filter_map(crate::system_open::path_from_url).collect();
            if paths.is_empty() {
                return;
            }
            let count = paths.len();
            let pushed = app.state::<Mutex<Receiver>>().lock().unwrap().push(Request::Paths(paths));
            log(format!(
                "opened {count} file(s): {pushed:?} ({})",
                match pushed {
                    Pushed::Now => "after the start",
                    Pushed::Later => "before the start, or during a quit",
                    Pushed::Dropped => "dropped, the app quits",
                }
            ));
            if pushed == Pushed::Now {
                carry_out_requests(app);
            }
        }
        // a click on the Dock icon: with no window at all one empty window; the windows there are shown, none is made
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            let labels = app.state::<Arc<Shell>>().labels();
            log(format!("reopen with {} windows", labels.len()));
            if labels.is_empty() {
                if let Err(e) = open_window(app, None, None) {
                    log(format!("no window on reopen: {e}"));
                }
            } else if let Some(window) = labels.iter().find_map(|l| app.get_webview_window(l)) {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }
        _ => {}
    }
}

pub fn session_dir(app: &AppHandle) -> PathBuf {
    app.path().app_data_dir().unwrap_or_else(|_| std::env::temp_dir().join("podlite"))
}

pub fn import(app: &AppHandle) -> Session {
    let dir = session_dir(app);
    let _ = std::fs::create_dir_all(&dir);
    let electron = app.path().config_dir().map(|c| session::electron_session(&c)).unwrap_or_default();
    log(format!("data {} electron {}", dir.display(), electron.display()));
    session::import(&dir, &electron, &|line| log(line))
}

#[cfg(test)]
mod tests {
    use super::*;

    // the mark that makes make_window build off the call holds for the marked run only, on its own thread
    #[test]
    fn inside_a_call_marks_its_own_run_and_thread_only() {
        let inside = || INSIDE_A_CALL.with(|c| c.get());
        assert!(!inside());
        inside_a_call(|| {
            assert!(inside());
            inside_a_call(|| assert!(inside()));
            assert!(inside(), "a nested run leaves the outer one marked");
            assert!(!std::thread::spawn(move || INSIDE_A_CALL.with(|c| c.get())).join().unwrap());
        });
        assert!(!inside());
    }

    #[test]
    fn linux_keeps_the_frame_corner_and_the_client_size_the_others_the_outer_box() {
        // tao before the first configure on Linux: the outer size is the window's corner (0, 27), the client 1100 by 800
        let (corner, client, outer) = ((60.0, 80.0), (810.0, 566.0), (820.0, 600.0));
        assert_eq!(
            kept_bounds(Os::Linux, corner, client, outer),
            Bounds { x: 60.0, y: 80.0, width: 810.0, height: 566.0 }
        );
        for os in [Os::Mac, Os::Windows] {
            assert_eq!(
                kept_bounds(os, corner, client, outer),
                Bounds { x: 60.0, y: 80.0, width: 820.0, height: 600.0 }
            );
        }
    }

    #[test]
    fn on_linux_the_kept_place_goes_into_the_build_elsewhere_after_it() {
        let b = Bounds { x: 60.0, y: 80.0, width: 820.0, height: 600.0 };
        assert_eq!(
            build_place(Os::Linux, Some(&b), true),
            BuildPlace::At { x: 60.0, y: 80.0, width: 820.0, height: 600.0 }
        );
        // a place on a monitor that is gone: the kept size in the middle
        assert_eq!(build_place(Os::Linux, Some(&b), false), BuildPlace::Centered { width: 820.0, height: 600.0 });
        assert_eq!(build_place(Os::Linux, None, true), BuildPlace::Default);
        for os in [Os::Mac, Os::Windows] {
            assert_eq!(build_place(os, Some(&b), true), BuildPlace::Default);
            assert_eq!(build_place(os, Some(&b), false), BuildPlace::Default);
        }
    }

    #[test]
    fn on_linux_a_mode_entered_gives_back_the_normal_place_its_size_took() {
        let normal = Bounds { x: 60.0, y: 80.0, width: 820.0, height: 600.0 };
        let max = Bounds { x: 0.0, y: 27.0, width: 1280.0, height: 749.0 };
        let start = Geometry { bounds: Some(normal), ..Default::default() };
        // the order Xfce gives (maximize-probe.py): configure with the new size, then the state
        let sized = record_place(Os::Linux, start, Some(max), false, false, false);
        assert_eq!((sized.bounds, sized.before), (Some(max), Some(normal)));
        let maximized = record_place(Os::Linux, sized, Some(max), true, false, false);
        assert_eq!((maximized.bounds, maximized.maximized), (Some(normal), true));
        // leaving: configure with the normal size while the state still says maximized, then the state
        let back = record_place(Os::Linux, maximized, Some(normal), true, false, false);
        assert_eq!(back.bounds, Some(normal));
        let left = record_place(Os::Linux, back, Some(normal), false, false, false);
        assert_eq!((left.bounds, left.maximized), (Some(normal), false));
        // full screen the same way
        let full = record_place(
            Os::Linux,
            record_place(Os::Linux, left, Some(max), false, false, false),
            Some(max),
            false,
            true,
            false,
        );
        assert_eq!((full.bounds, full.full_screen), (Some(normal), true));
        // a window already in its mode keeps its place; elsewhere the place is not given back
        assert_eq!(record_place(Os::Linux, maximized, Some(max), true, false, false).bounds, Some(normal));
        for os in [Os::Mac, Os::Windows] {
            assert_eq!(record_place(os, sized, Some(max), true, false, false).bounds, Some(max));
        }
        // a normal place recorded again unchanged does not lose the one before it (Linux); elsewhere every place is taken
        assert_eq!(record_place(Os::Linux, sized, Some(max), false, false, false).before, Some(normal));
        let nudged = Bounds { x: 60.5, ..normal };
        for os in [Os::Mac, Os::Windows] {
            assert_eq!(record_place(os, start, Some(nudged), false, false, false).bounds, Some(nudged));
        }
    }

    #[test]
    fn the_inner_size_is_the_kept_outer_size_less_the_frame_in_logical_units() {
        let kept = Bounds { x: 60.0, y: 80.0, width: 900.0, height: 640.0 };
        // a Linux frame of 10 by 34 logical pixels at scale 2: 20 by 68 physical
        assert_eq!(inner_for(&kept, (2000, 1500), (1980, 1432), 2.0), (890.0, 606.0));
        // no frame (as macOS reports): the inner size is the outer one
        assert_eq!(inner_for(&kept, (1800, 1280), (1800, 1280), 2.0), (900.0, 640.0));
    }

    #[test]
    fn a_file_being_opened_is_in_the_session_from_the_moment_it_is_routed() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (dir.path().join("a.podlite"), dir.path().join("b.podlite"));
        let shell = Shell::new(Writer::start(dir.path().join("data"), |_| {}), false);
        let docs = Arc::new(doc::Documents::new(|_| true));
        let watch = Arc::new(watch::Watch::new(|_| {}));
        let one = OneWindow {
            ready: false,
            docs: Arc::clone(&docs),
            watch,
            offers: Vec::new(),
            snapshot: None,
            geometry: Geometry::default(),
        };
        let first = shell.registry.lock().unwrap().new_label();
        assert_eq!(first, "w1");
        shell.registry.lock().unwrap().add(&first);
        shell.windows.lock().unwrap().insert(first, one);
        let files = |s: &Shell| s.session().windows.into_iter().map(|w| w.file_path).collect::<Vec<_>>();
        let name = |p: &Path| Some(p.to_string_lossy().into_owned());
        // routed into the empty window, not read yet
        assert_eq!(shell.registry.lock().unwrap().route(&a, Some("w1")), Some(OpenTo::Into("w1".into())));
        assert_eq!(files(&shell), vec![name(&a)]);
        // routed to a new window that is not made yet
        let Some(OpenTo::Into(second)) = shell.registry.lock().unwrap().route(&b, Some("w1")) else {
            panic!("no window")
        };
        assert_eq!(files(&shell), vec![name(&a), name(&b)]);
        // turned down: the window is empty again; the window never made is gone with its file
        shell.registry.lock().unwrap().release(&a, "w1");
        shell.registry.lock().unwrap().release(&b, &second);
        shell.registry.lock().unwrap().remove(&second);
        assert_eq!(files(&shell), vec![None]);
        // read and taken: the document
        std::fs::write(&a, "=head1 A").unwrap();
        let held = save::save_target(&a).unwrap();
        let offer = shell.offer("w1", &a, None).unwrap();
        assert_eq!(files(&shell), vec![name(&held)]);
        shell.accept("w1", offer.offer_id).unwrap();
        assert_eq!(files(&shell), vec![name(&held)]);
    }

    fn shell_with_one_window(dir: &Path) -> (Shell, String) {
        let shell = Shell::new(Writer::start(dir.join("data"), |_| {}), false);
        let label = shell.registry.lock().unwrap().new_label();
        shell.registry.lock().unwrap().add(&label);
        let one = OneWindow {
            ready: false,
            docs: Arc::new(doc::Documents::new(|_| true)),
            watch: Arc::new(watch::Watch::new(|_| {})),
            offers: Vec::new(),
            snapshot: None,
            geometry: Geometry::default(),
        };
        shell.windows.lock().unwrap().insert(label.clone(), one);
        (shell, label)
    }

    #[test]
    fn an_offer_stays_in_the_window_until_the_window_answers_it() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.podlite");
        std::fs::write(&file, "=head1 A").unwrap();
        let (shell, w) = shell_with_one_window(dir.path());
        let offer = shell.offer(&w, &file, None).unwrap();
        let id = offer.offer_id;
        shell.windows.lock().unwrap().get_mut(&w).unwrap().offers.push(offer);
        // a take whose answer is lost on its way: the next take gets the same offer
        assert_eq!(shell.take_files(&w).iter().map(|o| o.offer_id).collect::<Vec<_>>(), [id]);
        assert_eq!(shell.take_files(&w).iter().map(|o| o.offer_id).collect::<Vec<_>>(), [id]);
        shell.accept(&w, id).unwrap();
        assert!(shell.take_files(&w).is_empty(), "taken: it leaves");
        let second = shell.offer(&w, &file, None).unwrap();
        let id = second.offer_id;
        shell.windows.lock().unwrap().get_mut(&w).unwrap().offers.push(second);
        shell.answered(&w, id);
        assert!(shell.take_files(&w).is_empty(), "turned down: it leaves too");
    }

    #[test]
    fn the_starts_window_takes_a_late_file_only_until_its_page_listens() {
        let dir = tempfile::tempdir().unwrap();
        let (shell, w) = shell_with_one_window(dir.path());
        *shell.startup.lock().unwrap() = Some(w.clone());
        shell.page_ready("w9");
        assert_eq!(shell.startup.lock().unwrap().as_deref(), Some(w.as_str()), "another window's page changes nothing");
        assert!(!shell.windows.lock().unwrap()[&w].ready);
        shell.page_ready(&w);
        assert_eq!(*shell.startup.lock().unwrap(), None, "its page listens: a late file goes to a new window");
        assert!(shell.windows.lock().unwrap()[&w].ready, "and a close asks it");
    }

    #[test]
    fn windows_keep_the_order_they_were_made_in() {
        let mut labels = vec!["w10", "w2", "w1"];
        labels.sort_by_key(|l| label_number(l));
        assert_eq!(labels, vec!["w1", "w2", "w10"]);
    }
}
