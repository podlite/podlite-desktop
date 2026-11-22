// The Tauri side of the PDF export (plan D-84): the print window, the page's ready anchor, and the engines — WKWebView
// through NSPrintOperation on macOS, WebView2 PrintToPdf on Windows, WebKitGTK PrintOperation on Linux — each with an
// explicit A4 page and the engine's own end signal. The engine is called on the window's thread (with_webview) and no
// lock of the export record is held across the call; the worker waits on its own thread (export_pdf.rs). The window is
// made outside the registry of document windows: it is not in the session, the menu's target or the quit question.
// Windows and Linux are checked live with D-86 and D-87.
use crate::export_pdf::{self, Exports, JobCell, Printer};
use crate::windows::log;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

const PRINT_READY: &str = "__print_ready__";
// fonts, pictures and two frames, then the anchor in the address: the shell does not see the page's title
const PRINT_READY_SCRIPT: &str = r#"
window.addEventListener('load', async () => {
  try { await document.fonts.ready } catch (e) {}
  await Promise.all([...document.images].map(i => i.complete ? null : new Promise(r => { i.onload = i.onerror = r })))
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
  location.hash = '__print_ready__'
})
"#;

// The print page: the export HTML with backgrounds printed; a control build whitens the code's background.
pub fn page(html: &str) -> String {
    let fault = if cfg!(feature = "red-pdf-white-code") { "pre, code { background: #fff !important; }" } else { "" };
    format!(
        "<meta charset=\"utf-8\"><style>* {{ -webkit-print-color-adjust: exact; print-color-adjust: exact; }} {fault}</style>{html}"
    )
}

pub struct TauriPrinter {
    app: AppHandle,
    exports: Arc<Exports>,
    // a window's Destroyed, heard by its own event handler
    gone: Mutex<HashMap<String, mpsc::Receiver<()>>>,
}

impl TauriPrinter {
    pub fn new(app: AppHandle, exports: Arc<Exports>) -> Arc<Self> {
        Arc::new(TauriPrinter { app, exports, gone: Mutex::new(HashMap::new()) })
    }

    fn label(job: &JobCell) -> String {
        job.lock().unwrap().label.clone()
    }
}

