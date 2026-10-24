//! Own the desktop and every subsequently spawned descendant, including WebView.
//! Windows 8+ supports nesting inside a launcher's job. No breakaway is enabled.
use std::ffi::c_void;
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

#[repr(C)]
#[derive(Default)]
struct BasicLimits {
    per_process_time: i64,
    per_job_time: i64,
    flags: u32,
    minimum_working_set: usize,
    maximum_working_set: usize,
    active_processes: u32,
    affinity: usize,
    priority: u32,
    scheduling: u32,
}

#[repr(C)]
#[derive(Default)]
struct ExtendedLimits {
    basic: BasicLimits,
    io_counters: [u64; 6],
    process_memory: usize,
    job_memory: usize,
    peak_process_memory: usize,
    peak_job_memory: usize,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(attributes: *const c_void, name: *const u16) -> *mut c_void;
    fn SetInformationJobObject(job: *mut c_void, class: i32, info: *const c_void, size: u32)
        -> i32;
    fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
    fn GetCurrentProcess() -> *mut c_void;
}

/// Call before Tauri creates WebViews or any daemon can spawn. Fail closed.
/// The successful handle deliberately lives until OS process teardown: closing it
/// earlier would terminate this desktop too. NULL security attributes prohibit
/// handle inheritance, so descendants cannot keep the job alive after our death.
pub fn own_process_tree() -> io::Result<()> {
    unsafe {
        let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut limits = ExtendedLimits::default();
        limits.basic.flags = 0x00002000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if SetInformationJobObject(
            job.as_raw_handle(),
            9, // JobObjectExtendedLimitInformation
            &limits as *const _ as *const c_void,
            std::mem::size_of::<ExtendedLimits>() as u32,
        ) == 0
            || AssignProcessToJobObject(job.as_raw_handle(), GetCurrentProcess()) == 0
        {
            return Err(io::Error::last_os_error());
        }
        std::mem::forget(job);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};
    use std::time::Duration;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
    }

    #[test]
    fn job_helper() {
        match std::env::var("COALESCE_JOB_TEST_ROLE").as_deref() {
            Ok("owner") => {
                own_process_tree().unwrap();
                let child = Command::new(std::env::current_exe().unwrap())
                    .args([
                        "--exact",
                        if module_path!().contains("daemon_job") {
                            "daemon_job::tests::job_helper"
                        } else {
                            "tests::job_helper"
                        },
                        "--nocapture",
                    ])
                    .env("COALESCE_JOB_TEST_ROLE", "leaf")
                    .stdout(Stdio::null())
                    .spawn()
                    .unwrap();
                println!("CHILD_PID={}", child.id());
                std::io::stdout().flush().unwrap();
                let mut line = String::new();
                std::io::stdin().read_line(&mut line).unwrap();
                std::process::exit(0);
            }
            Ok("leaf") => loop {
                std::thread::sleep(Duration::from_secs(1));
            },
            _ => {}
        }
    }

    #[test]
    fn descendants_die_on_owner_exit_and_force_termination() {
        // Works both as standalone rustc --test and inside the library test binary.
        let helper = if module_path!().contains("daemon_job") {
            "daemon_job::tests::job_helper"
        } else {
            "tests::job_helper"
        };
        for force in [false, true] {
            let mut owner = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", helper, "--nocapture"])
                .env("COALESCE_JOB_TEST_ROLE", "owner")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let mut reader = BufReader::new(owner.stdout.take().unwrap());
            let pid = loop {
                let mut line = String::new();
                assert_ne!(reader.read_line(&mut line).unwrap(), 0, "owner failed");
                if let Some(pid) = line.trim().strip_prefix("CHILD_PID=") {
                    break pid.parse::<u32>().unwrap();
                }
            };
            let raw = unsafe { OpenProcess(0x00100000, 0, pid) }; // SYNCHRONIZE
            assert!(!raw.is_null());
            let descendant = unsafe { OwnedHandle::from_raw_handle(raw) };
            assert_eq!(
                unsafe { WaitForSingleObject(descendant.as_raw_handle(), 0) },
                258
            );
            if force {
                owner.kill().unwrap();
            } else {
                owner.stdin.as_mut().unwrap().write_all(b"exit\n").unwrap();
            }
            owner.wait().unwrap();
            assert_eq!(
                unsafe { WaitForSingleObject(descendant.as_raw_handle(), 3000) },
                0
            );
        }
    }
}
