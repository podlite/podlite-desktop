// Files from the system (plan D-82): the command line of the first and of a second launch, and macOS's Opened, apart
// from Tauri's windows so it is tested without a window system. A request — some paths, or an activation (a second
// launch with none) — goes into the receiver. Until the windows of the session are made (Ready) the receiver keeps
// what comes; the start takes it once; after that each request is carried out on the main thread, but not while a
// quit attempt runs (it waits, and goes on if the quit stops).
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq)]
pub enum Request {
    Paths(Vec<PathBuf>),
    // a second launch with no document: the app comes to the front
    Activate,
}

// The documents named on a command line: the program's own name and switches are left out (a first switch was once
// taken for a document, D-72 on Windows), after «--» every word is a path; a relative path is the one of the launch
// that named it, from its own folder.
pub fn paths_from_args(args: &[String], cwd: &Path) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let mut words_only = false;
    for arg in args.iter().skip(1) {
        if !words_only && arg == "--" {
            words_only = true;
            continue;
        }
        if !words_only && arg.starts_with('-') {
            continue;
        }
        let path = Path::new(arg);
        paths.push(if path.is_absolute() { path.to_path_buf() } else { cwd.join(path) });
    }
    paths
}

// a file:// address from macOS's Opened as a path (spaces and %-escapes undone); any other address is not a file
// (Opened is macOS's: elsewhere only its test uses it)
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn path_from_url(url: &tauri::Url) -> Option<PathBuf> {
    if url.scheme() != "file" {
        return None;
    }
    url.to_file_path().ok()
}

// a request from a launch: its paths, or an activation when it names none
pub fn request_of(args: &[String], cwd: &Path) -> Request {
    let paths = paths_from_args(args, cwd);
    if paths.is_empty() {
        Request::Activate
    } else {
        Request::Paths(paths)
    }
}

#[derive(Debug, Default)]
pub struct Receiver {
    ready: bool,
    // the app quits: what comes is dropped, and the drop counted, until the quit is undone
    closed: bool,
    pending: Vec<Request>,
}

#[derive(Debug, PartialEq)]
pub enum Pushed {
    // carry it out now: wake the main thread
    Now,
    // it waits: for the start, or for a quit attempt to end
    Later,
    // the app quits
    Dropped,
}

impl Receiver {
    // a request comes in
    pub fn push(&mut self, request: Request) -> Pushed {
        if self.closed {
            return Pushed::Dropped;
        }
        self.pending.push(request);
        if self.ready {
            Pushed::Now
        } else {
            Pushed::Later
        }
    }

    // The quit goes: in one step what waits is dropped and counted, and what comes after is dropped too.
    pub fn close_for_quit(&mut self) -> usize {
        self.closed = true;
        std::mem::take(&mut self.pending).len()
    }

    // the quit was undone after it went (an update that failed): requests are taken again
    pub fn reopen(&mut self) {
        self.closed = false;
    }

    // The start takes what came before it, once, and from then on requests are carried out as they come.
    pub fn take_startup(&mut self) -> Vec<Request> {
        self.ready = true;
        std::mem::take(&mut self.pending)
    }

    // what is to be carried out now: nothing before the start, nothing while a quit attempt runs (it waits for the end)
    pub fn drain(&mut self, quit_running: bool) -> Vec<Request> {
        if !self.ready || quit_running {
            return Vec::new();
        }
        std::mem::take(&mut self.pending)
    }

    #[cfg(test)]
    pub fn waiting(&self) -> usize {
        self.pending.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(words: &[&str]) -> Vec<String> {
        words.iter().map(|w| w.to_string()).collect()
    }

    #[test]
    fn every_document_on_the_command_line_from_the_folder_of_its_launch() {
        let cwd = Path::new("/B");
        let got = paths_from_args(&args(&["podlite", "--flag", "one.podlite", "/abs/two.md", "-psn_0_1"]), cwd);
        assert_eq!(got, [PathBuf::from("/B/one.podlite"), PathBuf::from("/abs/two.md")]);
        let got = paths_from_args(&args(&["podlite", "--", "-dash.podlite", "x.md"]), cwd);
        assert_eq!(got, [PathBuf::from("/B/-dash.podlite"), PathBuf::from("/B/x.md")], "after -- every word is a path");
        assert_eq!(paths_from_args(&args(&["podlite"]), cwd), Vec::<PathBuf>::new());
        assert_eq!(request_of(&args(&["podlite", "--remote-debugging-port=9222"]), cwd), Request::Activate);
        assert_eq!(
            request_of(&args(&["podlite", "a b.podlite"]), cwd),
            Request::Paths(vec![PathBuf::from("/B/a b.podlite")])
        );
    }

    // a path of the system the test runs on: an address without a drive has no path on Windows
    #[test]
    fn a_file_address_is_a_path_with_its_escapes_undone() {
        #[cfg(not(windows))]
        let (address, path) = ("file:///Users/a/My%20Notes/100%25.podlite", "/Users/a/My Notes/100%.podlite");
        #[cfg(windows)]
        let (address, path) = ("file:///C:/Users/a/My%20Notes/100%25.podlite", "C:\\Users\\a\\My Notes\\100%.podlite");
        assert_eq!(path_from_url(&tauri::Url::parse(address).unwrap()), Some(PathBuf::from(path)));
        assert_eq!(path_from_url(&tauri::Url::parse("https://podlite.org/x.podlite").unwrap()), None);
    }

    #[test]
    fn what_comes_before_the_start_is_taken_by_it_once_and_what_comes_after_is_carried_out() {
        let mut r = Receiver::default();
        let a = Request::Paths(vec![PathBuf::from("/a.podlite")]);
        let b = Request::Paths(vec![PathBuf::from("/b.md")]);
        assert_eq!(r.push(a.clone()), Pushed::Later, "before the start nobody is woken");
        assert_eq!(r.drain(false), Vec::<Request>::new(), "and nothing is carried out");
        assert_eq!(r.take_startup(), [a]);
        assert_eq!(r.take_startup(), Vec::<Request>::new(), "once");
        assert_eq!(r.push(b.clone()), Pushed::Now, "after the start the main thread is woken");
        assert_eq!(r.drain(false), [b]);
    }

    #[test]
    fn a_request_during_a_quit_waits_and_is_carried_out_once_the_quit_stops() {
        let mut r = Receiver::default();
        r.take_startup();
        let a = Request::Paths(vec![PathBuf::from("/a.podlite")]);
        r.push(a.clone());
        assert_eq!(r.drain(true), Vec::<Request>::new(), "a quit runs: it waits");
        assert_eq!(r.waiting(), 1);
        assert_eq!(r.drain(false), [a], "the quit stopped: once");
        assert_eq!(r.drain(false), Vec::<Request>::new());
    }

    #[test]
    fn once_the_quit_goes_what_waits_and_what_comes_is_dropped_and_counted() {
        let mut r = Receiver::default();
        r.take_startup();
        r.push(Request::Activate);
        r.push(Request::Paths(vec![PathBuf::from("/a.podlite")]));
        assert_eq!(r.close_for_quit(), 2);
        assert_eq!(r.push(Request::Activate), Pushed::Dropped);
        assert_eq!(r.drain(false), Vec::<Request>::new());
        r.reopen();
        assert_eq!(r.push(Request::Activate), Pushed::Now, "the quit undone: requests are taken again");
    }
}
