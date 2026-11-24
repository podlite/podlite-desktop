// Saving a document so that a failed save costs neither the file on disk nor the text in the window: the new bytes go
// to a temporary file next to the target and replace it by a rename only once they are all on disk. A full disk, a
// read-only file or a rename another program blocks leaves the old file as it was.
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static TEMP_SERIAL: AtomicU64 = AtomicU64::new(0);

// Windows: a program that reads the document without sharing it for delete (an indexer, a sync client, another editor)
// makes the rename over it fail with ERROR_ACCESS_DENIED (5) or ERROR_SHARING_VIOLATION (32) while it holds it; Electron
// wrote in place and was not refused (measured in the Windows VM, plan D-86, 23.11.2026: Node's writeFileSync went
// through such a reader, a rename did not). Such reads are short, so the rename is tried again a bounded number of
// times before the save fails as before (decision: research/D-86-save-reader-2026-11-22/DECISION.podlite).
const RENAME_TRIES: u32 = if cfg!(feature = "red-noretry") { 1 } else { 20 };
const RENAME_WAIT: std::time::Duration = std::time::Duration::from_millis(100);

fn refused_by_a_reader(e: &io::Error) -> bool {
    cfg!(windows) && matches!(e.raw_os_error(), Some(5) | Some(32))
}

// the rename, tried up to `tries` times while a reader refuses it; `between` runs before each try again with its number
fn rename_with(from: &Path, to: &Path, tries: u32, between: &mut dyn FnMut(u32)) -> io::Result<()> {
    let mut tried = 1;
    loop {
        match fs::rename(from, to) {
            Err(e) if tried < tries && refused_by_a_reader(&e) => {
                between(tried);
                tried += 1;
            }
            done => return done,
        }
    }
}

// The file a save writes: a link is followed, so the file it points to is replaced and the link stays a link
pub fn save_target(path: &Path) -> io::Result<PathBuf> {
    match fs::canonicalize(path) {
        Ok(target) => Ok(target),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let name = path.file_name().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "no file name"))?;
            let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
            Ok(fs::canonicalize(parent)?.join(name))
        }
        Err(e) => Err(e),
    }
}

