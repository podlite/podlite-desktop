// The windows of the app: each has its own document, include watch, offers waiting for it, editor snapshot and place.
// The registry decides where files go and which window a menu command reaches; the session writer keeps what is open
// for the next start. Events go to one window by its label, and commands know their window from Tauri, not from
// what the page says.
use crate::registry::{Claim, OpenTo, Registry};
use crate::session::{self, Bounds, Exit, OnExitRequest, Session, WindowEntry, Writer};
use crate::{doc, save, watch, Changed, FilePayload};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, RunEvent, WebviewWindow, WindowEvent};

// what the editor of a window last told, with the document generation it was told for and its number in the window
#[derive(Debug, Clone)]
struct Snapshot {
    generation: u64,
    seq: u64,
    state: Value,
}

#[derive(Debug, Clone, Copy, Default)]
struct Geometry {
    // the last normal place: a maximized, full-screen or minimized window does not change it
    bounds: Option<Bounds>,
    maximized: bool,
    full_screen: bool,
}

struct OneWindow {
    docs: Arc<doc::Documents>,
    watch: Arc<watch::Watch>,
    launch: Vec<FilePayload>,
    snapshot: Option<Snapshot>,
    geometry: Geometry,
}

pub struct Shell {
    registry: Mutex<Registry>,
    windows: Mutex<HashMap<String, OneWindow>>,
    writer: Writer,
    exit: Mutex<Exit>,
    open_in_preview: AtomicBool,
}

