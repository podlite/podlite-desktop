// Pictures pasted or dropped into a document go into the media/ folder next to it (plan D-83). A new file is written
// beside its place and published there without replacing anything: two windows dropping two pictures of one name, or a
// program taking the name meanwhile, never lose a file; a taken name moves on to name-2, name-3. A dropped picture
// has no path in the page, so whether it already is in media/ is found by its name and bytes.
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

// Puts the temporary file at the target only if nothing is there: the system's own exclusive rename where it has one,
// else a hard link (the temporary goes in either case). A replacing rename is never the way.
fn publish(temp: &Path, target: &Path, system_rename: bool) -> io::Result<()> {
    if system_rename {
        if let Some(result) = exclusive_rename(temp, target) {
            return result;
        }
    }
    let linked = fs::hard_link(temp, target);
    let _ = fs::remove_file(temp);
    linked
}

#[cfg(target_os = "macos")]
fn exclusive_rename(from: &Path, to: &Path) -> Option<io::Result<()>> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let from = CString::new(from.as_os_str().as_bytes()).ok()?;
    let to = CString::new(to.as_os_str().as_bytes()).ok()?;
    // SAFETY: two valid NUL-terminated paths; the call reads them and nothing else
    let rc = unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) };
    if rc == 0 {
        return Some(Ok(()));
    }
    let e = io::Error::last_os_error();
    // a volume without the exclusive rename: the hard link is tried instead
    if matches!(e.raw_os_error(), Some(libc::ENOTSUP) | Some(libc::EINVAL)) {
        return None;
    }
    Some(Err(e))
}

#[cfg(target_os = "linux")]
fn exclusive_rename(from: &Path, to: &Path) -> Option<io::Result<()>> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let from = CString::new(from.as_os_str().as_bytes()).ok()?;
    let to = CString::new(to.as_os_str().as_bytes()).ok()?;
    // SAFETY: two valid NUL-terminated paths relative to the working directory
    let rc =
        unsafe { libc::renameat2(libc::AT_FDCWD, from.as_ptr(), libc::AT_FDCWD, to.as_ptr(), libc::RENAME_NOREPLACE) };
    if rc == 0 {
        return Some(Ok(()));
    }
    let e = io::Error::last_os_error();
    if matches!(e.raw_os_error(), Some(libc::ENOSYS) | Some(libc::EINVAL)) {
        return None;
    }
    Some(Err(e))
}

// Windows: the exclusive move comes with D-86; the hard link stands in until then
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn exclusive_rename(_from: &Path, _to: &Path) -> Option<io::Result<()>> {
    None
}

fn name_with(stem: &str, ext: &str, n: u32) -> String {
    match (n, ext.is_empty()) {
        (1, true) => stem.to_string(),
        (1, false) => format!("{stem}.{ext}"),
        (_, true) => format!("{stem}-{n}"),
        (_, false) => format!("{stem}-{n}.{ext}"),
    }
}

// Writes the bytes into the folder under the name, or name-2, name-3… when it is taken; gives back the name used.
pub fn save_media(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<String> {
    save_media_with(dir, name, bytes, true, &mut |_| {})
}

// before_publish runs once the temporary file is written (a test takes the name there); system_rename false tries the
// hard link only
pub(crate) fn save_media_with(
    dir: &Path,
    name: &str,
    bytes: &[u8],
    system_rename: bool,
    before_publish: &mut dyn FnMut(&Path),
) -> io::Result<String> {
    fs::create_dir_all(dir)?;
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot + 1..]),
        _ => (name, ""),
    };
    let temp = dir.join(format!(".{name}.podlite-{}", std::process::id()));
    let written = (|| {
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()
    })();
    if let Err(e) = written {
        let _ = fs::remove_file(&temp);
        return Err(e);
    }
    for n in 1.. {
        let candidate = name_with(stem, ext, n);
        let target = dir.join(&candidate);
        if target.exists() {
            continue;
        }
        before_publish(&target);
        // the hard link leaves the temporary for the next try: it is made again from the same bytes
        let staged = dir.join(format!(".{candidate}.podlite-{}-{n}", std::process::id()));
        if let Err(e) = fs::hard_link(&temp, &staged).or_else(|_| fs::copy(&temp, &staged).map(|_| ())) {
            let _ = fs::remove_file(&temp);
            return Err(e);
        }
        match publish(&staged, &target, system_rename) {
            Ok(()) => {
                let _ = fs::remove_file(&staged);
                let _ = fs::remove_file(&temp);
                return Ok(candidate);
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                let _ = fs::remove_file(&staged);
                continue;
            }
            Err(e) => {
                let _ = fs::remove_file(&staged);
                let _ = fs::remove_file(&temp);
                return Err(e);
            }
        }
    }
    unreachable!("names run out")
}

