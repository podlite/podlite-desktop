// Files dropped on a window, on Linux (plan D-87, R4): WebKitGTK gives a page no files from a drop (WebKit bug 323277),
// so there the shell keeps Tauri's native drop handler and tells the window the dropped paths and the point of release;
// the page reads them and hands them to the editor as a drop of its own. Elsewhere the page takes drops itself and the
// native handler stays off: on macOS it swallowed a drag of text inside the editor (D-83); on Linux it does not
// (measured 26.11, probes/d87/drop-native.sh).
use serde::Serialize;
use std::path::PathBuf;

pub(crate) fn native_drop_handler() -> bool {
    cfg!(target_os = "linux")
}

// the point is the handler's, in the page's CSS pixels at any scale (measured 26.11 at GDK_SCALE 1 and 2)
#[derive(Serialize, Clone, Debug, PartialEq)]
pub(crate) struct Dropped {
    pub paths: Vec<String>,
    pub x: f64,
    pub y: f64,
}

// what the window hears of a drop: regular files by absolute path, in the order dropped; nothing while it shows a dialog
pub(crate) fn dropped(paths: &[PathBuf], x: f64, y: f64, has_dialog: bool) -> Option<Dropped> {
    if has_dialog {
        return None;
    }
    let paths: Vec<String> =
        paths.iter().filter(|p| p.is_absolute() && p.is_file()).filter_map(|p| p.to_str().map(String::from)).collect();
    (!paths.is_empty()).then_some(Dropped { paths, x, y })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_native_handler_is_on_for_linux_only() {
        assert_eq!(native_drop_handler(), cfg!(target_os = "linux"));
    }

    #[test]
    fn only_regular_files_by_absolute_path_reach_the_window_in_their_order() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.png");
        let b = dir.path().join("b.txt");
        std::fs::write(&a, b"a").unwrap();
        std::fs::write(&b, b"b").unwrap();
        let folder = dir.path().join("folder");
        std::fs::create_dir(&folder).unwrap();
        let gone = dir.path().join("gone.png");
        // a relative path to a file that is there (tests run in the package's folder) is left out all the same
        let got = dropped(&[b.clone(), folder, PathBuf::from("Cargo.toml"), gone, a.clone()], 12.0, 34.5, false);
        assert_eq!(
            got,
            Some(Dropped { paths: vec![b.to_str().unwrap().into(), a.to_str().unwrap().into()], x: 12.0, y: 34.5 })
        );
    }

    #[test]
    fn nothing_reaches_the_window_while_it_shows_a_dialog_or_when_nothing_is_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.png");
        std::fs::write(&a, b"a").unwrap();
        assert_eq!(dropped(&[a], 1.0, 1.0, true), None);
        assert_eq!(dropped(&[dir.path().to_path_buf()], 1.0, 1.0, false), None);
        assert_eq!(dropped(&[], 1.0, 1.0, false), None);
    }
}
