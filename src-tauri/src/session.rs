// The session: the windows open when the app last ran, with their documents, places and editor state, kept in the
// shape of the Electron app's app.json so that file comes in as it is. The Electron file is read once and never
// written; a mark keeps it from being read again.
use crate::save;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    // outer place and size in logical units, as Electron's getBounds gives them: the last normal ones of the window
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<Bounds>,
    #[serde(default)]
    pub is_maximized: bool,
    #[serde(default)]
    pub is_full_screen: bool,
    // what the editor last told: cursorOffset, scrollTop, foldedRanges, isPreviewMode, isHalfPreviewMode
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editor_state: Option<Value>,
}

#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    #[serde(default)]
    pub windows: Vec<WindowEntry>,
    #[serde(default)]
    pub open_in_preview: bool,
}

pub const SESSION_FILE: &str = "session.json";
pub const IMPORT_MARK: &str = "imported.json";

// Where the Electron app kept its session: userData/storage/app.json, userData being the folder named after the app
// in the system's settings folder (Application Support on macOS, %APPDATA% on Windows, ~/.config on Linux).
pub fn electron_session(config_dir: &Path) -> PathBuf {
    config_dir.join("podlite").join("storage").join("app.json")
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

// The Electron session goes under what the shell already has: a key present in the shell's session stays, even when it
// is false, 0 or an empty list; a key it lacks comes from Electron. The windows go whole: one list or the other.
pub fn merge(own: Option<&Value>, electron: &Value) -> (Value, Vec<String>) {
    let mut merged = own.cloned().filter(Value::is_object).unwrap_or_else(|| json!({}));
    let mut taken = Vec::new();
    if let (Some(into), Some(from)) = (merged.as_object_mut(), electron.as_object()) {
        for (key, value) in from {
            if !into.contains_key(key) {
                into.insert(key.clone(), value.clone());
                taken.push(key.clone());
            }
        }
    }
    (merged, taken)
}

pub fn read_session(dir: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(dir.join(SESSION_FILE)).ok()?).ok()
}

pub fn parse(value: &Value) -> Session {
    serde_json::from_value(value.clone()).unwrap_or_default()
}

// The import, once: the merged session is kept first and the mark after it, so a failure between them only repeats a
// merge that changes nothing. With the mark the Electron file is not read at all.
pub fn import(dir: &Path, electron_path: &Path, log: &dyn Fn(String)) -> Session {
    let own = read_session(dir);
    let mark = dir.join(IMPORT_MARK);
    if mark.exists() {
        log("import: mark present, not imported again".into());
        return own.as_ref().map(parse).unwrap_or_default();
    }
    let bytes = match std::fs::read(electron_path) {
        Ok(bytes) => bytes,
        Err(e) => {
            log(format!("import: no electron session at {} ({e})", electron_path.display()));
            return own.as_ref().map(parse).unwrap_or_default();
        }
    };
    let electron: Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(e) => {
            log(format!("import: electron session unreadable: {e}"));
            return own.as_ref().map(parse).unwrap_or_default();
        }
    };
    let (merged, taken) = merge(own.as_ref(), &electron);
    let text = serde_json::to_vec_pretty(&merged).unwrap_or_default();
    if let Err(e) = save::write_atomically(&dir.join(SESSION_FILE), &text) {
        log(format!("import: session not kept, no mark: {e}"));
        return parse(&merged);
    }
    let sha = sha256_hex(&bytes);
    if !cfg!(feature = "red-import-mark") {
        let record = json!({ "from": electron_path, "sha256": sha });
        if let Err(e) = save::write_atomically(&mark, &serde_json::to_vec_pretty(&record).unwrap_or_default()) {
            log(format!("import: mark not kept: {e}"));
        }
    }
    log(format!("import: from {} sha256 {sha} took {}", electron_path.display(), taken.join(", ")));
    parse(&merged)
}

