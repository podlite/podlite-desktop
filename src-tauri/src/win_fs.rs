// Windows calls the shell needs where std has none (plan D-86): a move that never replaces, the identity of a file by
// its handle, and whether a process is still there. Declared here against kernel32 so the windows crate needs no more
// features for three functions.
use std::ffi::c_void;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::path::Path;

type Handle = *mut c_void;

// FILE_ID_INFO: the 128-bit id ReFS needs (its 64-bit index is not unique there); NTFS gives its index widened
#[repr(C)]
#[derive(Default)]
struct FileIdInfo {
    volume_serial: u64,
    file_id: [u8; 16],
}

const FILE_ID_INFO_CLASS: u32 = 18;

#[link(name = "kernel32")]
extern "system" {
    fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
    fn GetFileInformationByHandleEx(file: Handle, class: u32, info: *mut c_void, size: u32) -> i32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
    fn WaitForSingleObject(handle: Handle, millis: u32) -> u32;
    fn CloseHandle(handle: Handle) -> i32;
}

const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const SYNCHRONIZE: u32 = 0x0010_0000;
const WAIT_OBJECT_0: u32 = 0;
const WAIT_TIMEOUT: u32 = 258;
const ERROR_INVALID_PARAMETER: i32 = 87;

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

// A rename within the volume that fails when the target exists (no MOVEFILE_REPLACE_EXISTING) and never copies (no
// MOVEFILE_COPY_ALLOWED): a taken name is AlreadyExists (ERROR_FILE_EXISTS, ERROR_ALREADY_EXISTS map to it in std),
// another volume is an error, as is a refusal of access.
pub fn move_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    let (from, to) = (wide(from), wide(to));
    // SAFETY: two NUL-terminated wide paths that live across the call
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

// the volume and the 128-bit file id of an open file: two handles with the same identity are the same file
pub fn identity(file: &std::fs::File) -> io::Result<(u64, [u8; 16])> {
    let mut info = FileIdInfo::default();
    let size = std::mem::size_of::<FileIdInfo>() as u32;
    // SAFETY: the handle is open for the call; the struct is the one FileIdInfo fills, of the size given
    let ok = unsafe {
        GetFileInformationByHandleEx(file.as_raw_handle() as Handle, FILE_ID_INFO_CLASS, &mut info as *mut _ as _, size)
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((info.volume_serial, info.file_id))
}

// Whether the name holds the file this handle is open on (a name that is gone is NotFound). A link at the name is the
// link itself, not what it points to: removing the name removes the link, so the link is what is compared.
pub fn same_file(made: &std::fs::File, target: &Path) -> io::Result<bool> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    // only attributes are asked; any other program's use of the file is shared
    let there = std::fs::OpenOptions::new()
        .access_mode(0)
        .share_mode(0x7)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(target)?;
    Ok(identity(made)? == identity(&there)?)
}

#[derive(Debug, PartialEq)]
pub enum Process {
    Running,
    // no process of the number, or one that has ended (a handle someone still holds keeps its number)
    Gone,
    // the system will not say: kept as running
    Unknown,
}

pub fn process(pid: u32) -> Process {
    // SAFETY: a plain call; the handle, if any, is closed below
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid) };
    if handle.is_null() {
        return match io::Error::last_os_error().raw_os_error() {
            Some(ERROR_INVALID_PARAMETER) => Process::Gone,
            _ => Process::Unknown,
        };
    }
    // SAFETY: the handle was just opened with SYNCHRONIZE
    let state = match unsafe { WaitForSingleObject(handle, 0) } {
        WAIT_TIMEOUT => Process::Running,
        WAIT_OBJECT_0 => Process::Gone,
        _ => Process::Unknown,
    };
    // SAFETY: the handle is ours and closed once
    unsafe { CloseHandle(handle) };
    state
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn a_move_takes_a_free_name_and_refuses_a_taken_one_leaving_both_files() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (dir.path().join("a"), dir.path().join("b"));
        fs::write(&a, b"one").unwrap();
        move_no_replace(&a, &b).unwrap();
        assert_eq!(fs::read(&b).unwrap(), b"one");
        assert!(!a.exists());
        fs::write(&a, b"two").unwrap();
        assert_eq!(move_no_replace(&a, &b).unwrap_err().kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read(&b).unwrap(), b"one", "the taken name keeps its bytes");
        assert_eq!(fs::read(&a).unwrap(), b"two");
    }

    #[test]
    fn a_file_is_itself_and_its_hard_link_and_not_a_copy_or_a_file_moved_onto_its_name() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("made.png");
        let made = fs::File::create(&path).unwrap();
        assert!(same_file(&made, &path).unwrap());
        fs::hard_link(&path, dir.path().join("link.png")).unwrap();
        assert!(same_file(&made, &dir.path().join("link.png")).unwrap(), "a hard link is the same file");
        fs::write(dir.path().join("copy.png"), b"").unwrap();
        assert!(!same_file(&made, &dir.path().join("copy.png")).unwrap(), "same bytes, another file");
        // another program moves its own file onto the name while ours is still open
        fs::write(dir.path().join("theirs.png"), b"theirs").unwrap();
        fs::rename(dir.path().join("theirs.png"), &path).unwrap();
        assert!(!same_file(&made, &path).unwrap(), "the name now holds their file");
        fs::remove_file(&path).unwrap();
        assert_eq!(same_file(&made, &path).unwrap_err().kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn a_running_process_an_ended_one_and_no_process_are_told_apart() {
        assert_eq!(process(std::process::id()), Process::Running);
        let mut child = std::process::Command::new("cmd").args(["/c", "ping -n 30 127.0.0.1 >nul"]).spawn().unwrap();
        assert_eq!(process(child.id()), Process::Running);
        child.kill().unwrap();
        child.wait().unwrap();
        // the Child still holds its handle, so the number is not given to another process yet
        assert_eq!(process(child.id()), Process::Gone, "ended, its handle still held");
        // process numbers are multiples of four; this one is never given out
        assert_eq!(process(0xFFFF_FFF1), Process::Gone);
    }

    // the System process (4) does not let an ordinary user open it for query on every system; when it refuses, the
    // answer is Unknown, never Gone
    #[test]
    fn a_process_the_system_will_not_open_is_not_taken_for_gone() {
        assert_ne!(process(4), Process::Gone);
    }
}