// what the old file carries over to the new one: its mode, and on macOS its ACL and extended attributes as well
fn carry_metadata(from: &Path, to: &Path) -> io::Result<()> {
    fs::set_permissions(to, fs::metadata(from)?.permissions())?;
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let from = CString::new(from.as_os_str().as_bytes())?;
        let to = CString::new(to.as_os_str().as_bytes())?;
        // ACL and extended attributes only: COPYFILE_STAT would give the new bytes the old modification time
        let flags = libc::COPYFILE_ACL | libc::COPYFILE_XATTR;
        let done = unsafe { libc::copyfile(from.as_ptr(), to.as_ptr(), std::ptr::null_mut(), flags) };
        if done < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

fn write_temp(temp: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(temp)?;
    file.write_all(bytes)?;
    file.sync_all()
}

// Writes the bytes to the document at path and gives the file written. On any failure the old file is untouched
// and no temporary file is left.
pub fn write_atomically(path: &Path, bytes: &[u8]) -> io::Result<PathBuf> {
    let target = save_target(path)?;
    let existing = match fs::metadata(&target) {
        Ok(meta) => Some(meta),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(e),
    };
    // a rename would replace a read-only file in a writable folder; a write in place would be refused, and so is this
    if existing.as_ref().is_some_and(|meta| meta.permissions().readonly()) {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "the file is read-only"));
    }
    let dir = target.parent().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "no folder"))?;
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let serial = TEMP_SERIAL.fetch_add(1, Ordering::Relaxed);
    let temp = dir.join(format!(".{name}.podlite-save-{}-{serial}", std::process::id()));
    let result = write_temp(&temp, bytes)
        .and_then(|()| if existing.is_some() { carry_metadata(&target, &temp) } else { Ok(()) })
        .and_then(|()| rename_with(&temp, &target, RENAME_TRIES, &mut |_| std::thread::sleep(RENAME_WAIT)));
    if let Err(e) = result {
        let _ = fs::remove_file(&temp);
        return Err(e);
    }
    // the rename itself is kept only once the folder is on disk; a folder that cannot be synced is not an error
    if let Ok(folder) = File::open(dir) {
        let _ = folder.sync_all();
    }
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    // a reader that holds the document open shared for read and write but not for delete, as an indexer or a sync
    // client may (FILE_SHARE_READ | FILE_SHARE_WRITE)
    #[cfg(windows)]
    fn reader(path: &Path) -> File {
        use std::os::windows::fs::OpenOptionsExt;
        OpenOptions::new().read(true).share_mode(0x1 | 0x2).open(path).unwrap()
    }

    #[cfg(windows)]
    #[test]
    fn a_reader_that_lets_go_while_the_rename_is_tried_again_does_not_fail_the_save() {
        let dir = tempfile::tempdir().unwrap();
        let (target, temp) = (dir.path().join("a.podlite"), dir.path().join("a.tmp"));
        fs::write(&target, "old").unwrap();
        fs::write(&temp, "new").unwrap();
        let mut held = Some(reader(&target));
        let mut seen = Vec::new();
        rename_with(&temp, &target, 5, &mut |n| {
            seen.push(n);
            if n == 2 {
                held = None;
            }
        })
        .unwrap();
        assert_eq!(seen, vec![1, 2], "refused twice while held, then through");
        assert_eq!(fs::read_to_string(&target).unwrap(), "new");
    }

    #[cfg(windows)]
    #[test]
    fn a_reader_that_holds_past_the_tries_fails_the_rename_and_keeps_the_old_file() {
        let dir = tempfile::tempdir().unwrap();
        let (target, temp) = (dir.path().join("a.podlite"), dir.path().join("a.tmp"));
        fs::write(&target, "old").unwrap();
        fs::write(&temp, "new").unwrap();
        let _held = reader(&target);
        let mut seen = 0;
        let e = rename_with(&temp, &target, 4, &mut |_| seen += 1).unwrap_err();
        assert!(matches!(e.raw_os_error(), Some(5) | Some(32)), "{e:?}");
        assert_eq!(seen, 3, "tried four times");
        assert_eq!(fs::read_to_string(&target).unwrap(), "old");
    }

    // only a reader's refusal is tried again: any other failure answers at once
    #[test]
    fn another_failure_of_the_rename_is_not_tried_again() {
        let dir = tempfile::tempdir().unwrap();
        let mut seen = 0;
        let e = rename_with(&dir.path().join("none"), &dir.path().join("b"), 5, &mut |_| seen += 1).unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::NotFound);
        assert_eq!(seen, 0);
    }
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    fn leftovers(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains("podlite-save"))
            .collect()
    }

    #[test]
    fn a_save_writes_the_bytes_and_leaves_no_temporary_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.podlite");
        fs::write(&path, "old").unwrap();
        write_atomically(&path, b"new text").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new text");
        let fresh = dir.path().join("fresh.podlite");
        write_atomically(&fresh, b"first").unwrap();
        assert_eq!(fs::read(&fresh).unwrap(), b"first");
        assert!(leftovers(dir.path()).is_empty());
    }

    // permissions and links as unix sets them
    #[cfg(unix)]
    #[test]
    fn a_folder_without_write_access_refuses_and_keeps_the_old_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.podlite");
        fs::write(&path, "old bytes").unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o555)).unwrap();
        let result = write_atomically(&path, b"new");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(result.is_err());
        assert_eq!(fs::read(&path).unwrap(), b"old bytes");
        assert!(leftovers(dir.path()).is_empty());
    }

    // Windows: the read-only attribute
    #[cfg(windows)]
    #[test]
    fn a_read_only_file_is_refused_on_windows_and_keeps_its_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.podlite");
        fs::write(&path, "old bytes").unwrap();
        let writable = fs::metadata(&path).unwrap().permissions();
        let mut read_only = writable.clone();
        read_only.set_readonly(true);
        fs::set_permissions(&path, read_only).unwrap();
        let refused = write_atomically(&path, b"new");
        fs::set_permissions(&path, writable).unwrap();
        assert_eq!(refused.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(fs::read(&path).unwrap(), b"old bytes");
    }

    // permissions and links as unix sets them
    #[cfg(unix)]
    #[test]
    fn a_read_only_file_is_refused_as_a_write_in_place_would_be() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.podlite");
        fs::write(&path, "old bytes").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).unwrap();
        assert_eq!(write_atomically(&path, b"new").unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(fs::read(&path).unwrap(), b"old bytes");
    }

    // permissions and links as unix sets them
    #[cfg(unix)]
    #[test]
    fn the_mode_of_the_old_file_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.podlite");
        fs::write(&path, "old").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        write_atomically(&path, b"new").unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o640);
    }

    // permissions and links as unix sets them
    #[cfg(unix)]
    #[test]
    fn a_link_stays_a_link_and_the_file_it_points_to_is_saved() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real.podlite");
        let link = dir.path().join("link.podlite");
        fs::write(&real, "old").unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let written = write_atomically(&link, b"through the link").unwrap();
        assert_eq!(written, fs::canonicalize(&real).unwrap());
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(fs::read(&real).unwrap(), b"through the link");
    }

    #[test]
    fn the_new_bytes_carry_a_new_modification_time() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.podlite");
        fs::write(&path, "old").unwrap();
        let yesterday = std::time::SystemTime::now() - std::time::Duration::from_secs(86_400);
        File::options().write(true).open(&path).unwrap().set_modified(yesterday).unwrap();
        write_atomically(&path, b"new").unwrap();
        assert!(fs::metadata(&path).unwrap().modified().unwrap() > yesterday);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_extended_attribute_of_the_old_file_is_kept() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.podlite");
        fs::write(&path, "old").unwrap();
        let c_path = CString::new(path.as_os_str().as_bytes()).unwrap();
        let name = CString::new("org.podlite.test").unwrap();
        let set = unsafe { libc::setxattr(c_path.as_ptr(), name.as_ptr(), b"kept".as_ptr().cast(), 4, 0, 0) };
        assert_eq!(set, 0);
        write_atomically(&path, b"new").unwrap();
        let mut buf = [0u8; 16];
        let got = unsafe { libc::getxattr(c_path.as_ptr(), name.as_ptr(), buf.as_mut_ptr().cast(), buf.len(), 0, 0) };
        assert_eq!(&buf[..got.max(0) as usize], b"kept");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_access_list_of_the_old_file_is_kept() {
        use std::process::Command;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.podlite");
        fs::write(&path, "old").unwrap();
        // an entry the folder does not give a new file: only a carried list has it; its right is an unusual one, so no
        // other entry stands in for it, and it is found by that right, not by the name ls resolves for its user (once
        // in a full test run ls printed the user's UUID instead of nobody)
        let added = Command::new("chmod").args(["+a", "user:nobody allow readsecurity"]).arg(&path).status().unwrap();
        assert!(added.success());
        let list = |p: &Path| String::from_utf8(Command::new("ls").arg("-le").arg(p).output().unwrap().stdout).unwrap();
        assert!(list(&path).contains(" allow readsecurity"));
        write_atomically(&path, b"new").unwrap();
        assert!(list(&path).contains(" allow readsecurity"), "{}", list(&path));
    }

    // On a small disk image, as Axona does: hdiutil create -size 4m -fs HFS+, attach, fill all but a little, then
    // PODLITE_FULL_DISK_DIR=<mount point> cargo test -- --ignored a_full_disk_keeps_the_old_file
    #[test]
    #[ignore]
    fn a_full_disk_keeps_the_old_file() {
        let dir = PathBuf::from(std::env::var("PODLITE_FULL_DISK_DIR").expect("PODLITE_FULL_DISK_DIR"));
        let path = dir.join("full.podlite");
        fs::write(&path, "old bytes").unwrap();
        let filler = dir.join("filler");
        let mut f = File::create(&filler).unwrap();
        let block = vec![0u8; 64 * 1024];
        while f.write_all(&block).is_ok() {}
        let _ = f.sync_all();
        drop(f);
        // free a little: a temporary file can be made, its 512 KiB cannot be written, the old file freed would not help
        let len = fs::metadata(&filler).unwrap().len();
        OpenOptions::new().write(true).open(&filler).unwrap().set_len(len.saturating_sub(64 * 1024)).unwrap();
        let result = write_atomically(&path, &vec![b'x'; 512 * 1024]);
        fs::remove_file(&filler).unwrap();
        assert!(result.is_err(), "a save larger than the free space succeeded");
        assert_eq!(fs::read(&path).unwrap(), b"old bytes");
        assert!(leftovers(&dir).is_empty());
    }
}
