// A picture on the clipboard, read by the shell for a paste on Linux (plan D-87, R4; the owner's choice «Б», 27.11):
// WebKitGTK gives the page an empty paste event for a picture, so the page asks the shell when a paste a person made
// in the editor came empty (app/renderer/native-paste.ts). GTK reads the clipboard on its own thread; the answer is a
// PNG as a data address, or nothing when the clipboard holds no picture. Elsewhere the page gets the picture itself.
#[tauri::command]
pub(crate) async fn read_clipboard_image(app: tauri::AppHandle) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        use base64::Engine;
        let (tx, rx) = std::sync::mpsc::channel::<Option<Vec<u8>>>();
        app.run_on_main_thread(move || {
            gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).request_image(move |_, image| {
                let _ = tx.send(image.and_then(|picture| picture.save_to_bufferv("png", &[]).ok()));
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