impl Printer for Arc<TauriPrinter> {
    fn open(&self, job: &JobCell, page: &Path) -> Result<(), String> {
        let label = TauriPrinter::label(job);
        let url = tauri::Url::from_file_path(page).map_err(|_| "no address for the print page".to_string())?;
        let mut builder = WebviewWindowBuilder::new(&self.app, &label, WebviewUrl::External(url))
            .title("Export")
            .inner_size(800.0, 1000.0)
            .initialization_script(PRINT_READY_SCRIPT);
        // Shown off screen, never taking the keys: picked by the measurement of plan D-84 (Р3, 20.11.2026) — a hidden
        // window never got ready (no frames run in it), a visible one took the typed text. The other two kinds stay
        // as builds for that measurement; a control build that takes the focus needs a window that can have it.
        if cfg!(feature = "print-hidden") {
            builder = builder.visible(false);
        } else if !cfg!(feature = "print-visible") && !cfg!(feature = "red-print-steal") {
            builder = builder.focused(false).focusable(false).position(-20000.0, -20000.0);
        }
        let window = builder.build().map_err(|e| format!("no print window: {e}"))?;
        // the print window gets the app menu too; it lets go of it at once, or its end would take every window's menu
        // (win_menu.rs). On the window's thread: this one is not it.
        #[cfg(windows)]
        {
            let w = window.clone();
            let _ = window.run_on_main_thread(move || crate::win_menu::detach(&w));
        }
        let (tx, rx) = mpsc::channel();
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::Destroyed) {
                let _ = tx.send(());
            }
        });
        self.gone.lock().unwrap().insert(label, rx);
        Ok(())
    }

    fn ready(&self, job: &JobCell) -> bool {
        if cfg!(feature = "red-pdf-noready") {
            return true;
        }
        let label = TauriPrinter::label(job);
        self.app
            .get_webview_window(&label)
            .and_then(|w| w.url().ok())
            .is_some_and(|url| url.fragment() == Some(PRINT_READY))
    }

    fn print(&self, job: &JobCell, out: &Path) -> Result<(), String> {
        let label = TauriPrinter::label(job);
        let window = self.app.get_webview_window(&label).ok_or("the print window is gone")?;
        let id = job.lock().unwrap().id;
        if cfg!(feature = "red-pdf-noready") {
            // the control build prints without the page's word; when the page does get ready, the log says it, so
            // the order of the two lines shows the fault
            let app = self.app.clone();
            let label = label.clone();
            std::thread::spawn(move || {
                for _ in 0..120 {
                    let ready = app
                        .get_webview_window(&label)
                        .and_then(|w| w.url().ok())
                        .is_some_and(|url| url.fragment() == Some(PRINT_READY));
                    if ready {
                        log(format!("export {id}: ready"));
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(250));
                }
            });
        }
        let job = Arc::clone(job);
        let out = out.to_path_buf();
        let printer = Arc::clone(self);
        let focus = window.clone();
        window
            .with_webview(move |webview| {
                if !export_pdf::reserve(&job) {
                    return;
                }
                log(format!("export {id}: printing"));
                if cfg!(feature = "red-print-steal") {
                    let _ = focus.set_focus();
                }
                let signal = Arc::clone(&job);
                let done = move |result: Result<(), String>| {
                    log(format!("export {id}: engine {}", if result.is_ok() { "done" } else { "failed" }));
                    export_pdf::engine_done(&signal, result, |job| {
                        // a late callback of an export given up finishes its cleanup, away from the window's thread
                        // (closing the window waits for its Destroyed)
                        let job = Arc::clone(job);
                        std::thread::spawn(move || printer.exports.cleanup(&printer, &job));
                    });
                };
                let started = native_print(webview, &out, cfg!(feature = "red-pdf-letter"), done);
                export_pdf::started(&job, started);
            })
            .map_err(|e| e.to_string())
    }

    fn close(&self, job: &JobCell) -> bool {
        let label = TauriPrinter::label(job);
        let gone = self.gone.lock().unwrap().remove(&label);
        let Some(window) = self.app.get_webview_window(&label) else { return true };
        if window.destroy().is_err() {
            return false;
        }
        gone.is_some_and(|rx| rx.recv_timeout(Duration::from_secs(10)).is_ok())
    }
}

#[cfg(target_os = "macos")]
type Done = Box<dyn FnOnce(Result<(), String>) + Send>;

#[cfg(target_os = "macos")]
mod mac {
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool, NSObject, NSObjectProtocol};
    use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass, MainThreadMarker};
    use std::ffi::c_void;
    use std::sync::Mutex;

    pub struct Ivars {
        pub done: Mutex<Option<super::Done>>,
    }

    define_class!(
        // SAFETY: NSObject has no subclassing requirements, and the class does not implement Drop
        #[unsafe(super(NSObject))]
        #[name = "PodliteExportPrintDelegate"]
        #[ivars = Ivars]
        pub struct PrintDelegate;

        impl PrintDelegate {
            // the end of the print operation: the outcome once, then the object goes when the current pool drains
            #[unsafe(method(printOperationDidRun:success:contextInfo:))]
            fn did_run(&self, _operation: *mut AnyObject, success: Bool, _context: *mut c_void) {
                crate::windows::log(format!(
                    "export: the print operation ended on the {} thread",
                    if MainThreadMarker::new().is_some() { "main" } else { "other" }
                ));
                if let Some(done) = self.ivars().done.lock().unwrap().take() {
                    done(if success.as_bool() { Ok(()) } else { Err("the print operation reported no success".into()) });
                }
                // SAFETY: the reference given away by into_raw at the start of the operation, taken back once
                let held = unsafe { Retained::from_raw(self as *const Self as *mut Self) };
                if let Some(held) = held {
                    let _ = Retained::autorelease_ptr(held);
                }
            }
        }

        unsafe impl NSObjectProtocol for PrintDelegate {}
    );

    impl PrintDelegate {
        pub fn new(done: super::Done) -> Retained<Self> {
            let this = Self::alloc().set_ivars(Ivars { done: Mutex::new(Some(done)) });
            // SAFETY: NSObject's init on a freshly allocated object
            unsafe { msg_send![super(this), init] }
        }
    }
}

