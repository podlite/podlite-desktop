// The shell: one window with the interface, the commands the interface asks for, a menu with the standard Edit
// items and the two preview switches, and the folders watched for the preview. Saving, dialogs, more windows and
// export come later.
mod clipboard;
mod doc;
mod drop;
mod exit;
mod export_pdf;
mod export_print;
mod media;
mod menu_spec;
mod quit_hook;
mod registry;
mod save;
mod session;
mod system_open;
mod update;
mod watch;
#[cfg(windows)]
mod win_fs;
#[cfg(windows)]
mod win_menu;
mod windows;

use base64::Engine;
use menu_spec::{Item, Native, Run};
use serde::Deserialize;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::menu::{AboutMetadata, CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};
use tauri_plugin_opener::OpenerExt;

#[tauri::command]
fn home_dir(app: AppHandle) -> String {
    app.path().home_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
}

#[tauri::command]
fn cwd() -> String {
    std::env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
}

#[tauri::command]
fn set_title(window: WebviewWindow, title: String) {
    let _ = window.set_title(&title);
}

// What an address opens: a file goes to the program the system gives it, anything else to the browser
#[derive(Debug, PartialEq)]
enum Target {
    File(PathBuf),
    Web(String),
}

// A file: address as the interface writes it: file:///notes/a%20b.podlite, file:///C:/notes/a.podlite,
// file://server/share/a.podlite (a Windows share), or as an author wrote it: file:/etc/hosts, a Windows path as is
// (file://C:\notes\a.podlite). Escapes such as %20 are decoded, once. One the interface could not resolve (relative,
// or ~ without a home folder) gives nothing to open.
fn target_of(url: &str) -> Option<Target> {
    let Some(rest) = url.strip_prefix("file:") else {
        return Some(Target::Web(url.to_string()));
    };
    let shared = rest.starts_with("//");
    let rest = rest.strip_prefix("//").unwrap_or(rest);
    let bytes = rest.as_bytes();
    let posix = rest.starts_with('/');
    let drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if !posix && !drive {
        return if shared { share_of(url) } else { None };
    }
    let slashed = rest.replace('\\', "/");
    let url = Url::parse(&format!("file://{}{slashed}", if drive { "/" } else { "" })).ok()?;
    // to_file_path reads the address for the system the shell runs on
    url.to_file_path().ok().map(Target::File)
}

// A share's address on Windows: \\server\share\…, the server under the name the user knows (a URL writes a name
// outside ASCII in punycode, and to_file_path keeps it so). Elsewhere a share has no path.
#[cfg(windows)]
fn share_of(url: &str) -> Option<Target> {
    let parsed = Url::parse(url).ok()?;
    let host = parsed.host_str()?.to_string();
    let path = parsed.to_file_path().ok()?;
    let rest = path.to_string_lossy().strip_prefix(&format!(r"\\{host}"))?.to_string();
    let (name, known) = idna::domain_to_unicode(&host);
    let name = if known.is_ok() { name } else { host };
    Some(Target::File(PathBuf::from(format!(r"\\{name}{rest}"))))
}

#[cfg(not(windows))]
fn share_of(_url: &str) -> Option<Target> {
    None
}

// Who handed a link to open outside, for the shell's log: on Linux a page link may come by on_navigation or by
// on_new_window, and only the log tells the two apart (plan D-87, Г5, row H03)
#[derive(Clone, Copy, Debug, PartialEq)]
enum LinkBy {
    Interface,
    Menu,
    Navigation,
    NewWindow,
}

// The line names the address's scheme, not the address: any part of an address may carry a key or a person's name
// (its query, its path, a mailto:), and which way a link went is all the line is for; a twin knows its own click.
fn link_line(url: &str, by: LinkBy, result: &Result<(), String>) -> String {
    let scheme = Url::parse(url).map(|u| u.scheme().to_string()).unwrap_or_else(|_| "unreadable".to_string());
    let by = match by {
        LinkBy::Interface => "the interface",
        LinkBy::Menu => "the menu",
        LinkBy::Navigation => "on_navigation",
        LinkBy::NewWindow => "on_new_window",
    };
    match result {
        Ok(()) => format!("link ({scheme}) outside by {by}"),
        Err(_) => format!("link ({scheme}) outside by {by} failed"),
    }
}

fn open_outside(app: &AppHandle, url: &str, by: LinkBy) -> Result<(), String> {
    let result = match target_of(url) {
        Some(Target::File(path)) => {
            app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
        }
        Some(Target::Web(url)) => app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string()),
        None => Err(format!("{url}: not an address to open")),
    };
    windows::log(link_line(url, by, &result));
    result
}

#[tauri::command]
fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    open_outside(&app, &url, LinkBy::Interface)
}

