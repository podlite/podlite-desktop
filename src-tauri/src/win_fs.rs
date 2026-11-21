// Windows calls the shell needs where std has none (plan D-86): a move that never replaces, the identity of a file by
// its handle, and whether a process is still there. Declared here against kernel32 so the windows crate needs no more
// features for three functions.
use std::ffi::c_void;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::path::Path;

type Handle = *mut c_void;

#[repr(C)]
#[derive(Default)]
struct ByHandleFileInformation {
    attributes: u32,
    creation: [u32; 2],
    last_access: [u32; 2],
    last_write: [u32; 2],
    volume_serial: u32,
    size_high: u32,
    size_low: u32,
    links: u32,
    index_high: u32,
    index_low: u32,
}

#[link(name = "kernel32")]
extern "system" {
    fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
    fn GetFileInformationByHandle(file: Handle, info: *mut ByHandleFileInformation) -> i32;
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

// the volume and the file index of an open file: two handles with the same identity are the same file
pub fn identity(file: &std::fs::File) -> io::Result<(u32, u64)> {
    let mut info = ByHandleFileInformation::default();
    // SAFETY: the handle is open for the call; the struct is the one the call fills
    if unsafe { GetFileInformationByHandle(file.as_raw_handle() as Handle, &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((info.volume_serial, (u64::from(info.index_high) << 32) | u64::from(info.index_low)))
}

// whether the name holds the file this handle is open on (a name that is gone is NotFound)
pub fn same_file(made: &std::fs::File, target: &Path) -> io::Result<bool> {
    use std::os::windows::fs::OpenOptionsExt;
    // only attributes are asked; any other program's use of the file is shared
    let there = std::fs::OpenOptions::new().access_mode(0).share_mode(0x7).open(target)?;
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