// The file in media/ (any depth) with this name and these bytes: candidates in the order of their paths, each by size
// first, then by bytes; a mismatch does not end the search. No media/ at all is «not there».
pub fn find_in_media(media: &Path, name: &str, bytes: &[u8]) -> io::Result<Option<PathBuf>> {
    let mut candidates = Vec::new();
    let mut folders = vec![media.to_path_buf()];
    while let Some(folder) = folders.pop() {
        let entries = match fs::read_dir(&folder) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound && folder == media => return Ok(None),
            Err(e) => return Err(e),
        };
        for entry in entries {
            let entry = entry?;
            let kind = entry.file_type()?;
            if kind.is_dir() {
                folders.push(entry.path());
            } else if kind.is_file() && entry.file_name() == name {
                candidates.push(entry.path());
            }
        }
    }
    candidates.sort();
    for candidate in candidates {
        if fs::metadata(&candidate)?.len() != bytes.len() as u64 {
            continue;
        }
        if fs::read(&candidate)? == bytes {
            return Ok(Some(candidate));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listing(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> =
            fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    }

    #[test]
    fn a_picture_goes_into_a_new_media_folder_under_its_name_then_name_2() {
        let dir = tempfile::tempdir().unwrap();
        let media = dir.path().join("media");
        assert_eq!(save_media(&media, "photo.png", b"one").unwrap(), "photo.png");
        assert_eq!(save_media(&media, "photo.png", b"two").unwrap(), "photo-2.png");
        assert_eq!(fs::read(media.join("photo.png")).unwrap(), b"one");
        assert_eq!(fs::read(media.join("photo-2.png")).unwrap(), b"two");
        assert_eq!(listing(&media), ["photo-2.png", "photo.png"], "no temporary file is left");
    }

    #[test]
    fn a_name_taken_while_writing_is_not_replaced_by_either_way_of_publishing() {
        for system_rename in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let media = dir.path().join("media");
            let name = save_media_with(&media, "shot.png", b"ours", system_rename, &mut |target| {
                // another window takes the name between the choice and the publishing
                if target.ends_with("shot.png") {
                    fs::write(target, b"theirs").unwrap();
                }
            })
            .unwrap();
            assert_eq!(name, "shot-2.png", "system rename {system_rename}");
            assert_eq!(fs::read(media.join("shot.png")).unwrap(), b"theirs");
            assert_eq!(fs::read(media.join("shot-2.png")).unwrap(), b"ours");
            assert_eq!(listing(&media), ["shot-2.png", "shot.png"], "no temporary file is left");
        }
    }

    #[test]
    fn a_folder_that_cannot_be_written_refuses_and_leaves_what_was_there() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let media = dir.path().join("media");
        fs::create_dir(&media).unwrap();
        fs::write(media.join("old.png"), b"old").unwrap();
        fs::set_permissions(&media, fs::Permissions::from_mode(0o555)).unwrap();
        let refused = save_media(&media, "new.png", b"new");
        fs::set_permissions(&media, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(refused.is_err());
        assert_eq!(listing(&media), ["old.png"]);
        assert_eq!(fs::read(media.join("old.png")).unwrap(), b"old");
    }

    #[test]
    fn a_dropped_picture_is_found_in_media_by_name_and_bytes_at_any_depth() {
        let dir = tempfile::tempdir().unwrap();
        let media = dir.path().join("media");
        assert_eq!(find_in_media(&media, "p.png", b"x").unwrap(), None, "no media/ at all");
        fs::create_dir_all(media.join("a")).unwrap();
        fs::create_dir_all(media.join("b")).unwrap();
        fs::write(media.join("a/p.png"), b"XXXX").unwrap();
        fs::write(media.join("b/p.png"), b"YYYY").unwrap();
        fs::write(media.join("p.png"), b"a much longer file of another size").unwrap();
        assert_eq!(find_in_media(&media, "p.png", b"YYYY").unwrap(), Some(media.join("b/p.png")), "after a mismatch");
        assert_eq!(find_in_media(&media, "p.png", b"ZZZZ").unwrap(), None, "same length, other bytes");
        fs::write(media.join("b/p.png"), b"XXXX").unwrap();
        assert_eq!(find_in_media(&media, "p.png", b"XXXX").unwrap(), Some(media.join("a/p.png")), "the first by path");
        assert_eq!(find_in_media(&media, "q.png", b"XXXX").unwrap(), None, "another name");
        // a same-named file of another size is passed over by its size, not read: one that cannot be read shows it
        use std::os::unix::fs::PermissionsExt;
        // (it comes first by its path, so the search meets it before the match)
        fs::create_dir_all(media.join("0")).unwrap();
        fs::write(media.join("0/p.png"), b"unreadable and longer").unwrap();
        fs::set_permissions(media.join("0/p.png"), fs::Permissions::from_mode(0o000)).unwrap();
        let found = find_in_media(&media, "p.png", b"XXXX");
        fs::set_permissions(media.join("0/p.png"), fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(found.unwrap(), Some(media.join("a/p.png")));
    }
}