// The page of the app itself, which the window may load: the bundled page (tauri://localhost on macOS and
// Linux, http(s)://tauri.localhost on Windows) or, in a dev build, the dev server; a jump within it stays. The
// app is one page: another path of the same origin would replace the editor, so it is not the app's page.
fn is_own_page(url: &Url, dev_url: Option<&Url>) -> bool {
    let bundled = (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
        || (matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost"));
    let dev = dev_url.is_some_and(|dev| url.origin() == dev.origin());
    (bundled || dev) && matches!(url.path(), "" | "/" | "/index.html") && url.query().is_none()
}

// The window leaves its page for nothing: another address opens outside, once, and the window stays. The
// interface takes clicks on links before this; this guard is for whatever it does not see. Measured on macOS:
// WebKit does not bring a file: navigation from the app's page here at all (the window just stays, so a file link
// opens only through the interface), and a link with target=_blank comes to on_navigation before any new-window
// request; on_new_window is for the systems that ask for a new window first.
pub(crate) fn build_window(app: &AppHandle, label: &str, place: windows::BuildPlace) -> tauri::Result<WebviewWindow> {
    let dev_url = if tauri::is_dev() { app.config().build.dev_url.clone() } else { None };
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::default()).title("podlite");
    // the kept place goes into the build on Linux (windows::build_place, plan D-87 S05)
    let builder = match place {
        windows::BuildPlace::Default => builder.inner_size(1100.0, 800.0),
        windows::BuildPlace::At { x, y, width, height } => builder.inner_size(width, height).position(x, y),
        windows::BuildPlace::Centered { width, height } => builder.inner_size(width, height).center(),
    };
    // the page takes drops itself (plan D-83): the native handler would swallow a drag of text inside the editor
    // (measured in the macOS VM, debug-drop.sh), and the editor's own drop handling stores pictures in media/; on
    // Linux the page gets no files from a drop, and the native handler passes them on (drop.rs, plan D-87)
    let builder = if drop::native_drop_handler() { builder } else { builder.disable_drag_drop_handler() };
    let handle = app.clone();
    let builder = if cfg!(feature = "red-nav") {
        builder
    } else {
        builder.on_navigation(move |url| {
            if is_own_page(url, dev_url.as_ref()) {
                return true;
            }
            // a failure is in the link line already; its error text may carry the address (target_of, the opener)
            let _ = open_outside(&handle, url.as_str(), LinkBy::Navigation);
            false
        })
    };
    // a page that (re)loads does not listen until it asks for its files again (a close then goes through, windows.rs)
    let builder = builder.on_page_load(|window, payload| {
        if payload.event() == tauri::webview::PageLoadEvent::Started {
            window.app_handle().state::<Arc<windows::Shell>>().page_loading(window.label());
        }
    });
    let handle = app.clone();
    let builder = if cfg!(feature = "red-new-window") {
        builder
    } else {
        builder.on_new_window(move |url, _features| {
            // a failure is in the link line already; its error text may carry the address (target_of, the opener)
            let _ = open_outside(&handle, url.as_str(), LinkBy::NewWindow);
            NewWindowResponse::Deny
        })
    };
    builder.build()
}

// A document for the window: named on the command line (read before the window loads, taken when the interface
// listens) or chosen with Open. offer_id names the bytes read, which the window takes with document_opened.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FilePayload {
    content: String,
    file_path: String,
    file_type: &'static str,
    pub(crate) offer_id: u64,
    // the editor state a restored window comes back with, and the setting «Open Files in Preview»
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) editor_state: Option<serde_json::Value>,
    pub(crate) open_in_preview: bool,
}

const MARKDOWN_EXTENSIONS: [&str; 5] = ["md", "markdown", "mkdn", "mkd", "mdown"];

fn file_type(path: &Path) -> &'static str {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if MARKDOWN_EXTENSIONS.contains(&ext.as_str()) {
        "markdown"
    } else {
        "podlite"
    }
}

pub(crate) fn read_document(docs: &doc::Documents, path: &Path) -> std::io::Result<FilePayload> {
    let (offer_id, content) = docs.offer(path)?;
    Ok(FilePayload {
        content,
        file_path: path.to_string_lossy().into_owned(),
        file_type: file_type(path),
        offer_id,
        editor_state: None,
        open_in_preview: false,
    })
}

// why a document cannot be opened, as the Electron app said it: a file kept only online times out
pub(crate) fn read_error_detail(error: &std::io::Error) -> String {
    if error.kind() == std::io::ErrorKind::TimedOut {
        format!("{error}\n\nIf the file is stored online only, download it and open it again.")
    } else {
        error.to_string()
    }
}

pub(crate) fn file_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.to_string_lossy().into_owned())
}

// a message as a sheet of the window; without a parent macOS shows a system alert that outlives the app
pub(crate) fn tell_error(window: &WebviewWindow, message: String, detail: String) {
    let shell = Arc::clone(&window.app_handle().state::<Arc<windows::Shell>>());
    let label = window.label().to_string();
    let app = window.app_handle().clone();
    shell.dialog(&label, true);
    window.app_handle().dialog().message(detail).title(message).kind(MessageDialogKind::Error).parent(window).show(
        move |_| {
            shell.dialog(&label, false);
            update::freed(&app);
        },
    );
}

// a dialog of the shell in a window, counted for the quit protocol while it is open (a person may take their time)
fn in_dialog<T>(window: &WebviewWindow, show: impl FnOnce() -> T) -> T {
    let shell = window.app_handle().state::<Arc<windows::Shell>>();
    shell.dialog(window.label(), true);
    let result = show();
    shell.dialog(window.label(), false);
    windows::log(format!("dialog {}: closed", window.label()));
    update::freed(window.app_handle());
    result
}

