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
        detach_hwnd(hwnd.0 as _);
    }
}

fn detach_hwnd(hwnd: *mut c_void) {
    // SAFETY: a live window handle of this thread; a null menu only takes the menu off the window
    unsafe { SetMenu(hwnd, std::ptr::null_mut()) };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[link(name = "user32")]
    extern "system" {
        fn CreateWindowExW(
            ex: u32,
            class: *const u16,
            name: *const u16,
            style: u32,
            x: i32,
            y: i32,
            w: i32,
            h: i32,
            parent: *mut c_void,
            menu: *mut c_void,
            instance: *mut c_void,
            param: *mut c_void,
        ) -> *mut c_void;
        fn DestroyWindow(hwnd: *mut c_void) -> i32;
        fn CreateMenu() -> *mut c_void;
        fn AppendMenuW(menu: *mut c_void, flags: u32, id: usize, text: *const u16) -> i32;
        fn GetMenuItemCount(menu: *mut c_void) -> i32;
        fn GetMenu(hwnd: *mut c_void) -> *mut c_void;
        fn IsMenu(menu: *mut c_void) -> i32;
        fn DestroyMenu(menu: *mut c_void) -> i32;
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    // two top-level windows of this thread holding one menu with one item, as muda sets them up
    fn two_windows_one_menu() -> (*mut c_void, *mut c_void, *mut c_void) {
        let class = wide("STATIC");
        let item = wide("File");
        // SAFETY: plain Win32 calls on this thread; every handle is checked before use and released by the test
        unsafe {
            let menu = CreateMenu();
            assert!(!menu.is_null(), "no menu");
            assert_ne!(AppendMenuW(menu, 0, 1, item.as_ptr()), 0, "no menu item");
            let make = || {
                let w = CreateWindowExW(
                    0,
                    class.as_ptr(),
                    class.as_ptr(),
                    0x00CF_0000,
                    0,
                    0,
                    200,
                    100,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                );
                assert!(!w.is_null(), "no window");
                assert_ne!(SetMenu(w, menu), 0, "the menu was not set");
                w
            };
            (make(), make(), menu)
        }
    }

    // the fact the fix stands on: if Windows stops taking the shared menu down with a window, this test says so
    #[test]
    fn a_window_destroyed_with_the_shared_menu_takes_it_from_the_other() {
        let (a, b, menu) = two_windows_one_menu();
        // SAFETY: handles made above on this thread
        unsafe {
            DestroyWindow(a);
            assert_eq!(IsMenu(menu), 0, "the menu outlived the window that held it");
            DestroyWindow(b);
        }
    }

    #[test]
    fn a_window_that_lets_go_first_leaves_the_menu_to_the_other() {
        let (a, b, menu) = two_windows_one_menu();
        detach_hwnd(a);
        // SAFETY: handles made above on this thread
        unsafe {
            DestroyWindow(a);
            assert_eq!(GetMenu(b), menu, "the other window no longer holds the menu");
            assert_eq!(GetMenuItemCount(GetMenu(b)), 1, "the other window lost the menu");
            detach_hwnd(b);
            DestroyWindow(b);
            DestroyMenu(menu);
        }
    }
}
