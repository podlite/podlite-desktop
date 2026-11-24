// Updates of the direct-distribution release (plan D-85). Once after the start the feed is asked; a newer version is
// downloaded and checked by the plugin, then the user is asked «Restart to Update / Later». Restart starts an attempt of
// the quit protocol with the purpose Update (exit.rs): the windows are asked about unsaved text, the last session is
// written, then the installer runs and the app restarts. Later drops the download until the next start; a quit never
// installs. What decides is apart from the plugin and the window system, so it is tested without either.
// Without the feature updater only the decisions are built (and tested); nothing calls them.
#![cfg_attr(not(feature = "updater"), allow(dead_code))]
use serde::{Deserialize, Serialize};

// The version an install was tried for, written before the installer runs: on Windows the plugin ends the process
// right after starting the installer, so nothing can be written after it. The next start compares it with its own
// version: the same, the update went in; another, it did not, and that version is not tried again by itself.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Mark {
    pub tried: String,
    // the start after the try ran another version: told once, then kept so the version is not tried again
    #[serde(default)]
    pub failed: bool,
}

pub const MARK_FILE: &str = "update-mark.json";

#[derive(Debug, PartialEq)]
pub enum OnStart {
    Nothing,
    // the version tried is the one running: the mark goes
    Installed(String),
    // the version tried is not the one running: said once, and the mark kept as failed
    Failed(String),
}

pub fn on_start(current: &str, mark: Option<&Mark>) -> OnStart {
    match mark {
        None => OnStart::Nothing,
        Some(m) if m.tried == current => OnStart::Installed(m.tried.clone()),
        Some(m) if !m.failed => OnStart::Failed(m.tried.clone()),
        Some(_) => OnStart::Nothing,
    }
}

// a version found in the feed is downloaded unless installing it already failed
pub fn wanted(found: &str, mark: Option<&Mark>) -> bool {
    !matches!(mark, Some(m) if m.failed && m.tried == found)
}

#[derive(Debug, Clone, PartialEq)]
pub enum Phase {
    // nothing downloaded yet (or the feed had nothing)
    Idle,
    // downloaded and checked, waiting until nothing else is going on to ask
    Ready,
    // the question is up
    Asked,
    // Restart was chosen and this attempt of the quit protocol carries it
    Attempt(u64),
    // Later, or the attempt stopped: nothing more this run
    Dropped,
}

// What the user is asked and when. «Busy» is any attempt of the quit protocol running or a dialog of the shell open:
// the question waits for it, so it never comes over a Save dialog or into a quit.
#[derive(Debug)]
pub struct Flow {
    pub phase: Phase,
}

impl Default for Flow {
    fn default() -> Self {
        Flow { phase: Phase::Idle }
    }
}

impl Flow {
    // the download is checked: true when the question is to be asked now
    pub fn downloaded(&mut self, busy: bool) -> bool {
        if self.phase != Phase::Idle {
            return false;
        }
        self.phase = Phase::Ready;
        self.ask_if_free(busy)
    }

    // something that kept the question back is over (an attempt stopped, a dialog closed): true to ask now
    pub fn freed(&mut self, busy: bool) -> bool {
        self.ask_if_free(busy)
    }

    fn ask_if_free(&mut self, busy: bool) -> bool {
        if self.phase != Phase::Ready || busy {
            return false;
        }
        self.phase = Phase::Asked;
        true
    }

    // The answer. Restart while an attempt runs would join it (exit.rs start) and change nothing, so the question is
    // dropped instead. True when an Update attempt is to start.
    pub fn answered(&mut self, restart: bool, attempt_running: bool) -> bool {
        if self.phase != Phase::Asked {
            return false;
        }
        if !restart || attempt_running {
            self.phase = Phase::Dropped;
            return false;
        }
        true
    }

    // the Update attempt that carries the answer started with this number
    pub fn started(&mut self, attempt: u64) {
        if self.phase == Phase::Asked {
            self.phase = Phase::Attempt(attempt);
        }
    }

    // the installer runs only for the attempt that carries the answer
    pub fn installs_for(&self, attempt: u64) -> bool {
        self.phase == Phase::Attempt(attempt)
    }