#[tauri::command]
fn take_files(window: WebviewWindow, shell: tauri::State<Arc<windows::Shell>>) -> Vec<FilePayload> {
    shell.take_files(window.label())
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Opened {
    generation: u64,
    version: u64,
    changed: Option<Changed>,
    watching: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Changed {
    content: String,
    file_path: String,
    generation: u64,
    version: u64,
}

impl From<doc::Change> for Changed {
    fn from(c: doc::Change) -> Self {
        Changed { content: c.content, file_path: c.file_path, generation: c.generation, version: c.version }
    }
}

// the window shows the offered bytes; a change on disk since they were read comes back in the answer
#[tauri::command]
fn document_opened(
    window: WebviewWindow,
    shell: tauri::State<Arc<windows::Shell>>,
    offer_id: u64,
) -> Result<Opened, String> {
    let (generation, version, changed, watching) = shell.accept(window.label(), offer_id)?;
    Ok(Opened { generation, version, changed: changed.map(Changed::from), watching })
}

// the window did not take an offer (Cancel, a failed save): the file it was for is free again
#[tauri::command]
fn document_declined(app: AppHandle, window: WebviewWindow, shell: tauri::State<Arc<windows::Shell>>, offer_id: u64) {
    windows::inside_a_call(|| shell.decline(&app, window.label(), offer_id));
}

// what the editor of the window shows now, for the session
#[tauri::command]
fn session_state(
    window: WebviewWindow,
    shell: tauri::State<Arc<windows::Shell>>,
    generation: u64,
    seq: u64,
    editor_state: serde_json::Value,
) -> bool {
    shell.snapshot(window.label(), generation, seq, editor_state)
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(tag = "status", rename_all = "camelCase")]
enum SaveResult {
    #[serde(rename_all = "camelCase")]
    Saved {
        file_path: String,
        generation: u64,
        version: u64,
        watching: bool,
    },
    Canceled,
    Failed {
        message: String,
    },
    Stale,
}

// Saves the window's text and answers how it went: the interface clears its unsaved mark only on Saved. A save asked
// for a document the window has left writes nothing.
#[tauri::command]
async fn save_file(
    app: AppHandle,
    window: WebviewWindow,
    shell: tauri::State<'_, Arc<windows::Shell>>,
    content: String,
    file_path: String,
    save_as: bool,
    generation: u64,
) -> Result<SaveResult, String> {
    let target = if file_path.is_empty() || save_as {
        let mut dialog = window.app_handle().dialog().file().set_parent(&window);
        if save_as {
            dialog = dialog.set_title("Save as");
        }
        if let Some(name) = Path::new(&file_path).file_name().and_then(|n| n.to_str()) {
            dialog = dialog.set_file_name(name);
        }
        match in_dialog(&window, || dialog.blocking_save_file()).and_then(|p| p.into_path().ok()) {
            Some(path) => path,
            None => return Ok(SaveResult::Canceled),
        }
    } else {
        PathBuf::from(&file_path)
    };
    let label = window.label().to_string();
    let Some(docs) = shell.docs(&label) else { return Ok(SaveResult::Stale) };
    // one file has one window: a file another window holds or is opening is not written over
    let claimed = save::save_target(&target).unwrap_or_else(|_| target.clone());
    if let Err(owner) = shell.claim_for_save(&label, &claimed) {
        eprintln!("podlite: {} is held by {owner}", claimed.display());
        let message = format!("{} is open in another window", file_name(&claimed));
        tell_error(&window, message.clone(), "Close it there, or save under another name.".into());
        return Ok(SaveResult::Failed { message });
    }
    // control build for the checks: every save writes nothing, so a check that compares the saved bytes turns red
    let content = if cfg!(feature = "red-save-empty") { String::new() } else { content };
    let result = docs.save(&target, &content, generation);
    let written = match &result {
        Ok(Some((written, _, _))) => Some(written.clone()),
        _ => None,
    };
    shell.save_ended(&app, &label, &claimed, written.as_deref());
    match result {
        Ok(Some((written, generation, version))) => {
            let watching = docs.watching();
            Ok(SaveResult::Saved { file_path: written.to_string_lossy().into_owned(), generation, version, watching })
        }
        Ok(None) => Ok(SaveResult::Stale),
        Err(e) => {
            eprintln!("podlite: cannot save {}: {e}", target.display());
            tell_error(&window, format!("Cannot save {}", file_name(&target)), e.to_string());
            Ok(SaveResult::Failed { message: e.to_string() })
        }
    }
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct MessageBoxOptions {
    message: String,
    detail: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    buttons: Option<Vec<String>>,
    default_id: Option<usize>,
    cancel_id: Option<usize>,
}

// The buttons as shown: the default one first, since AppKit gives the first button Return (a button named Cancel
// gets Escape by itself); the rest in their order.
fn display_order(count: usize, default_id: Option<usize>) -> Vec<usize> {
    let first = default_id.filter(|d| *d < count);
    first.into_iter().chain((0..count).filter(|i| Some(*i) != first)).collect()
}

// the index of the pressed button in the interface's own order; a dialog closed without a button is the cancel one
fn pressed(buttons: &[String], order: &[usize], result: &MessageDialogResult, cancel_id: Option<usize>) -> usize {
    let closed = cancel_id.unwrap_or(buttons.len().saturating_sub(1));
    match result {
        MessageDialogResult::Custom(label) => buttons.iter().position(|b| b == label).unwrap_or(closed),
        MessageDialogResult::Ok | MessageDialogResult::Yes => order.first().copied().unwrap_or(0),
        MessageDialogResult::No => order.get(1).copied().unwrap_or(closed),
        MessageDialogResult::Cancel => closed,
    }
}

#[tauri::command]
async fn show_message_box(window: WebviewWindow, options: MessageBoxOptions) -> serde_json::Value {
    let buttons = options.buttons.clone().unwrap_or_else(|| vec!["OK".to_string()]);
    let order = display_order(buttons.len(), options.default_id);
    let label = |i: usize| buttons[order[i]].clone();
    let kind = match options.kind.as_deref() {
        Some("error") => MessageDialogKind::Error,
        Some("warning") | Some("question") => MessageDialogKind::Warning,
        _ => MessageDialogKind::Info,
    };
    let dialog = window
        .app_handle()
        .dialog()
        .message(options.detail.clone().unwrap_or_default())
        .title(options.message.clone())
        .kind(kind)
        .parent(&window);
    let dialog = match order.len() {
        0 | 1 => dialog.buttons(MessageDialogButtons::OkCustom(label(0))),
        2 => dialog.buttons(MessageDialogButtons::OkCancelCustom(label(0), label(1))),
        _ => dialog.buttons(MessageDialogButtons::YesNoCancelCustom(label(0), label(1), label(2))),
    };
    let result = in_dialog(&window, || dialog.blocking_show_with_result());
    serde_json::json!({ "response": pressed(&buttons, &order, &result, options.cancel_id) })
}

// the window's answer to the quit question for one attempt: ready, or not with the reason
#[tauri::command]
fn quit_ready(
    app: AppHandle,
    window: WebviewWindow,
    shell: tauri::State<Arc<windows::Shell>>,
    attempt: u64,
    ok: bool,
    reason: Option<String>,
) {
    shell.quit_answer(&app, window.label(), attempt, ok, reason.as_deref().unwrap_or(""));
}

// a picture pasted or dropped into the document: written into its media/ folder; the name it got comes back (plan D-83)
#[tauri::command]
fn save_media(dir: String, name: String, bytes: Vec<u8>) -> Result<String, String> {
    media::save_media(Path::new(&dir), &name, &bytes).map_err(|e| e.to_string())
}

// a dropped picture already in media/ (by name and bytes): its path, or none
#[tauri::command]
fn find_in_media(dir: String, name: String, bytes: Vec<u8>) -> Result<Option<String>, String> {
    if cfg!(feature = "red-media-copy") {
        return Ok(None);
    }
    media::find_in_media(Path::new(&dir), &name, &bytes)
        .map(|found| found.map(|p| p.to_string_lossy().into_owned()))
        .map_err(|e| e.to_string())
}

// the export HTML, written to the place the user chose as a save is written (plan D-84)
#[tauri::command]
fn write_export(path: String, text: String) -> Result<(), String> {
    save::write_atomically(Path::new(&path), text.as_bytes()).map(|_| ()).map_err(|e| e.to_string())
}

// The PDF of the export HTML: the engine prints it, the shell checks it and writes it to the place the user chose, so
// a document window closed meanwhile does not lose the file (plan D-84). Async: a window made from a synchronous
// command blocks on Windows.
#[tauri::command]
async fn export_pdf(app: AppHandle, html: String, path: String) -> Result<(), String> {
    let exports = Arc::clone(&app.state::<Arc<export_pdf::Exports>>());
    let printer = export_print::TauriPrinter::new(app.clone(), Arc::clone(&exports));
    let page = export_print::page(&html);
    tauri::async_runtime::spawn_blocking(move || {
        exports.run(&printer, &page, Path::new(&path), export_pdf::Limits::REAL)
    })
    .await
    .map_err(|e| e.to_string())?
}

// the page subscribed to every event of the shell (plan D-82)
#[tauri::command]
fn page_ready(window: WebviewWindow, shell: tauri::State<Arc<windows::Shell>>) {
    shell.page_ready(window.label());
}

// the window's answer about closing: yes lets it close
#[tauri::command]
fn close_ready(
    app: AppHandle,
    window: WebviewWindow,
    shell: tauri::State<Arc<windows::Shell>>,
    request: u64,
    ok: bool,
) {
    shell.close_answer(&app, window.label(), request, ok);
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct SaveDialogOptions {
    default_path: Option<String>,
    title: Option<String>,
}

#[tauri::command]
async fn show_save_dialog(window: WebviewWindow, options: SaveDialogOptions) -> serde_json::Value {
    let mut dialog = window.app_handle().dialog().file().set_parent(&window);
    if let Some(title) = &options.title {
        dialog = dialog.set_title(title);
    }
    if let Some(name) = options.default_path.as_deref().and_then(|p| Path::new(p).file_name()).and_then(|n| n.to_str())
    {
        dialog = dialog.set_file_name(name);
    }
    match in_dialog(&window, || dialog.blocking_save_file()).and_then(|p| p.into_path().ok()) {
        Some(path) => serde_json::json!({ "canceled": false, "filePath": path.to_string_lossy() }),
        None => serde_json::json!({ "canceled": true }),
    }
}

// File → Open: the window the command came from is fixed before the dialog; the chosen file goes where the registry
// says (the window that has it, this window if empty, else a new one); a folder or a cancel changes nothing
fn open_with_dialog(app: &AppHandle, from: Option<String>) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let parent = from.as_deref().and_then(|l| app.get_webview_window(l));
        let mut dialog = app.dialog().file();
        if let Some(window) = &parent {
            dialog = dialog.set_parent(window);
        }
        let picked = match &parent {
            Some(window) => in_dialog(window, || dialog.blocking_pick_file()),
            None => dialog.blocking_pick_file(),
        };
        let Some(path) = picked.and_then(|p| p.into_path().ok()) else { return };
        if path.is_dir() {
            return;
        }
        windows::open_file_from_dialog(&app, from.as_deref(), &path);
    });
}

// A command of the menu table, from the menu or from a window's keys (plan D-81): decided in menu_spec.rs, carried out
// here. source is the window the keys were pressed in; a menu click has none and the command goes to the menu's target
// (the focused window, else the last focused).
pub(crate) fn run_command(app: &AppHandle, id: &str, source: Option<String>) {
    use menu_spec::Action;
    let shell = app.state::<Arc<windows::Shell>>();
    let menu_target = shell.menu_target();
    let cx = menu_spec::Context {
        source: source.as_deref(),
        menu_target: menu_target.as_deref(),
        quit_running: shell.quit_running(),
        source_has_dialog: source.as_deref().is_some_and(|l| shell.has_dialog(l)),
        target_has_dialog: source.as_deref().or(menu_target.as_deref()).is_some_and(|l| shell.has_dialog(l)),
    };
    let action = menu_spec::decide(menu_spec::this_os(), cfg!(feature = "devtools"), id, source.is_some(), &cx);
    // which way a command came and what it did (the Linux checks tell a menu accelerator from the page's own key by it)
    windows::log(format!("command {id} from {}: {action:?}", source.as_deref().unwrap_or("the menu")));
    let window = |label: &str| app.get_webview_window(label);
    match action {
        Action::Nothing => {}
        Action::ToggleOpenInPreview => shell.set_open_in_preview(!shell.open_in_preview()),
        Action::Open(from) => open_with_dialog(app, from),
        Action::Quit => app.exit(0),
        Action::NewWindow => {
            if let Err(e) = windows::open_window(app, None, None) {
                windows::log(format!("no new window: {e}"));
            }
        }
        // Close Window asks the window to close, which goes where its close button goes (the unsaved question)
        Action::Close(label) => {
            if let Some(w) = window(&label) {
                let _ = w.close();
            }
        }
        Action::DevTools(_label) =>
        {
            #[cfg(feature = "devtools")]
            if let Some(w) = window(&_label) {
                w.open_devtools();
            }
        }
        Action::Emit(label, event) => {
            let _ = app.emit_to(label.as_str(), event, serde_json::json!({}));
            if cfg!(feature = "red-keys-double") {
                let _ = app.emit_to(label.as_str(), event, serde_json::json!({}));
            }
        }
        Action::Edit(_label, _command) =>
        {
            #[cfg(target_os = "linux")]
            if let Some(w) = window(&_label) {
                let _ = w.with_webview(move |webview| {
                    use webkit2gtk::WebViewExt;
                    webview.inner().execute_editing_command(_command);
                });
            }
        }
        Action::OpenUrl(url) => {
            // a failure is in the link line already; its error text may carry the address (target_of, the opener)
            let _ = open_outside(app, url, LinkBy::Menu);
        }
    }
}

// a shortcut caught by the window itself where the menu does not get it (Windows): the window it was pressed in is
// known from Tauri; what it may send and when is decided with the rest (menu_spec.rs decide)
#[tauri::command]
fn menu_command(app: AppHandle, window: WebviewWindow, id: String) {
    // a synchronous command: a window it makes is built off the call (windows.rs off_the_call)
    windows::inside_a_call(|| run_command(&app, &id, Some(window.label().to_string())));
}

// what the window's key handler takes: the commands with a shortcut, and whether it runs on this system
#[tauri::command]
fn key_commands() -> serde_json::Value {
    let os = menu_spec::this_os();
    let commands: Vec<serde_json::Value> = menu_spec::key_commands(os, cfg!(feature = "devtools"))
        .into_iter()
        .map(|(id, keys)| serde_json::json!({ "id": id, "shift": keys.shift, "key": keys.key.to_string() }))
        .collect();
    serde_json::json!({ "on": menu_spec::key_handler_on(os), "commands": commands })
}

// the media type of a picture or a video by its extension; anything else goes as plain bytes
fn media_type(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        _ => "application/octet-stream",
    }
}