// labels w1, w2, …: in the session the windows keep the order they were made in
fn label_number(label: &str) -> u64 {
    label.trim_start_matches('w').parse().unwrap_or(u64::MAX)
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
        }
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
        self.windows.lock().unwrap().get_mut(label).map(|w| std::mem::take(&mut w.launch)).unwrap_or_default()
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

    pub fn accept(&self, label: &str, offer_id: u64) -> Result<(u64, u64, Option<doc::Change>, bool), String> {
        let docs = self.docs(label).ok_or("no such window")?;
        let (generation, version, change) = docs.accept(offer_id)?;
        if let Some(path) = docs.path() {
            self.registry.lock().unwrap().holds(label, &path);
        }
        self.changed();
        Ok((generation, version, change, docs.watching()))
    }

    pub fn decline(&self, app: &AppHandle, label: &str, offer_id: u64) {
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

    pub fn focus(&self, label: &str, focused: bool) {
        self.registry.lock().unwrap().focus(label, focused);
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
        let full_screen = window.is_fullscreen().unwrap_or(false);
        let minimized = window.is_minimized().unwrap_or(false);
        let bounds = if maximized || full_screen || minimized { None } else { logical_bounds(window) };
        log(format!("place of {}: {bounds:?} maximized {maximized} full screen {full_screen}", window.label()));
        if let Some(w) = self.windows.lock().unwrap().get_mut(window.label()) {
            w.geometry.maximized = maximized;
            w.geometry.full_screen = full_screen;
            if bounds.is_some() {
                w.geometry.bounds = bounds;
            }
        }
        self.changed();
    }

    // A window is gone. While the app runs it leaves the session, and the offers it had not taken go to a new window;
    // when the app quits, the session was already written with it.
    fn destroyed(&self, app: &AppHandle, label: &str) {
        if *self.exit.lock().unwrap() != Exit::Running {
            return;
        }
        let waiting = self.registry.lock().unwrap().remove(label);
        self.windows.lock().unwrap().remove(label);
        self.changed();
        for (path, _) in waiting {
            open_file(app, None, &path);
        }
    }

    // Quit: the first request holds the exit while the last session is written; every request meanwhile is held too;
    // once written, the exit the shell asks for goes through.
    pub fn exit_requested(self: &Arc<Self>, app: &AppHandle, api: &tauri::ExitRequestApi) {
        let decision = self.exit.lock().unwrap().requested();
        log(format!("exit requested: {decision:?}"));
        match decision {
            OnExitRequest::Let => {}
            OnExitRequest::Hold => api.prevent_exit(),
            OnExitRequest::HoldAndWrite => {
                api.prevent_exit();
                self.registry.lock().unwrap().quit();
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
                    shell.exit.lock().unwrap().written();
                    app.exit(0);
                });
            }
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

// the outer place of a window in logical units, as Electron's getBounds gives it
fn logical_bounds(window: &WebviewWindow) -> Option<Bounds> {
    let scale = window.scale_factor().ok()?;
    let position = window.outer_position().ok()?.to_logical::<f64>(scale);
    let size = window.outer_size().ok()?.to_logical::<f64>(scale);
    Some(Bounds { x: position.x, y: position.y, width: size.width, height: size.height })
}

// whether a place shows on some monitor: a place left on a monitor that is gone puts the window in the middle instead
fn on_a_monitor(window: &WebviewWindow, b: &Bounds) -> bool {
    let Ok(monitors) = window.available_monitors() else { return true };
    monitors.iter().any(|m| {
        let scale = m.scale_factor();
        let p = m.position().to_logical::<f64>(scale);
        let s = m.size().to_logical::<f64>(scale);
        b.x < p.x + s.width && b.x + b.width > p.x && b.y < p.y + s.height && b.y + b.height > p.y
    })
}

// The inner size that gives a window the kept outer size: the frame, measured on the window just made in physical
// pixels, is taken off in logical units
pub fn inner_for(outer: &Bounds, outer_physical: (u32, u32), inner_physical: (u32, u32), scale: f64) -> (f64, f64) {
    let frame_w = (outer_physical.0 as f64 - inner_physical.0 as f64) / scale;
    let frame_h = (outer_physical.1 as f64 - inner_physical.1 as f64) / scale;
    (outer.width - frame_w, outer.height - frame_h)
}

// The window gets its place: the outer size is what was kept, so the frame measured on the window just made is taken
// off the inner size; then maximized or full screen.
fn place(window: &WebviewWindow, geometry: &Geometry) {
    if let Some(b) = geometry.bounds {
        if on_a_monitor(window, &b) {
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

// Makes a window. With an entry of the session it gets that place and editor state; with a file, an offer of it waits
// for the window to take it. A file that is gone leaves the window empty without a word; another refusal is said in
// the window.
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
        .map(|e| Geometry { bounds: e.bounds, maximized: e.is_maximized, full_screen: e.is_full_screen })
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
            .insert(label.clone(), OneWindow { docs, watch, launch: Vec::new(), snapshot, geometry });
    }
    let mut refused = None;
    if let Some(path) = file {
        match shell.offer(&label, path, entry.and_then(|e| e.editor_state.clone())) {
            Ok(payload) => shell.windows.lock().unwrap().get_mut(&label).unwrap().launch.push(payload),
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
    let window = match crate::build_window(app, &label) {
        Ok(window) => window,
        Err(e) => {
            // no window was made: nothing of it stays in the registry or the session
            shell.registry.lock().unwrap().remove(&label);
            shell.windows.lock().unwrap().remove(&label);
            return Err(e);
        }
    };
    place(&window, &geometry);
    let events = app.clone();
    let of = label.clone();
    window.on_window_event(move |event| {
        let shell = events.state::<Arc<Shell>>();
        match event {
            WindowEvent::Focused(focused) => shell.focus(&of, *focused),
            WindowEvent::Moved(_) | WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                if let Some(window) = events.get_webview_window(&of) {
                    shell.place_changed(&window);
                }
            }
            WindowEvent::Destroyed => shell.destroyed(&events, &of),
            _ => {}
        }
    });
    if let Some((path, e)) = refused {
        crate::tell_error(&window, format!("Cannot open {}", crate::file_name(&path)), crate::read_error_detail(&e));
    }
    shell.changed();
    Ok(label)
}

// A file asked for from a window (or from the command line, with no window): the window that has it is shown; an
// empty asking window takes it; otherwise a new window does. A file a closed window still saves into waits.
pub fn open_file(app: &AppHandle, from: Option<&str>, path: &Path) {
    let shell = app.state::<Arc<Shell>>();
    let target = save::save_target(path).unwrap_or_else(|_| path.to_path_buf());
    // decided and claimed in one step (see Registry::route): a new window has its label already, and no Tauri window
    let Some(to) = shell.registry.lock().unwrap().route(&target, from) else { return };
    match to {
        OpenTo::Show(label) => {
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }
        OpenTo::AfterSave => shell.registry.lock().unwrap().open_after_save(&target),
        OpenTo::Into(label) if app.get_webview_window(&label).is_none() => {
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
        OpenTo::Into(label) => match shell.offer(&label, path, None) {
            Ok(payload) => {
                let _ = app.emit_to(label.as_str(), "file", payload);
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

// At start: the Electron session comes in once, then the windows of the session; the file named on the command line
// goes to the window that has it, an empty one or a new one; with no window at all, one empty window.
pub fn restore(app: &AppHandle, session: &Session, launch: Option<PathBuf>) -> tauri::Result<()> {
    for entry in &session.windows {
        let file = entry.file_path.as_ref().map(PathBuf::from);
        open_window(app, Some(entry), file.as_deref())?;
    }
    if let Some(path) = launch {
        let shell = app.state::<Arc<Shell>>();
        let empty = shell.first_empty();
        if !path.exists() {
            let label = match empty {
                Some(label) => label,
                None => open_window(app, None, None)?,
            };
            if let Some(window) = app.get_webview_window(&label) {
                crate::tell_error(
                    &window,
                    format!("Cannot open {}", crate::file_name(&path)),
                    std::io::Error::from(std::io::ErrorKind::NotFound).to_string(),
                );
            }
        } else if let Some(label) = empty {
            open_file(app, Some(&label), &path);
        } else {
            open_file(app, None, &path);
        }
    }
    if app.state::<Arc<Shell>>().labels().is_empty() {
        open_window(app, None, None)?;
    }
    Ok(())
}

pub fn on_run_event(app: &AppHandle, event: &RunEvent) {
    match event {
        // the last window closed: on macOS the app stays without windows, as Mac apps do (Electron did too)
        RunEvent::ExitRequested { api, code: None, .. } if cfg!(target_os = "macos") => {
            log("the last window closed: the app stays");
            api.prevent_exit();
        }
        RunEvent::ExitRequested { api, .. } => {
            let shell = Arc::clone(&app.state::<Arc<Shell>>());
            shell.exit_requested(app, api);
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
            docs: Arc::clone(&docs),
            watch,
            launch: Vec::new(),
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

    #[test]
    fn windows_keep_the_order_they_were_made_in() {
        let mut labels = vec!["w10", "w2", "w1"];
        labels.sort_by_key(|l| label_number(l));
        assert_eq!(labels, vec!["w1", "w2", "w10"]);
    }
}
