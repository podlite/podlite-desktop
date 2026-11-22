// Windows: every window of the app holds the one app menu (muda attaches the same HMENU with SetMenu), and a window that
// is destroyed with a menu still set destroys that menu with it, so the other windows are left with none (measured in the
// Windows VM, plan D-86: after one window closed, every other window's menu bar answered GetMenuItemCount = -1). A window
// lets go of the menu before it goes.
use std::ffi::c_void;

#[link(name = "user32")]
extern "system" {
    fn SetMenu(hwnd: *mut c_void, menu: *mut c_void) -> i32;
}

// on the thread that owns the window
pub fn detach(window: &tauri::WebviewWindow) {
    if let Ok(hwnd) = window.hwnd() {
        // SAFETY: a live window handle of this thread; a null menu only takes the menu off the window
        unsafe { SetMenu(hwnd.0 as _, std::ptr::null_mut()) };
    }
}