    // an attempt stopped: if it was the update's, nothing more this run
    pub fn stopped(&mut self, attempt: u64) {
        if self.phase == Phase::Attempt(attempt) {
            self.phase = Phase::Dropped;
        }
    }
}

pub fn start(_app: &tauri::AppHandle) {
    #[cfg(feature = "updater")]
    live::start(_app);
}

pub fn freed(_app: &tauri::AppHandle) {
    #[cfg(feature = "updater")]
    live::freed(_app);
}

pub fn stopped(_app: &tauri::AppHandle, _attempt: u64) {
    #[cfg(feature = "updater")]
    live::stopped(_app, _attempt);
}

// the installer of the quit protocol's Update attempt; without the updater nothing starts one
pub fn install(_app: &tauri::AppHandle, _attempt: u64) -> Result<(), String> {
    #[cfg(feature = "updater")]
    return live::install(_app, _attempt);
    #[cfg(not(feature = "updater"))]
    Err("no installer".into())
}

#[cfg(feature = "updater")]
pub mod live {
    // The plugin's side: the check once after the start, the download, the question, and the installer the quit
    // protocol runs after the last session is written.
    use super::{on_start, wanted, Flow, Mark, OnStart, MARK_FILE};
    use crate::windows::{log, Shell};
    use std::sync::{Arc, Mutex};
    use tauri::{AppHandle, Manager};
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    use tauri_plugin_updater::{Update, UpdaterExt};

    // the download, held in memory until the installer runs (never written to a file the installer would trust)
    pub struct Pending {
        pub flow: Mutex<Flow>,
        package: Mutex<Option<(Update, Vec<u8>)>>,
    }

    impl Default for Pending {
        fn default() -> Self {
            Pending { flow: Mutex::new(Flow::default()), package: Mutex::new(None) }
        }
    }

    fn mark_path(app: &AppHandle) -> Option<std::path::PathBuf> {
        app.path().app_data_dir().ok().map(|d| d.join(MARK_FILE))
    }

    fn read_mark(app: &AppHandle) -> Option<Mark> {
        let text = std::fs::read(mark_path(app)?).ok()?;
        serde_json::from_slice(&text).ok()
    }

    fn write_mark(app: &AppHandle, mark: &Mark) -> std::io::Result<()> {
        let path = mark_path(app).ok_or_else(|| std::io::Error::other("no app data folder"))?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let text = serde_json::to_vec(mark).map_err(std::io::Error::other)?;
        crate::save::write_atomically(&path, &text).map(|_| ())
    }

    fn remove_mark(app: &AppHandle) {
        if let Some(path) = mark_path(app) {
            let _ = std::fs::remove_file(path);
        }
    }

    // the focused window, else any: a dialog without a parent is a system alert on macOS that outlives the app
    fn parent(app: &AppHandle) -> Option<tauri::WebviewWindow> {
        let windows = app.webview_windows();
        windows.values().find(|w| w.is_focused().unwrap_or(false)).or_else(|| windows.values().next()).cloned()
    }

    // a dialog of the update, counted in its window for the quit protocol like the shell's other dialogs
    fn show(
        app: &AppHandle,
        title: &str,
        text: String,
        buttons: Option<(&str, &str)>,
        kind: MessageDialogKind,
    ) -> bool {
        let mut dialog = app.dialog().message(text).title(title).kind(kind);
        if let Some((yes, no)) = buttons {
            dialog = dialog.buttons(MessageDialogButtons::OkCancelCustom(yes.into(), no.into()));
        }
        let window = parent(app);
        if let Some(w) = &window {
            dialog = dialog.parent(w);
        }
        let shell = Arc::clone(&app.state::<Arc<Shell>>());
        if let Some(w) = &window {
            shell.dialog(w.label(), true);
        }
        let pressed = dialog.blocking_show();
        if let Some(w) = &window {
            shell.dialog(w.label(), false);
        }
        // a download that waited while this dialog was up may ask now
        freed(app);
        pressed
    }

    fn tell(app: &AppHandle, title: &str, text: String) {
        let app = app.clone();
        let title = title.to_string();
        std::thread::spawn(move || {
            show(&app, &title, text, None, MessageDialogKind::Warning);
        });
    }