// When the writer writes: half a second after the last change, but never later than two seconds after the first change
// not yet written, so a steady stream of changes is still written
pub const QUIET: Duration = Duration::from_millis(500);
pub const LONGEST: Duration = Duration::from_secs(2);

#[derive(Debug, Default)]
pub struct Pending {
    first: Option<Instant>,
    last: Option<Instant>,
}

impl Pending {
    pub fn changed(&mut self, now: Instant) {
        self.first.get_or_insert(now);
        self.last = Some(now);
    }
    // the moment the next write is due, if there is anything to write
    pub fn due(&self, quiet: Duration, longest: Duration) -> Option<Instant> {
        Some((self.last? + quiet).min(self.first? + longest))
    }
    pub fn written(&mut self) {
        self.first = None;
        self.last = None;
    }
}

// Quitting: the last session is written once every window agreed (exit.rs); while it is written the background
// writer is quiet; once written the exit goes through; an attempt stopped while it is written brings the app back
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Exit {
    Running,
    Writing,
    Allowed,
}

impl Exit {
    // the last session is to be written: true only the first time
    pub fn writing(&mut self) -> bool {
        let first = *self == Exit::Running;
        if first {
            *self = Exit::Writing;
        }
        first
    }
    // the last session is written, or could not be: the exit goes through either way
    pub fn written(&mut self) {
        *self = Exit::Allowed;
    }
    // the attempt was stopped while the session was written: the app runs on
    pub fn back(&mut self) {
        if *self == Exit::Writing {
            *self = Exit::Running;
        }
    }
}

pub fn write_session(dir: &Path, session: &Session) -> std::io::Result<()> {
    let text = serde_json::to_vec_pretty(session).map_err(std::io::Error::other)?;
    save::write_atomically(&dir.join(SESSION_FILE), &text).map(|_| ())
}

enum Order {
    Changed(Session),
    Last(Session, std::sync::mpsc::Sender<std::io::Result<()>>),
}

// The one writer of the session: a thread that keeps the latest version and writes it when it is due (see Pending);
// the last version at quit goes past anything waiting and is answered when written.
pub struct Writer {
    orders: std::sync::Mutex<std::sync::mpsc::Sender<Order>>,
}

impl Writer {
    pub fn start(dir: PathBuf, log: impl Fn(String) + Send + 'static) -> Writer {
        let (tx, rx) = std::sync::mpsc::channel::<Order>();
        std::thread::spawn(move || {
            let mut latest: Option<Session> = None;
            let mut pending = Pending::default();
            loop {
                // a build with a slow writer writes in the background never: only the last version at quit
                let due = if cfg!(feature = "slow-writer") { None } else { pending.due(QUIET, LONGEST) };
                let order = match due {
                    Some(at) => match rx.recv_timeout(at.saturating_duration_since(Instant::now())) {
                        Ok(order) => Some(order),
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => None,
                        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
                    },
                    None => match rx.recv() {
                        Ok(order) => Some(order),
                        Err(_) => return,
                    },
                };
                match order {
                    Some(Order::Changed(session)) => {
                        latest = Some(session);
                        pending.changed(Instant::now());
                    }
                    Some(Order::Last(session, answer)) => {
                        let result = write_session(&dir, &session);
                        if let Err(e) = &result {
                            log(format!("session: last version not written: {e}"));
                        }
                        latest = None;
                        pending.written();
                        let _ = answer.send(result);
                    }
                    None => {
                        if let Some(session) = latest.take() {
                            if let Err(e) = write_session(&dir, &session) {
                                log(format!("session: not written: {e}"));
                            }
                        }
                        pending.written();
                    }
                }
            }
        });
        Writer { orders: std::sync::Mutex::new(tx) }
    }

    pub fn changed(&self, session: Session) {
        let _ = self.orders.lock().unwrap().send(Order::Changed(session));
    }