// WKWebView: NSPrintOperation into a file, A4 (595.28 × 841.89 pt), margins 36 pt, no panels, run modally for the
// webview's window as wry does (a synchronous runOperation with a hand-set view frame paged without end, D-72); the
// delegate's didRun is the outcome. The delegate holds one reference of its own until it is called; an operation that
// never calls back keeps it for the life of the process.
#[cfg(target_os = "macos")]
fn native_print(
    webview: tauri::webview::PlatformWebview,
    out: &Path,
    letter: bool,
    done: impl FnOnce(Result<(), String>) + Send + 'static,
) -> Result<(), String> {
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, ProtocolObject};
    use objc2::sel;
    use objc2_app_kit::{NSPrintInfo, NSPrintJobSavingURL, NSPrintSaveJob};
    use objc2_foundation::{NSCopying, NSSize, NSString, NSURL};
    use objc2_web_kit::WKWebView;
    // SAFETY: the webview of a Tauri window on macOS is a WKWebView, alive while with_webview runs this
    unsafe {
        let wk: &WKWebView = &*(webview.inner() as *const WKWebView);
        let info: Retained<NSPrintInfo> = NSPrintInfo::sharedPrintInfo().copy();
        info.setPaperSize(if letter { NSSize::new(612.0, 792.0) } else { NSSize::new(595.28, 841.89) });
        info.setTopMargin(36.0);
        info.setBottomMargin(36.0);
        info.setLeftMargin(36.0);
        info.setRightMargin(36.0);
        info.setJobDisposition(NSPrintSaveJob);
        let url = NSURL::fileURLWithPath(&NSString::from_str(&out.to_string_lossy()));
        let key: &ProtocolObject<dyn NSCopying> = ProtocolObject::from_ref(NSPrintJobSavingURL);
        info.dictionary().setObject_forKey(&*(Retained::as_ptr(&url) as *const AnyObject), key);
        let operation = wk.printOperationWithPrintInfo(&info);
        operation.setShowsPrintPanel(false);
        operation.setShowsProgressPanel(false);
        let Some(window) = wk.window() else { return Err("the print webview has no window".into()) };
        let delegate = mac::PrintDelegate::new(Box::new(done));
        let delegate = Retained::into_raw(delegate);
        operation.runOperationModalForWindow_delegate_didRunSelector_contextInfo(
            &window,
            Some(&*(delegate as *const AnyObject)),
            Some(sel!(printOperationDidRun:success:contextInfo:)),
            std::ptr::null_mut(),
        );
    }
    Ok(())
}