    // once after the start: what the last try left, then the feed
    pub fn start(app: &AppHandle) {
        app.manage(Arc::new(Pending::default()));
        let current = app.package_info().version.to_string();
        let mark = read_mark(app);
        match on_start(&current, mark.as_ref()) {
            OnStart::Nothing => {}
            OnStart::Installed(v) => {
                log(format!("update: {v} is running"));
                remove_mark(app);
            }
            OnStart::Failed(v) => {
                log(format!("update: {v} was tried and {current} runs"));
                let _ = write_mark(app, &Mark { tried: v.clone(), failed: true });
                tell(app, "Podlite was not updated", format!("The update to {v} did not install. Podlite {current} is still running; it will not try {v} again by itself."));
            }
        }
        let app = app.clone();
        tauri::async_runtime::spawn(async move { check(app).await });
    }

    async fn check(app: AppHandle) {
        let updater = match app.updater() {
            Ok(u) => u,
            Err(e) => return log(format!("update: no updater: {e}")),
        };
        let update = match updater.check().await {
            Ok(Some(u)) => u,
            Ok(None) => return log("update: none"),
            Err(e) => return log(format!("update: check failed: {e}")),
        };
        if !wanted(&update.version, read_mark(&app).as_ref()) {
            return log(format!("update: {} failed to install before; not again", update.version));
        }
        log(format!("update: downloading {}", update.version));
        let bytes = match update.download(|_, _| {}, || {}).await {
            Ok(b) => b,
            Err(e) => return log(format!("update: download failed: {e}")),
        };
        let pending = Arc::clone(&app.state::<Arc<Pending>>());
        *pending.package.lock().unwrap() = Some((update, bytes));
        let busy = busy(&app);
        if pending.flow.lock().unwrap().downloaded(busy) {
            ask(&app);
        }
    }

    fn busy(app: &AppHandle) -> bool {
        app.state::<Arc<Shell>>().update_busy()
    }

    // something that kept the question back is over
    pub fn freed(app: &AppHandle) {
        let Some(pending) = app.try_state::<Arc<Pending>>() else { return };
        let pending = Arc::clone(&pending);
        // the protocol's lock is taken before the flow's, never inside it: begin_update takes them the other way round
        let busy = busy(app);
        if pending.flow.lock().unwrap().freed(busy) {
            ask(app);
        }
    }

    fn ask(app: &AppHandle) {
        let version = {
            let pending = app.state::<Arc<Pending>>();
            let package = pending.package.lock().unwrap();
            package.as_ref().map(|(u, _)| u.version.clone()).unwrap_or_default()
        };
        let app = app.clone();
        std::thread::spawn(move || {
            let restart = show(
                &app,
                "A new version of Podlite is ready",
                format!("Podlite {version} is downloaded. Restart now to install it? Unsaved documents are asked about first."),
                Some(("Restart to Update", "Later")),
                MessageDialogKind::Info,
            );
            let shell = Arc::clone(&app.state::<Arc<Shell>>());
            let pending = Arc::clone(&app.state::<Arc<Pending>>());
            let running = shell.attempt_running();
            let start = pending.flow.lock().unwrap().answered(restart, running);
            if !start {
                log(format!("update: {}", if restart { "an attempt runs; the question is dropped" } else { "later" }));
                *pending.package.lock().unwrap() = None;
                return;
            }
            // control build (D-86): the installer runs at once, the windows are not asked and their unsaved text is lost
            if cfg!(feature = "red-update-nowait") {
                pending.flow.lock().unwrap().started(0);
                if let Err(e) = install(&app, 0) {
                    log(format!("update: {e}"));
                }
                return;
            }
            let flow = Arc::clone(&pending);
            shell.begin_update(&app, move |attempt| flow.flow.lock().unwrap().started(attempt));
        });
    }

    // an attempt of the quit protocol stopped
    pub fn stopped(app: &AppHandle, attempt: u64) {
        let Some(pending) = app.try_state::<Arc<Pending>>() else { return };
        let pending = Arc::clone(&pending);
        let mut flow = pending.flow.lock().unwrap();
        if flow.installs_for(attempt) {
            flow.stopped(attempt);
            *pending.package.lock().unwrap() = None;
        }
    }