    // writes the last version and answers when it is on disk
    pub fn last(&self, session: Session) -> std::io::Result<()> {
        let (tx, rx) = std::sync::mpsc::channel();
        if self.orders.lock().unwrap().send(Order::Last(session, tx)).is_err() {
            return Err(std::io::Error::other("the writer is gone"));
        }
        rx.recv().unwrap_or_else(|_| Err(std::io::Error::other("the writer is gone")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::fs;

    // the session as Electron 0.9.0 wrote it, with a value other than the default in every field
    fn electron() -> Value {
        json!({
            "windows": [
                { "id": 7, "filePath": "/n/b.md", "bounds": { "x": 60, "y": 80, "width": 820, "height": 600 },
                  "isMaximized": false, "isFullScreen": false,
                  "editorState": { "cursorOffset": 12, "scrollTop": 340, "foldedRanges": [{ "from": 3, "to": 9 }],
                                   "isPreviewMode": false, "isHalfPreviewMode": true } },
                { "id": 3, "filePath": "/n/a.podlite", "bounds": { "x": 200, "y": 120, "width": 900, "height": 640 },
                  "isMaximized": true, "isFullScreen": true, "editorState": { "isPreviewMode": true } }
            ],
            "openInPreview": true
        })
    }

    fn import_into(dir: &Path, source: &Path) -> (Session, Vec<String>) {
        let lines = RefCell::new(Vec::new());
        let session = import(dir, source, &|line| lines.borrow_mut().push(line));
        (session, lines.into_inner())
    }

    #[test]
    fn every_field_of_the_electron_session_comes_in() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("app.json");
        fs::write(&source, serde_json::to_vec(&electron()).unwrap()).unwrap();
        let (session, log) = import_into(dir.path(), &source);
        assert!(session.open_in_preview, "openInPreview");
        assert_eq!(session.windows.len(), 2);
        let b = &session.windows[0];
        assert_eq!(b.file_path.as_deref(), Some("/n/b.md"), "filePath");
        assert_eq!(b.bounds, Some(Bounds { x: 60.0, y: 80.0, width: 820.0, height: 600.0 }), "bounds");
        let state = b.editor_state.as_ref().unwrap();
        assert_eq!(state["cursorOffset"], 12, "cursorOffset");
        assert_eq!(state["scrollTop"], 340, "scrollTop");
        assert_eq!(state["foldedRanges"], json!([{ "from": 3, "to": 9 }]), "foldedRanges");
        assert_eq!(state["isHalfPreviewMode"], true, "isHalfPreviewMode");
        assert_eq!(state["isPreviewMode"], false, "isPreviewMode");
        let a = &session.windows[1];
        assert!(a.is_maximized, "isMaximized");
        assert!(a.is_full_screen, "isFullScreen");
        assert!(log.iter().any(|l| l.starts_with("import: from") && l.contains("sha256")), "{log:?}");
    }

    #[test]
    fn the_electron_file_is_not_changed_and_not_read_again() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("app.json");
        fs::write(&source, serde_json::to_vec(&electron()).unwrap()).unwrap();
        let before = fs::read(&source).unwrap();
        import_into(dir.path(), &source);
        assert_eq!(fs::read(&source).unwrap(), before);
        // with the mark the source is not read: a source that is gone gives no error and no reading
        fs::remove_file(&source).unwrap();
        let (session, log) = import_into(dir.path(), &source);
        assert_eq!(log, vec!["import: mark present, not imported again".to_string()]);
        assert_eq!(session.windows.len(), 2, "the session imported before stays");
    }

    #[test]
    fn an_old_form_without_editor_state_and_preview_setting_comes_in_with_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("app.json");
        fs::write(
            &source,
            br#"{"windows":[{"id":1,"filePath":"/n/a.podlite","bounds":{"x":1,"y":2,"width":800,"height":600}}]}"#,
        )
        .unwrap();
        let (session, _) = import_into(dir.path(), &source);
        assert_eq!(session.windows.len(), 1);
        assert_eq!(session.windows[0].editor_state, None);
        assert!(!session.windows[0].is_maximized);
        assert!(!session.open_in_preview);
    }