fn data_url(path: &str, bytes: &[u8]) -> String {
    format!("data:{};base64,{}", media_type(path), base64::engine::general_purpose::STANDARD.encode(bytes))
}

// a picture the shell could not read answers null, and the interface keeps its address
#[tauri::command]
fn read_media_as_data_url(path: String) -> Option<String> {
    std::fs::read(&path).ok().map(|bytes| data_url(&path, &bytes))
}

#[tauri::command]
fn read_text(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

#[tauri::command]
fn exists(path: String) -> bool {
    std::path::Path::new(&path).exists()
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct DirEntry {
    name: String,
    is_directory: bool,
    is_file: bool,
}

// the entries in the order the system gives; the interface sorts them
#[tauri::command]
fn list_dir(path: String) -> Result<Vec<DirEntry>, String> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&path).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        out.push(DirEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            is_directory: kind.is_dir(),
            is_file: kind.is_file(),
        });
    }
    Ok(out)
}

// answers after the watcher has taken the roots: a change made after the answer reaches the window
#[tauri::command]
fn watch_includes(
    window: WebviewWindow,
    shell: tauri::State<Arc<windows::Shell>>,
    generation: u64,
    roots: Vec<watch::WatchRoot>,
) -> Result<(), String> {
    shell.watch(window.label()).ok_or("no such window")?.watch(generation, roots)
}