// WebView2: PrintToPdf of the window's CoreWebView2 with explicit A4 settings in inches (margins 0.5, backgrounds, no
// header and footer); the completion handler's HRESULT and its success are the outcome, each looked at.
#[cfg(target_os = "windows")]
fn native_print(
    webview: tauri::webview::PlatformWebview,
    out: &Path,
    letter: bool,
    done: impl FnOnce(Result<(), String>) + Send + 'static,
) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment6, ICoreWebView2_7, COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT,
    };
    use webview2_com::PrintToPdfCompletedHandler;
    use windows::core::{Interface, HSTRING};
    let e = |e: windows::core::Error| e.to_string();
    let done = Mutex::new(Some(done));
    // SAFETY: COM calls on the webview's own thread, inside with_webview
    unsafe {
        let core = webview.controller().CoreWebView2().map_err(e)?;
        let core7: ICoreWebView2_7 = core.cast().map_err(e)?;
        let env6: ICoreWebView2Environment6 = webview.environment().cast().map_err(e)?;
        let settings = env6.CreatePrintSettings().map_err(e)?;
        let (width, height) = if letter { (8.5, 11.0) } else { (8.27, 11.69) };
        settings.SetOrientation(COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT).map_err(e)?;
        settings.SetPageWidth(width).map_err(e)?;
        settings.SetPageHeight(height).map_err(e)?;
        settings.SetMarginTop(0.5).map_err(e)?;
        settings.SetMarginBottom(0.5).map_err(e)?;
        settings.SetMarginLeft(0.5).map_err(e)?;
        settings.SetMarginRight(0.5).map_err(e)?;
        settings.SetShouldPrintBackgrounds(true).map_err(e)?;
        settings.SetShouldPrintHeaderAndFooter(false).map_err(e)?;
        let handler = PrintToPdfCompletedHandler::create(Box::new(move |result, ok| {
            if let Some(done) = done.lock().unwrap().take() {
                done(match result {
                    Ok(()) if ok => Ok(()),
                    Ok(()) => Err("PrintToPdf reported no success".into()),
                    Err(err) => Err(err.to_string()),
                });
            }
            Ok(())
        }));
        core7.PrintToPdf(&HSTRING::from(out.as_os_str()), &settings, &handler).map_err(e)?;
    }
    Ok(())
}

// WebKitGTK: a PrintOperation to the "Print to File" printer with an explicit A4 page setup (margins 12.7 mm) and no
// dialog; failed comes before finished, so the outcome is given once, at finished.
#[cfg(target_os = "linux")]
fn native_print(
    webview: tauri::webview::PlatformWebview,
    out: &Path,
    letter: bool,
    done: impl FnOnce(Result<(), String>) + Send + 'static,
) -> Result<(), String> {
    use std::cell::RefCell;
    use std::rc::Rc;
    use webkit2gtk::{PrintOperation, PrintOperationExt};
    let operation = PrintOperation::new(&webview.inner());
    let settings = gtk::PrintSettings::new();
    settings.set_printer("Print to File");
    let uri = gtk::glib::filename_to_uri(out, None).map_err(|e| e.to_string())?;
    settings.set(gtk::PRINT_SETTINGS_OUTPUT_URI, Some(uri.as_str()));
    settings.set(gtk::PRINT_SETTINGS_OUTPUT_FILE_FORMAT, Some("pdf"));
    let setup = gtk::PageSetup::new();
    setup.set_paper_size(&gtk::PaperSize::new(Some(if letter { "na_letter" } else { "iso_a4" })));
    setup.set_top_margin(12.7, gtk::Unit::Mm);
    setup.set_bottom_margin(12.7, gtk::Unit::Mm);
    setup.set_left_margin(12.7, gtk::Unit::Mm);
    setup.set_right_margin(12.7, gtk::Unit::Mm);
    operation.set_print_settings(&settings);
    operation.set_page_setup(&setup);
    let failure: Rc<RefCell<Option<String>>> = Rc::new(RefCell::new(None));
    let seen = failure.clone();
    operation.connect_failed(move |_, err| {
        *seen.borrow_mut() = Some(err.to_string());
    });
    // the operation keeps itself alive until it has finished
    let keep = RefCell::new(Some(operation.clone()));
    let done = RefCell::new(Some(done));
    operation.connect_finished(move |_| {
        if let Some(done) = done.borrow_mut().take() {
            done(match failure.borrow_mut().take() {
                Some(err) => Err(err),
                None => Ok(()),
            });
        }
        keep.borrow_mut().take();
    });
    operation.print();
    Ok(())
}
