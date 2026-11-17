// The shell of stage 4: one window with the interface, the commands the interface asks for at start, and a
// menu with the standard Edit items and the two preview switches. Files, dialogs, windows and export come
// with stage 5.
use base64::Engine;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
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

#[tauri::command]
fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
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

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let app_menu = Submenu::with_items(app, "podlite", true, &[&PredefinedMenuItem::quit(app, None)?])?;
    // without these items the macOS web view gets no Cmd+C and Cmd+V
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &MenuItem::with_id(app, "view-preview-toggle", "Toggle Preview", true, Some("CmdOrCtrl+\\"))?,
            &MenuItem::with_id(app, "view-halfpreview-toggle", "Toggle Half Preview", true, Some("CmdOrCtrl+."))?,
        ],
    )?;
    Menu::with_items(app, &[&app_menu, &edit, &view])
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .menu(|app| build_menu(app))
        // a menu item tells the window the event the interface listens to under the same name
        .on_menu_event(|app, event| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.emit(event.id().as_ref(), serde_json::json!({}));
            }
        })
        .invoke_handler(tauri::generate_handler![home_dir, cwd, set_title, open_url, read_media_as_data_url])
        .run(tauri::generate_context!())
        .expect("error while running the Podlite shell");
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn a_file_that_cannot_be_read_gives_nothing() {
        assert_eq!(read_media_as_data_url("/no/such/file.png".into()), None);
    }
}
