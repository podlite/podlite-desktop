// Pictures pasted or dropped into a document go into the media/ folder next to it (plan D-83). A new file is written
// beside its place and published there without replacing anything: two windows dropping two pictures of one name, or a
// program taking the name meanwhile, never lose a file; a taken name moves on to name-2, name-3. A dropped picture
// has no path in the page, so whether it already is in media/ is found by its name and bytes.
use std::fs;
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

// How a written file is put at its place without replacing anything, best first: the system's own exclusive rename,
// a hard link, and — on a volume with neither (exFAT, measured on macOS) — writing the bytes into a file made only if
// the name is free. The last one shows a reader a file still being written; it never replaces one either.
#[derive(Clone, Copy, PartialEq, PartialOrd)]
pub(crate) enum Way {
    Rename,
    Link,
    // the app comes to it through the other two; a test starts at it
    #[cfg_attr(not(test), allow(dead_code))]
    Write,
}

// Puts the temporary file (it goes in every case) at the target only if nothing is there.
fn publish(temp: &Path, target: &Path, bytes: &[u8], first: Way) -> io::Result<()> {
    if first <= Way::Rename {
        match exclusive_rename(temp, target) {
            Some(Ok(())) => return Ok(()),
            Some(Err(e)) => {
                let _ = fs::remove_file(temp);
                return Err(e);
            }
            None => {}
        }
    }
    if first <= Way::Link {
        let linked = fs::hard_link(temp, target);
        match linked {
            Ok(()) => {
                let _ = fs::remove_file(temp);
                return Ok(());
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                let _ = fs::remove_file(temp);
                return Err(e);
            }
            Err(e) if !links_unsupported(&e) => {
                let _ = fs::remove_file(temp);
                return Err(e);
            }
            // a volume without hard links: the bytes are written at the place
            Err(_) => {}
        }
    }
    // the temporary goes before the direct write; one that will not go stops the save rather than stay behind it
    if let Err(stuck) =
        fs::remove_file(temp).or_else(|e| if e.kind() == io::ErrorKind::NotFound { Ok(()) } else { Err(e) })
    {
        return Err(io::Error::new(stuck.kind(), format!("the temporary {} is left: {stuck}", temp.display())));
    }
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(target)?;
    let written = file.write_all(bytes).and_then(|_| file.sync_all());
    #[cfg(test)]
    let written = tests::write_fault(target).unwrap_or(written);
    let Err(e) = written else {
        return Ok(());
    };
    // The unfinished file is taken back only while the name still holds the file made here (a program that moved
    // another file onto the name meanwhile keeps it); the check and the removal are two steps, so a move between them
    // is not ruled out. A removal that fails, or a check that cannot tell, is said with the name that may be left.
    let left = |why: String| Err(io::Error::new(e.kind(), format!("{e}; the unfinished {} {why}", target.display())));
    let ours = match same_file(&file, target) {
        Ok(ours) => ours,
        // the name is gone: nothing is left there
        Err(gone) if gone.kind() == io::ErrorKind::NotFound => return Err(e),
        Err(why) => return left(format!("may be left: {why}")),
    };
    drop(file);
    if ours {
        if let Err(why) = fs::remove_file(target) {
            return left(format!("is left: {why}"));
        }
    }
    Err(e)
}

// whether the name still holds the file made here (a name that is gone is NotFound)
#[cfg(unix)]
fn same_file(made: &fs::File, target: &Path) -> io::Result<bool> {
    use std::os::unix::fs::MetadataExt;
    let (a, b) = (made.metadata()?, fs::symlink_metadata(target)?);
    Ok(a.dev() == b.dev() && a.ino() == b.ino())
}

// Windows: the volume and the file index of the handle held against the file at the name
#[cfg(windows)]
fn same_file(made: &fs::File, target: &Path) -> io::Result<bool> {
    crate::win_fs::same_file(made, target)
}