// the config inside the app has no copyright (build.rs)
fn copyright() -> Option<String> {
    Some(env!("PODLITE_COPYRIGHT")).filter(|c| !c.is_empty()).map(String::from)
}

fn about_metadata(app: &AppHandle) -> AboutMetadata<'static> {
    let info = app.package_info();
    AboutMetadata {
        name: Some(info.name.clone()),
        version: Some(info.version.to_string()),
        copyright: copyright(),
        website: Some(menu_spec::HOME_PAGE.to_string()),
        website_label: Some("podlite-desktop".to_string()),
        icon: app.default_window_icon().map(|i| i.clone().to_owned()),
        ..Default::default()
    }
}

fn native_item(app: &AppHandle, which: Native, label: &str) -> tauri::Result<PredefinedMenuItem<tauri::Wry>> {
    match which {
        Native::About => PredefinedMenuItem::about(app, Some(label), Some(about_metadata(app))),
        Native::HideOthers => PredefinedMenuItem::hide_others(app, Some(label)),
        Native::ShowAll => PredefinedMenuItem::show_all(app, Some(label)),
        Native::Undo => PredefinedMenuItem::undo(app, Some(label)),
        Native::Redo => PredefinedMenuItem::redo(app, Some(label)),
        Native::Cut => PredefinedMenuItem::cut(app, Some(label)),
        Native::Copy => PredefinedMenuItem::copy(app, Some(label)),
        Native::Paste => PredefinedMenuItem::paste(app, Some(label)),
        Native::SelectAll => PredefinedMenuItem::select_all(app, Some(label)),
    }
}

// the menu of this system from the table (menu_spec.rs); without the Edit items the macOS web view gets no Cmd+C and
// Cmd+V; the Help menu carries macOS's role of help, which adds its search field
fn build_menu(app: &AppHandle, open_in_preview: bool) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::new(app)?;
    for spec in menu_spec::menus(menu_spec::this_os(), cfg!(feature = "devtools")) {
        let id = if spec.help { HELP_SUBMENU_ID } else { spec.title };
        let submenu = Submenu::with_id(app, id, spec.title, true)?;
        append_items(app, &submenu, &spec.items, open_in_preview)?;
        menu.append(&submenu)?;
    }
    Ok(menu)
}

