// Windows: whether the keyboard of this thread sits on the window's own frame (and not on the page inside it); asked on
// the thread that owns the window
use std::ffi::c_void;

#[link(name = "user32")]
extern "system" {
    fn GetFocus() -> *mut c_void;
}

pub fn on_frame(window: &tauri::WebviewWindow) -> bool {
    // SAFETY: GetFocus only reads the calling thread's focus
    window.hwnd().is_ok_and(|hwnd| unsafe { GetFocus() } == hwnd.0 as *mut c_void)
}