// Only a volume that cannot make hard links goes on to the direct write; any other refusal of the link is the save's.
// macOS: ENOTSUP, measured on exFAT and FAT disk images. Linux: link(2) gives EPERM both for a file system without
// hard links and for a link refused, so it is not taken as «not supported»; the volumes go the renameat2 way, and which
// of them have neither is measured with D-87. Windows: the exclusive move is a plain rename every volume makes (FAT too),
// so the link way is not reached there.
#[cfg(target_os = "macos")]
fn links_unsupported(e: &io::Error) -> bool {
    e.raw_os_error() == Some(libc::ENOTSUP)
}

#[cfg(not(target_os = "macos"))]
fn links_unsupported(_e: &io::Error) -> bool {
    false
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
    // a volume without the exclusive rename: the next way is tried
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

// Windows: MoveFileExW without replacing and without copying; every refusal is the save's (a taken name moves on)
#[cfg(windows)]
fn exclusive_rename(from: &Path, to: &Path) -> Option<io::Result<()>> {
    Some(crate::win_fs::move_no_replace(from, to))
}

fn name_with(stem: &str, ext: &str, n: u32) -> String {
    match (n, ext.is_empty()) {
        (1, true) => stem.to_string(),
        (1, false) => format!("{stem}.{ext}"),
        (_, true) => format!("{stem}-{n}"),
        (_, false) => format!("{stem}-{n}.{ext}"),
    }
}

// The name of a dropped file comes from the page: only a plain file name is taken, never a path (a/b.png, ../x.png)
fn plain_name(name: &str) -> bool {
    let mut parts = Path::new(name).components();
    let one = matches!((parts.next(), parts.next()), (Some(Component::Normal(part)), None) if part == name);
    one && !name.contains(['/', '\\'])
}

// each try writes a temporary file of its own: two saves at once in one process never meet on a name
static TEMPS: AtomicU64 = AtomicU64::new(0);

fn write_temp(dir: &Path, bytes: &[u8]) -> io::Result<PathBuf> {
    loop {
        let n = TEMPS.fetch_add(1, Ordering::Relaxed);
        let temp = dir.join(format!(".podlite-media-{}-{n}", std::process::id()));
        let mut file = match fs::OpenOptions::new().write(true).create_new(true).open(&temp) {
            Ok(file) => file,
            // left by an earlier run of the same process number: the next one
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        };
        if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
            drop(file);
            let _ = fs::remove_file(&temp);
            return Err(e);
        }
        return Ok(temp);
    }
}