fn append_items(
    app: &AppHandle,
    submenu: &Submenu<tauri::Wry>,
    items: &[Item],
    open_in_preview: bool,
) -> tauri::Result<()> {
    for item in items {
        match item {
            Item::Separator => submenu.append(&PredefinedMenuItem::separator(app)?)?,
            Item::Submenu { label, items } => {
                let inner = Submenu::new(app, *label, true)?;
                append_items(app, &inner, items, open_in_preview)?;
                submenu.append(&inner)?
            }
            Item::Command { run: Run::Native(which), label, .. } => {
                submenu.append(&native_item(app, *which, label)?)?
            }
            Item::Command { id, label, run: Run::Check, .. } => {
                submenu.append(&CheckMenuItem::with_id(app, *id, *label, true, open_in_preview, None::<&str>)?)?
            }
            Item::Command { id, label, keys, .. } => {
                submenu.append(&MenuItem::with_id(app, *id, *label, true, keys.map(|k| k.accelerator()))?)?
            }
        }
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
// An Electron copy that took this AppImage from its feed puts it in place when it quits and runs it once with these two
// variables, waiting for it to end (electron-updater 6.8.9, AppImageUpdater: a start that only installs the desktop
// integration and leaves). This app has nothing to install: it ends before anything else, so the Electron process is not
// held and the start leaves no session and no import mark; the next start of its own imports the Electron session (plan D-89)
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn install_only_start(silent: Option<&str>, exit_after: Option<&str>) -> bool {
    silent == Some("true") && exit_after == Some("true")
}

pub fn run() {
    #[cfg(target_os = "linux")]
    if install_only_start(
        std::env::var("APPIMAGE_SILENT_INSTALL").ok().as_deref(),
        std::env::var("APPIMAGE_EXIT_AFTER_INSTALL").ok().as_deref(),
    ) {
        return;
    }
    let builder = tauri::Builder::default();
    // one app at a time (except the Mac App Store build, D-93): a second launch hands its documents, or a wish to
    // come to the front, to this one and ends; the plugin goes first, as it asks
    #[cfg(not(feature = "store"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
        // a control build drops the second launch's documents, keeping only its wish to come to the front (plan D-87, H06)
        let args = if cfg!(feature = "red-second-argv") { args.into_iter().take(1).collect() } else { args };
        let request = system_open::request_of(&args, Path::new(&cwd));
        let pushed = app.state::<std::sync::Mutex<system_open::Receiver>>().lock().unwrap().push(request);
        match pushed {
            system_open::Pushed::Now => windows::wake_requests(app),
            system_open::Pushed::Dropped => windows::log("a second launch dropped: the app quits"),
            system_open::Pushed::Later => {}
        }
    }));
    // the updater only in the direct-distribution release (plan D-85): the release config gives its feed and key, and
    // without them the plugin cannot start
    #[cfg(feature = "updater")]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    // the page over WebDriver, for the Linux twins of the closed kit only (plan D-87)
    #[cfg(feature = "webdriver")]
    let builder = builder.plugin(tauri_plugin_webdriver::init());
    builder
        // what comes from the system before the start waits here; it is there before any event (plan D-82)
        .manage(std::sync::Mutex::new(system_open::Receiver::default()))
        // the opener plugin's page script opens a link with target=_blank itself, before the shell's guards see it
        // (measured on Linux, plan D-87, H03); a control build leaves the script out to show which guard takes such a link
        .plugin(if cfg!(feature = "bare-links") {
            tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build()
        } else {
            tauri_plugin_opener::init()
        })
        .plugin(tauri_plugin_dialog::init())
        // a menu item tells the window it is for (the focused one, else the last focused) the event the interface
        // listens to under the same name
        // a menu item runs its command (menu_spec.rs); window commands go to the focused window, else the last focused
        .on_menu_event(|app, event| windows::inside_a_call(|| run_command(app, event.id().as_ref(), None)))
        .setup(|app| {
            let session = windows::import(app.handle());
            let writer = session::Writer::start(windows::session_dir(app.handle()), windows::log);
            app.manage(Arc::new(windows::Shell::new(writer, session.open_in_preview)));
            // PDF exports, and the folders an earlier run could not remove at its quit (plan D-84)
            let temp = std::env::temp_dir();
            for gone in export_pdf::sweep_stale(&temp, export_pdf::process_alive) {
                windows::log(format!("export folder of an earlier run removed: {}", gone.display()));
            }
            app.manage(Arc::new(export_pdf::Exports::new(temp)));
            app.set_menu(build_menu(app.handle(), session.open_in_preview)?)?;
            // the documents named on this launch's command line join what macOS may have sent before the start
            let args: Vec<String> = std::env::args().collect();
            let cwd = std::env::current_dir().unwrap_or_default();
            if let system_open::Request::Paths(paths) = system_open::request_of(&args, &cwd) {
                app.state::<std::sync::Mutex<system_open::Receiver>>()
                    .lock()
                    .unwrap()
                    .push(system_open::Request::Paths(paths));
            }
            windows::restore(app.handle(), &session)?;
            quit_hook::install(app.handle());
            update::start(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            home_dir,
            cwd,
            set_title,
            open_url,
            read_media_as_data_url,
            clipboard::read_clipboard_image,
            read_text,
            exists,
            list_dir,
            watch_includes,
            take_files,
            document_opened,
            document_declined,
            session_state,
            save_file,
            show_message_box,
            show_save_dialog,
            quit_ready,
            close_ready,
            menu_command,
            key_commands,
            page_ready,
            save_media,
            find_in_media,
            write_export,
            export_pdf
        ])
        .build(tauri::generate_context!())
        .expect("error while building the Podlite shell")
        .run(|app, event| windows::on_run_event(app, &event));
}

#[cfg(test)]
mod tests {
    use super::*;

    // the twins read which way a link went from this line (scenarios/linux/includes-links.sh, row H03)
    #[test]
    fn the_link_line_names_who_handed_the_link() {
        let ok = Ok(());
        assert_eq!(link_line("https://a.example/x", LinkBy::Navigation, &ok), "link (https) outside by on_navigation");
        assert_eq!(link_line("https://a.example/x", LinkBy::NewWindow, &ok), "link (https) outside by on_new_window");
        assert_eq!(link_line("file:///n/a.txt", LinkBy::Interface, &ok), "link (file) outside by the interface");
        assert_eq!(link_line("http://a.example/", LinkBy::Menu, &ok), "link (http) outside by the menu");
        // no part of the address reaches the line: not its path, query, fragment or user, nor a mail address
        for url in ["https://u:p@a.example/KEY1/x?token=KEY2#KEY3", "mailto:someone@a.example?subject=KEY4", "x KEY5"] {
            let line = link_line(url, LinkBy::Navigation, &ok);
            assert!(!line.contains("KEY") && !line.contains("someone") && !line.contains("u:p"), "{line}");
        }
        let failed = Err("file:///n/KEY6: no handler".to_string());
        assert_eq!(link_line("x", LinkBy::Navigation, &failed), "link (unreadable) outside by on_navigation failed");
    }