    #[test]
    fn what_the_shell_has_stays_even_when_empty_or_false() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(SESSION_FILE), br#"{"windows":[],"openInPreview":false}"#).unwrap();
        let source = dir.path().join("app.json");
        fs::write(&source, serde_json::to_vec(&electron()).unwrap()).unwrap();
        let (session, _) = import_into(dir.path(), &source);
        assert!(session.windows.is_empty());
        assert!(!session.open_in_preview);
        // a key the shell lacks comes in
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(SESSION_FILE), br#"{"windows":[]}"#).unwrap();
        let source = dir.path().join("app.json");
        fs::write(&source, serde_json::to_vec(&electron()).unwrap()).unwrap();
        let (session, _) = import_into(dir.path(), &source);
        assert!(session.windows.is_empty());
        assert!(session.open_in_preview);
    }

    // permissions as unix sets them
    #[cfg(unix)]
    #[test]
    fn a_session_that_cannot_be_kept_leaves_no_mark_and_the_import_is_repeated() {
        use std::os::unix::fs::PermissionsExt;
        let data = tempfile::tempdir().unwrap();
        let source = data.path().join("app.json");
        fs::write(&source, serde_json::to_vec(&electron()).unwrap()).unwrap();
        let dir = data.path().join("app");
        fs::create_dir(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o555)).unwrap();
        let (_, log) = import_into(&dir, &source);
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(log.iter().any(|l| l.contains("no mark")), "{log:?}");
        assert!(!dir.join(IMPORT_MARK).exists());
        let (session, log) = import_into(&dir, &source);
        assert!(log.iter().any(|l| l.starts_with("import: from")), "{log:?}");
        assert_eq!(session.windows.len(), 2);
        assert!(dir.join(IMPORT_MARK).exists());
    }

    #[test]
    fn a_session_written_and_read_keeps_its_fields() {
        let dir = tempfile::tempdir().unwrap();
        let session = parse(&electron());
        write_session(dir.path(), &session).unwrap();
        assert_eq!(parse(&read_session(dir.path()).unwrap()), session);
    }

    #[test]
    fn the_last_version_goes_past_a_waiting_one_and_is_answered_when_written() {
        let dir = tempfile::tempdir().unwrap();
        let writer = Writer::start(dir.path().to_path_buf(), |_| {});
        let waiting = Session { open_in_preview: true, ..Default::default() };
        writer.changed(waiting);
        let mut last = Session::default();
        last.windows.push(WindowEntry { file_path: Some("/n/a.podlite".into()), ..Default::default() });
        writer.last(last.clone()).unwrap();
        // answered: the file holds the last version, not the waiting one
        assert_eq!(parse(&read_session(dir.path()).unwrap()), last);
    }

    #[test]
    fn the_last_session_is_written_once_and_a_stopped_attempt_brings_the_app_back() {
        let mut exit = Exit::Running;
        assert!(exit.writing());
        assert!(!exit.writing(), "a second time writes nothing");
        exit.back();
        assert_eq!(exit, Exit::Running);
        assert!(exit.writing());
        exit.written();
        assert_eq!(exit, Exit::Allowed);
        exit.back();
        assert_eq!(exit, Exit::Allowed, "once allowed, the exit stays allowed");
    }

    #[test]
    fn the_writer_waits_for_quiet_but_not_longer_than_the_longest() {
        let start = Instant::now();
        let at = |ms: u64| start + Duration::from_millis(ms);
        let mut pending = Pending::default();
        assert_eq!(pending.due(QUIET, LONGEST), None);
        pending.changed(at(0));
        assert_eq!(pending.due(QUIET, LONGEST), Some(at(500)));
        // a change every 400 ms keeps putting the quiet off; the longest wait does not move
        for ms in [400, 800, 1200, 1600] {
            pending.changed(at(ms));
        }
        assert_eq!(pending.due(QUIET, LONGEST), Some(at(2000)));
        pending.written();
        assert_eq!(pending.due(QUIET, LONGEST), None);
    }
}