// Writes the bytes into the folder under the name, or name-2, name-3… when it is taken; gives back the name used.
pub fn save_media(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<String> {
    save_media_with(dir, name, bytes, Way::Rename, &mut |_| {})
}

// before_publish runs once the temporary file of a try is written (a test takes the name there); first is the way
// tried first
pub(crate) fn save_media_with(
    dir: &Path,
    name: &str,
    bytes: &[u8],
    first: Way,
    before_publish: &mut dyn FnMut(&Path),
) -> io::Result<String> {
    if !plain_name(name) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("not a file name: {name}")));
    }
    fs::create_dir_all(dir)?;
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot + 1..]),
        _ => (name, ""),
    };
    for n in 1.. {
        let candidate = name_with(stem, ext, n);
        let target = dir.join(&candidate);
        if target.exists() {
            continue;
        }
        let temp = write_temp(dir, bytes)?;
        before_publish(&target);
        match publish(&temp, &target, bytes, first) {
            Ok(()) => return Ok(candidate),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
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
    use std::cell::RefCell;

    // A write that fails at the place, for the cleanup after it: the hook runs at the failure (it may move another
    // file onto the name, or hold the name so it cannot be looked at), then the write is said to have failed.
    type Hook = Box<dyn FnOnce(&Path)>;

    thread_local! {
        static WRITE_FAULT: RefCell<Option<Hook>> = RefCell::new(None);
    }

    pub(super) fn write_fault(target: &Path) -> Option<io::Result<()>> {
        let hook = WRITE_FAULT.with(|f| f.borrow_mut().take())?;
        hook(target);
        Some(Err(io::Error::other("a write fault of the test")))
    }

    fn fail_the_write(hook: impl FnOnce(&Path) + 'static) {
        WRITE_FAULT.with(|f| *f.borrow_mut() = Some(Box::new(hook)));
    }

    #[test]
    fn a_failed_write_takes_back_its_own_unfinished_file() {
        let dir = tempfile::tempdir().unwrap();
        let media = dir.path().join("media");
        fail_the_write(|_| {});
        let failed = save_media_with(&media, "shot.png", b"new", Way::Write, &mut |_| {});
        assert!(failed.is_err());
        assert!(!media.join("shot.png").exists(), "the unfinished file made here goes");
    }

    #[test]
    fn a_file_another_program_moved_onto_the_name_after_a_failed_write_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let media = dir.path().join("media");
        let theirs = dir.path().join("theirs.png");
        fs::write(&theirs, b"theirs").unwrap();
        fail_the_write(move |target| fs::rename(&theirs, target).unwrap());
        let failed = save_media_with(&media, "shot.png", b"new", Way::Write, &mut |_| {});
        assert!(failed.is_err());
        assert_eq!(fs::read(media.join("shot.png")).unwrap(), b"theirs", "their file is not removed");
    }

    // Windows: a name held open without sharing cannot be looked at; what may be ours is kept and said
    #[cfg(windows)]
    #[test]
    fn a_name_that_cannot_be_looked_at_is_kept_and_said() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let media = dir.path().join("media");
        let held = std::rc::Rc::new(RefCell::new(None));
        let keep = held.clone();
        fail_the_write(move |target| {
            *keep.borrow_mut() = Some(fs::OpenOptions::new().read(true).share_mode(0).open(target).unwrap());
        });
        let failed = save_media_with(&media, "shot.png", b"new", Way::Write, &mut |_| {});
        let said = failed.unwrap_err().to_string();
        assert!(said.contains("may be left"), "{said}");
        drop(held.borrow_mut().take());
        assert!(media.join("shot.png").exists(), "not removed while it could not be told");
    }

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
    fn a_name_taken_while_writing_is_not_replaced_by_any_way_of_publishing() {
        for first in [Way::Rename, Way::Link, Way::Write] {
            let dir = tempfile::tempdir().unwrap();
            let media = dir.path().join("media");
            let name = save_media_with(&media, "shot.png", b"ours", first, &mut |target| {
                // another program takes the name between the choice and the publishing
                if target.ends_with("shot.png") {
                    fs::write(target, b"theirs").unwrap();
                }
            })
            .unwrap();
            let way = first as u8;
            assert_eq!(name, "shot-2.png", "way {way}");
            assert_eq!(fs::read(media.join("shot.png")).unwrap(), b"theirs");
            assert_eq!(fs::read(media.join("shot-2.png")).unwrap(), b"ours");
            assert_eq!(listing(&media), ["shot-2.png", "shot.png"], "no temporary file is left, way {way}");
        }
    }

    #[test]
    fn two_saves_of_one_name_at_once_in_one_process_both_land() {
        let dir = tempfile::tempdir().unwrap();
        let media = dir.path().join("media");
        let mut second = None;
        let first = save_media_with(&media, "shot.png", b"first", Way::Rename, &mut |_| {
            // another window of the app saves the same name while this one has its temporary written
            if second.is_none() {
                second = Some(save_media(&media, "shot.png", b"second").unwrap());
            }
        })
        .unwrap();
        assert_eq!(second.as_deref(), Some("shot.png"), "the one that publishes first takes the name");
        assert_eq!(first, "shot-2.png");
        assert_eq!(fs::read(media.join("shot.png")).unwrap(), b"second");
        assert_eq!(fs::read(media.join("shot-2.png")).unwrap(), b"first");
        assert_eq!(listing(&media), ["shot-2.png", "shot.png"], "no temporary file is left");
    }

    #[test]
    fn a_name_that_is_not_a_plain_file_name_is_refused_before_anything_is_written() {
        let dir = tempfile::tempdir().unwrap();
        let media = dir.path().join("docs/media");
        for name in ["../outside.png", "a/b.png", "a\\b.png", "/abs.png", "x/", "..", ".", ""] {
            let refused = save_media(&media, name, b"bytes").unwrap_err();
            assert_eq!(refused.kind(), io::ErrorKind::InvalidInput, "{name:?}");
        }
        assert_eq!(listing(dir.path()), Vec::<String>::new(), "not even media/ is made");
    }

    #[test]
    fn only_a_volume_without_hard_links_goes_on_to_the_direct_write() {
        assert_eq!(links_unsupported(&io::Error::from_raw_os_error(libc::ENOTSUP)), cfg!(target_os = "macos"));
        for refusal in [libc::EPERM, libc::EOPNOTSUPP, libc::EACCES, libc::EROFS, libc::ENOSPC, libc::EIO, libc::EEXIST]
        {
            assert!(!links_unsupported(&io::Error::from_raw_os_error(refusal)), "errno {refusal}");
        }
    }

    #[test]
    fn a_temporary_already_gone_does_not_stop_the_direct_write() {
        let dir = tempfile::tempdir().unwrap();
        let media = dir.path().join("media");
        let name = save_media_with(&media, "shot.png", b"bytes", Way::Write, &mut |_| {
            // another program cleaned the folder of the temporary
            for entry in fs::read_dir(&media).unwrap() {
                fs::remove_file(entry.unwrap().path()).unwrap();
            }
        })
        .unwrap();
        assert_eq!(name, "shot.png");
        assert_eq!(fs::read(media.join("shot.png")).unwrap(), b"bytes");
    }

    // chflags is macOS's
    #[cfg(target_os = "macos")]
    #[test]
    fn a_temporary_that_will_not_go_stops_the_direct_write() {
        use std::process::Command;
        let dir = tempfile::tempdir().unwrap();
        let media = dir.path().join("media");
        let mut stuck = None;
        let refused = save_media_with(&media, "shot.png", b"bytes", Way::Write, &mut |_| {
            // an immutable file cannot be removed (macOS chflags uchg)
            let temp = fs::read_dir(&media).unwrap().map(|e| e.unwrap().path()).next().unwrap();
            assert!(Command::new("chflags").arg("uchg").arg(&temp).status().unwrap().success());
            stuck = Some(temp);
        });
        let stuck = stuck.unwrap();
        assert!(Command::new("chflags").arg("nouchg").arg(&stuck).status().unwrap().success());
        let refused = refused.unwrap_err();
        assert!(refused.to_string().contains("the temporary"), "{refused}");
        assert!(!media.join("shot.png").exists(), "no picture is written past a temporary that stayed");
    }

    // permissions as unix sets them
    #[cfg(unix)]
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
        // (unix permissions; it comes first by its path, so the search meets it before the match)
        // Windows: reading the data is denied to everyone, the size stays readable
        #[cfg(windows)]
        {
            fs::create_dir_all(media.join("0")).unwrap();
            fs::write(media.join("0/p.png"), b"unreadable and longer").unwrap();
            let file = media.join("0/p.png");
            let deny =
                std::process::Command::new("icacls").arg(&file).args(["/deny", "*S-1-1-0:(RD)"]).output().unwrap();
            assert!(deny.status.success(), "icacls: {}", String::from_utf8_lossy(&deny.stdout));
            assert!(fs::read(&file).is_err(), "the denial holds");
            let found = find_in_media(&media, "p.png", b"XXXX");
            std::process::Command::new("icacls").arg(&file).args(["/remove:d", "*S-1-1-0"]).output().unwrap();
            assert_eq!(found.unwrap(), Some(media.join("a/p.png")));
            fs::remove_dir_all(media.join("0")).unwrap();
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::create_dir_all(media.join("0")).unwrap();
            fs::write(media.join("0/p.png"), b"unreadable and longer").unwrap();
            fs::set_permissions(media.join("0/p.png"), fs::Permissions::from_mode(0o000)).unwrap();
            let found = find_in_media(&media, "p.png", b"XXXX");
            fs::set_permissions(media.join("0/p.png"), fs::Permissions::from_mode(0o644)).unwrap();
            assert_eq!(found.unwrap(), Some(media.join("a/p.png")));
        }
    }

    // On a disk image without hard links and without the exclusive rename, as a USB stick formatted exFAT:
    // hdiutil create -size 20m -fs ExFAT -o x.dmg, hdiutil attach -nobrowse x.dmg, then
    // PODLITE_NO_LINKS_DIR=<mount point> cargo test -- --ignored a_volume_without_links
    #[test]
    #[ignore]
    fn a_volume_without_links_still_takes_pictures_and_replaces_none() {
        let media = PathBuf::from(std::env::var("PODLITE_NO_LINKS_DIR").expect("PODLITE_NO_LINKS_DIR")).join("media");
        let _ = fs::remove_dir_all(&media);
        assert_eq!(save_media(&media, "photo.png", b"one").unwrap(), "photo.png");
        assert_eq!(save_media(&media, "photo.png", b"two").unwrap(), "photo-2.png");
        assert_eq!(fs::read(media.join("photo.png")).unwrap(), b"one");
        assert_eq!(fs::read(media.join("photo-2.png")).unwrap(), b"two");
        let mut names = listing(&media);
        // exFAT on macOS keeps ._ files beside the others
        names.retain(|n| !n.starts_with("._"));
        assert_eq!(names, ["photo-2.png", "photo.png"], "no temporary file is left");
        fs::remove_dir_all(&media).unwrap();
    }

    // On a small disk image, as save.rs does: hdiutil create -size 4m -fs HFS+ -o f.dmg, hdiutil attach -nobrowse f.dmg,
    // then PODLITE_FULL_DISK_DIR=<mount point> cargo test -- --ignored a_direct_write_that_runs_out
    #[test]
    #[ignore]
    fn a_direct_write_that_runs_out_of_space_takes_its_unfinished_file_back() {
        let dir = PathBuf::from(std::env::var("PODLITE_FULL_DISK_DIR").expect("PODLITE_FULL_DISK_DIR"));
        let media = dir.join("media");
        let _ = fs::remove_dir_all(&media);
        let filler = dir.join("filler");
        let refused = save_media_with(&media, "big.png", &vec![b'x'; 512 * 1024], Way::Write, &mut |_| {
            // the disk fills between the temporary and the direct write: the temporary gives its space up first, and
            // a little is left free, so the file is made and its write runs out
            for entry in fs::read_dir(&media).unwrap() {
                let path = entry.unwrap().path();
                if path.file_name().unwrap().to_string_lossy().starts_with(".podlite-media-") {
                    fs::OpenOptions::new().write(true).open(&path).unwrap().set_len(0).unwrap();
                }
            }
            let mut f = fs::File::create(&filler).unwrap();
            let block = vec![0u8; 64 * 1024];
            while f.write_all(&block).is_ok() {}
            let _ = f.sync_all();
            let len = fs::metadata(&filler).unwrap().len();
            f.set_len(len.saturating_sub(64 * 1024)).unwrap();
        });
        fs::remove_file(&filler).unwrap();
        assert!(refused.is_err(), "a write larger than the free space succeeded");
        let mut names = listing(&media);
        names.retain(|n| !n.starts_with("._"));
        assert_eq!(names, Vec::<String>::new(), "neither the unfinished file nor the temporary is left");
        fs::remove_dir_all(&media).unwrap();
    }
}