    // About on Windows and Linux shows the copyright of the config, which the config inside the app does not carry
    #[test]
    fn about_has_the_copyright_of_the_config() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let copyright = config["bundle"]["copyright"].as_str().unwrap();
        assert!(copyright.starts_with("Copyright"), "{copyright}");
        assert_eq!(super::copyright().as_deref(), Some(copyright));
        let source = include_str!("lib.rs");
        let about = &source[source.find("fn about_metadata").unwrap()..];
        assert!(about[..about.find("\n}").unwrap()].contains("copyright: copyright(),"), "About takes the copyright");
    }

    // the window's key handler reaches the shell through these commands; a command left out of the handler list
    // answers «unknown command» and the shortcut does nothing (live on Windows only)
    // one app at a time: the plugin is the first one, and the store build goes without it
    #[test]
    fn the_single_instance_plugin_comes_first_and_not_in_the_store_build() {
        let source = include_str!("lib.rs");
        let run = &source[source.find("pub fn run()").unwrap()..];
        let plugin = run.find("tauri_plugin_single_instance::init").unwrap();
        let guard = run[..plugin].rfind("#[cfg(not(feature = \"store\"))]").unwrap();
        assert!(!run[guard..plugin].contains(".plugin(tauri_plugin_"), "the guard is the plugin's own");
        assert!(plugin < run.find("tauri_plugin_opener::init").unwrap(), "it comes before the other plugins");
        let list = &source[source.find("generate_handler![").unwrap()..];
        assert!(list[..list.find("])").unwrap()].contains("page_ready"), "page_ready is registered");
    }

    // only the start an Electron copy makes after putting this AppImage in place ends at once, and before the app is built
    #[test]
    fn the_install_only_start_of_an_electron_copy_ends_before_anything() {
        assert!(install_only_start(Some("true"), Some("true")));
        for (silent, exit_after) in [
            (None, None),
            (Some("true"), None),
            (None, Some("true")),
            (Some("true"), Some("")),
            (Some("true"), Some("false")),
            (Some("1"), Some("1")),
        ] {
            assert!(!install_only_start(silent, exit_after), "{silent:?} {exit_after:?}");
        }
        let source = include_str!("lib.rs");
        let run = &source[source.find("pub fn run()").unwrap()..];
        let guard = run.find("if install_only_start(").unwrap();
        assert!(guard < run.find("tauri::Builder::default()").unwrap(), "the guard comes before the app is built");
        assert!(run[..guard].contains("#[cfg(target_os = \"linux\")]"), "the guard is for Linux only");
    }

    #[test]
    fn the_key_handler_commands_are_registered() {
        let source = include_str!("lib.rs");
        let list = &source[source.find("generate_handler![").unwrap()..];
        let list = &list[..list.find("])").unwrap()];
        for command in [
            "menu_command",
            "key_commands",
            "quit_ready",
            "close_ready",
            "write_export",
            "export_pdf",
            "read_clipboard_image",
        ] {
            assert!(list.contains(command), "{command} is not registered");
        }
    }

    #[test]
    fn a_picture_becomes_a_data_url_of_its_type() {
        assert_eq!(data_url("/a/dot.PNG", &[1, 2, 3]), "data:image/png;base64,AQID");
        assert_eq!(media_type("/a/clip.mov"), "video/quicktime");
        // the types the Electron shell knew stay known
        assert_eq!(media_type("/a/b.bmp"), "image/bmp");
        assert_eq!(media_type("/a/b.ico"), "image/x-icon");
        assert_eq!(media_type("/a/b.avif"), "image/avif");
        assert_eq!(media_type("/a/no-extension"), "application/octet-stream");
    }

    #[test]
    fn a_folder_is_listed_with_the_kind_of_each_entry() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.podlite"), "=para a").unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        let mut entries = list_dir(dir.path().to_string_lossy().into_owned()).unwrap();
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        assert_eq!(
            entries,
            vec![
                DirEntry { name: "a.podlite".into(), is_directory: false, is_file: true },
                DirEntry { name: "sub".into(), is_directory: true, is_file: false },
            ]
        );
        assert_eq!(read_text(dir.path().join("a.podlite").to_string_lossy().into_owned()).unwrap(), "=para a");
        assert!(read_text(dir.path().join("none").to_string_lossy().into_owned()).is_err());
        assert!(list_dir(dir.path().join("none").to_string_lossy().into_owned()).is_err());
        assert!(exists(dir.path().join("sub").to_string_lossy().into_owned()));
    }

    #[test]
    fn markdown_is_known_by_its_extension() {
        for name in ["a.md", "a.MARKDOWN", "a.mkdn", "a.mkd", "a.mdown"] {
            assert_eq!(file_type(Path::new(name)), "markdown", "{name}");
        }
        for name in ["a.podlite", "a.pod6", "a", "a.txt"] {
            assert_eq!(file_type(Path::new(name)), "podlite", "{name}");
        }
    }

    #[test]
    fn a_launch_document_is_read_with_its_path_and_mode() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notes.md");
        std::fs::write(&path, "# notes").unwrap();
        let docs = doc::Documents::new(|_| true);
        let file = read_document(&docs, &path).unwrap();
        assert_eq!(file.content, "# notes");
        assert_eq!(file.file_path, path.to_string_lossy());
        assert_eq!(file.file_type, "markdown");
        assert!(read_document(&docs, &dir.path().join("none.podlite")).is_err());
    }

    #[test]
    fn a_file_kept_online_only_gets_a_hint_and_a_refusal_says_why() {
        let timed_out = std::io::Error::from(std::io::ErrorKind::TimedOut);
        assert!(read_error_detail(&timed_out).contains("stored online only"));
        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        let detail = read_error_detail(&denied);
        assert!(!detail.contains("online") && detail.contains("ermission"), "{detail}");
    }

    fn labels(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn the_default_button_is_shown_first_and_the_answer_is_its_own_index() {
        // the question about an outside change: Reload, Keep mine; Keep mine is the default and the cancel
        let buttons = labels(&["Reload", "Keep mine"]);
        let order = display_order(2, Some(1));
        assert_eq!(order, vec![1, 0]);
        assert_eq!(pressed(&buttons, &order, &MessageDialogResult::Custom("Keep mine".into()), Some(1)), 1);
        assert_eq!(pressed(&buttons, &order, &MessageDialogResult::Custom("Reload".into()), Some(1)), 0);
        assert_eq!(pressed(&buttons, &order, &MessageDialogResult::Cancel, Some(1)), 1, "closed is Keep mine");
        // the question about unsaved text: Save, Discard, Cancel
        let buttons = labels(&["Save", "Discard", "Cancel"]);
        let order = display_order(3, Some(0));
        assert_eq!(order, vec![0, 1, 2]);
        assert_eq!(pressed(&buttons, &order, &MessageDialogResult::Custom("Discard".into()), Some(2)), 1);
        assert_eq!(pressed(&buttons, &order, &MessageDialogResult::Cancel, Some(2)), 2);
        assert_eq!(pressed(&labels(&["OK"]), &display_order(1, None), &MessageDialogResult::Cancel, None), 0);
    }

    #[test]
    fn a_save_result_names_its_status_for_the_interface() {
        let saved = SaveResult::Saved { file_path: "/n/a.podlite".into(), generation: 2, version: 3, watching: true };
        assert_eq!(
            serde_json::to_value(&saved).unwrap(),
            serde_json::json!({ "status": "saved", "filePath": "/n/a.podlite", "generation": 2, "version": 3, "watching": true })
        );
        assert_eq!(serde_json::to_value(SaveResult::Stale).unwrap(), serde_json::json!({ "status": "stale" }));
        assert_eq!(serde_json::to_value(SaveResult::Canceled).unwrap(), serde_json::json!({ "status": "canceled" }));
    }

    // a path of the system the shell runs on: a POSIX address has no path on Windows (no drive)
    #[cfg(not(windows))]
    #[test]
    fn a_file_address_opens_its_path() {
        assert_eq!(target_of("file:///notes/a%20b.podlite"), Some(Target::File("/notes/a b.podlite".into())));
        assert_eq!(target_of("file:///notes/a b.podlite"), Some(Target::File("/notes/a b.podlite".into())));
        assert_eq!(target_of("file:/etc/hosts"), Some(Target::File("/etc/hosts".into())));
        assert_eq!(target_of("file:///n/100%25.podlite"), Some(Target::File("/n/100%.podlite".into())));
        // decoded once: %2520 is a literal %20 in the name
        assert_eq!(target_of("file:///n/a%2520b.podlite"), Some(Target::File("/n/a%20b.podlite".into())));
        assert_eq!(target_of("file://server/share/a.podlite"), None);
    }

    #[test]
    fn anything_else_goes_to_the_browser_and_an_unresolved_link_nowhere() {
        assert_eq!(target_of("file:~/x.podlite"), None);
        assert_eq!(target_of("file:b.podlite"), None);
        assert_eq!(
            target_of("https://podlite.org/spec#lists"),
            Some(Target::Web("https://podlite.org/spec#lists".into()))
        );
        assert_eq!(target_of("mailto:a@b.c"), Some(Target::Web("mailto:a@b.c".into())));
    }

    #[cfg(windows)]
    #[test]
    fn a_windows_address_opens_its_path() {
        assert_eq!(target_of("file://C:\\notes\\a b.podlite"), Some(Target::File("C:\\notes\\a b.podlite".into())));
        assert_eq!(target_of("file:///C:/notes/a%20b.podlite"), Some(Target::File("C:\\notes\\a b.podlite".into())));
        assert_eq!(target_of("file:///C:/n/a%2520b.podlite"), Some(Target::File("C:\\n\\a%20b.podlite".into())));
        assert_eq!(
            target_of("file://server/share/a%20b.podlite"),
            Some(Target::File(r"\\server\share\a b.podlite".into()))
        );
        // the server's own name, not its punycode
        assert_eq!(target_of("file://xn--mller-kva/share/a"), Some(Target::File("\\\\m\u{fc}ller\\share\\a".into())));
        assert_eq!(target_of("file:///notes/a.podlite"), None);
    }

    // the document's folder after a save is canonical (\\?\C:\…); the window takes the prefix off and writes the
    // address, and the shell opens the same folder
    #[cfg(windows)]
    #[test]
    fn the_address_of_a_saved_documents_folder_opens_that_folder() {
        let dir = tempfile::tempdir().unwrap();
        let canonical = std::fs::canonicalize(dir.path()).unwrap();
        let plain = canonical.to_string_lossy().strip_prefix(r"\\?\").unwrap().to_string();
        let url = Url::from_file_path(&plain).unwrap();
        assert_eq!(target_of(url.as_str()), Some(Target::File(PathBuf::from(&plain))));
    }

    #[test]
    fn the_window_keeps_to_its_own_page() {
        let dev: Url = "http://localhost:1420".parse().unwrap();
        let own = |s: &str, dev_url: Option<&Url>| is_own_page(&s.parse().unwrap(), dev_url);
        assert!(own("tauri://localhost/index.html", None));
        assert!(own("tauri://localhost/index.html#part", None));
        assert!(own("http://tauri.localhost/index.html", None));
        assert!(own("https://tauri.localhost/", None));
        assert!(own("http://localhost:1420/#x", Some(&dev)));
        assert!(!own("http://localhost:1420/", None));
        assert!(!own("http://localhost:8080/", Some(&dev)));
        assert!(!own("https://podlite.org/", Some(&dev)));
        assert!(!own("file:///etc/hosts", None));
        // the same origin with another page, or another host of the app's scheme, is not the app's page
        assert!(!own("tauri://elsewhere/index.html", None));
        assert!(!own("tauri://localhost/other.html", None));
        assert!(!own("https://tauri.localhost/not-the-app.html", None));
        assert!(!own("http://localhost:1420/other-route", Some(&dev)));
        assert!(!own("tauri://localhost/index.html?x=1", None));
        assert!(own("tauri://localhost", None));
    }

    #[test]
    fn a_file_that_cannot_be_read_gives_nothing() {
        assert_eq!(read_media_as_data_url("/no/such/file.png".into()), None);
    }
}
