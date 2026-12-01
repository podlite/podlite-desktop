// A picture on the clipboard, read by the shell for a paste on Linux (plan D-87, R4; the owner's choice «Б», 27.11):
// WebKitGTK gives the page an empty paste event for a picture, so the page asks the shell when a paste a person made
// in the editor came empty (app/renderer/native-paste.ts). GTK reads the clipboard on its own thread; the answer is a
// PNG as a data address, or nothing when the clipboard holds no picture. Elsewhere the page gets the picture itself.
// a picture larger than this, uncompressed, is not read (a 4K screenshot is about 33 MiB); used on Linux only
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const PICTURE_LIMIT: u64 = 256 * 1024 * 1024;

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn picture_fits(width: i32, height: i32) -> bool {
    width > 0 && height > 0 && (width as u64) * (height as u64) * 4 <= PICTURE_LIMIT
}

#[tauri::command]
pub(crate) async fn read_clipboard_image(app: tauri::AppHandle) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        use base64::Engine;
        let (tx, rx) = std::sync::mpsc::channel::<Option<Vec<u8>>>();
        app.run_on_main_thread(move || {
            gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).request_image(move |_, image| {
                let png = image
                    .filter(|picture| picture_fits(picture.width(), picture.height()))
                    .and_then(|picture| picture.save_to_bufferv("png", &[]).ok());
                let _ = tx.send(png);
            });
        })
        .ok()?;
        // a clipboard owner that never answers is no picture
        let png = tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(std::time::Duration::from_secs(3)))
            .await
            .ok()?
            .ok()??;
        Some(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png)))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picture_up_to_the_limit_fits_and_one_beyond_or_empty_does_not() {
        assert!(picture_fits(3840, 2160));
        assert!(picture_fits(8192, 8192)); // exactly 256 MiB
        assert!(!picture_fits(8192, 8193));
        assert!(!picture_fits(0, 10));
        assert!(!picture_fits(10, -1));
    }
}
