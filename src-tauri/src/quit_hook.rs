// A quit macOS asks for — Quit in the Dock, logging out, an AppleScript quit — goes through the quit protocol too.
// The window library does not ask the app before it quits (tao 0.37.2 has no applicationShouldTerminate:, measured in
// the macOS VM: the system's Quit ends the app without an exit request), so the question is added to its app
// delegate here, as Axona does (axona-desktop quit_hook.rs).
use tauri::AppHandle;

#[cfg(target_os = "macos")]
mod mac {
    use crate::windows::{log, Shell};
    use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
    use objc2::{class, msg_send, sel};
    use std::sync::{Arc, OnceLock};
    use tauri::{AppHandle, Manager};

    static APP: OnceLock<AppHandle> = OnceLock::new();

    // answers to applicationShouldTerminate:
    const TERMINATE_NOW: usize = 1;
    const TERMINATE_LATER: usize = 2;

    extern "C-unwind" fn should_terminate(_this: &AnyObject, _cmd: Sel, _sender: *mut AnyObject) -> usize {
        let Some(app) = APP.get() else { return TERMINATE_NOW };
        let shell = Arc::clone(&app.state::<Arc<Shell>>());
        if shell.system_quit(app) {
            TERMINATE_LATER
        } else {
            TERMINATE_NOW
        }
    }

    pub fn install(app: &AppHandle) {
        let _ = APP.set(app.clone());
        // SAFETY: called on the main thread during setup; the delegate is the live object the window library set, and
        // the method has the signature AppKit calls it with (an unsigned reply, self, the selector, the sender)
        unsafe {
            let ns_app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            let delegate: *mut AnyObject = msg_send![ns_app, delegate];
            if delegate.is_null() {
                return log("no app delegate: a quit macOS asks for does not wait for the windows");
            }
            let class = objc2::ffi::object_getClass(delegate) as *mut AnyClass;
            let imp: Imp =
                std::mem::transmute(should_terminate as extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> usize);
            let added = objc2::ffi::class_addMethod(class, sel!(applicationShouldTerminate:), imp, c"Q@:@".as_ptr());
            if !added.as_bool() {
                log("the app delegate answers applicationShouldTerminate: already; a quit macOS asks for is not held");
            }
        }
    }

    pub fn reply(app: &AppHandle, quit: bool) {
        let sent = app.run_on_main_thread(move || {
            // SAFETY: on the main thread, after applicationShouldTerminate: answered later, as AppKit requires
            unsafe {
                let ns_app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
                let _: () = msg_send![ns_app, replyToApplicationShouldTerminate: Bool::new(quit)];
            }
        });
        if let Err(e) = sent {
            log(format!("no answer to macOS's quit: {e}"));
        }
    }
}

pub fn install(_app: &AppHandle) {
    #[cfg(target_os = "macos")]
    mac::install(_app);
}

// macOS gets its one answer to the quit it asked for
pub fn reply(_app: &AppHandle, _quit: bool) {
    #[cfg(target_os = "macos")]
    mac::reply(_app, _quit);
}