    // The installer, after the last session of this attempt is written: the mark first, then the plugin. On Windows a
    // started installer ends the process (and starts the new version); on macOS and Linux Ok means installed.
    pub fn install(app: &AppHandle, attempt: u64) -> Result<(), String> {
        let pending = Arc::clone(&app.state::<Arc<Pending>>());
        if !pending.flow.lock().unwrap().installs_for(attempt) {
            return Err("no update for this attempt".into());
        }
        let Some((update, bytes)) = pending.package.lock().unwrap().take() else {
            return Err("no update downloaded".into());
        };
        if let Err(e) = write_mark(app, &Mark { tried: update.version.clone(), failed: false }) {
            tell(app, "Podlite was not updated", format!("The update to {} could not start: {e}", update.version));
            return Err(format!("mark: {e}"));
        }
        log(format!("update: installing {}", update.version));
        match update.install(&bytes) {
            Ok(()) => Ok(()),
            Err(e) => {
                remove_mark(app);
                tell(
                    app,
                    "Podlite was not updated",
                    format!("The update to {} could not be installed: {e}", update.version),
                );
                Err(format!("installer: {e}"))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mark(tried: &str, failed: bool) -> Mark {
        Mark { tried: tried.into(), failed }
    }

    #[test]
    fn the_start_after_a_try_tells_whether_it_went_in() {
        assert_eq!(on_start("0.10.0", None), OnStart::Nothing);
        assert_eq!(on_start("0.10.1", Some(&mark("0.10.1", false))), OnStart::Installed("0.10.1".into()));
        assert_eq!(on_start("0.10.0", Some(&mark("0.10.1", false))), OnStart::Failed("0.10.1".into()));
        assert_eq!(on_start("0.10.0", Some(&mark("0.10.1", true))), OnStart::Nothing, "said once only");
    }

    #[test]
    fn a_version_that_failed_to_install_is_not_downloaded_again_a_newer_one_is() {
        assert!(wanted("0.10.1", None));
        assert!(wanted("0.10.1", Some(&mark("0.10.1", false))), "a try not yet seen as failed does not stop it");
        assert!(!wanted("0.10.1", Some(&mark("0.10.1", true))));
        assert!(wanted("0.10.2", Some(&mark("0.10.1", true))));
    }

    #[test]
    fn a_download_ready_during_a_save_dialog_or_a_quit_is_asked_about_after_it() {
        let mut f = Flow::default();
        assert!(!f.downloaded(true), "busy: not asked");
        assert_eq!(f.phase, Phase::Ready);
        assert!(!f.freed(true));
        assert!(f.freed(false), "asked once free");
        assert_eq!(f.phase, Phase::Asked);
        assert!(!f.freed(false), "asked once only");
    }

    #[test]
    fn later_drops_the_download_for_this_run() {
        let mut f = Flow::default();
        assert!(f.downloaded(false));
        assert!(!f.answered(false, false));
        assert_eq!(f.phase, Phase::Dropped);
        assert!(!f.downloaded(false));
        assert!(!f.freed(false));
    }

    #[test]
    fn restart_while_a_quit_runs_does_not_join_it() {
        let mut f = Flow::default();
        f.downloaded(false);
        assert!(!f.answered(true, true));
        assert_eq!(f.phase, Phase::Dropped);
    }

    #[test]
    fn only_the_attempt_that_carries_restart_installs_and_a_stopped_one_ends_it() {
        let mut f = Flow::default();
        f.downloaded(false);
        assert!(f.answered(true, false));
        f.started(3);
        assert!(f.installs_for(3));
        assert!(!f.installs_for(2), "another attempt does not install");
        f.stopped(2);
        assert!(f.installs_for(3), "another attempt stopping changes nothing");
        // a window opened during the attempt stopped it (exit.rs appeared): no installer after that
        f.stopped(3);
        assert!(!f.installs_for(3));
        assert_eq!(f.phase, Phase::Dropped);
    }

    #[test]
    fn the_mark_reads_back_and_an_old_one_without_failed_is_a_fresh_try() {
        let m: Mark = serde_json::from_str(r#"{"tried":"0.10.1"}"#).unwrap();
        assert_eq!(m, mark("0.10.1", false));
        let text = serde_json::to_string(&mark("0.10.1", true)).unwrap();
        assert_eq!(serde_json::from_str::<Mark>(&text).unwrap(), mark("0.10.1", true));
    }
}
