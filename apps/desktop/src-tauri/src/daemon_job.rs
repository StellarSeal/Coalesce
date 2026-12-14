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

// raw-dylib embeds the import directly — no SDK import-lib lookup at link time.
// iphlpapi.dll exports only the undecorated name (the wide-string variant);
// a GetExtendedTcpTableW import does not exist and fails the loader.
#[link(name = "iphlpapi", kind = "raw-dylib")]
extern "system" {
    fn GetExtendedTcpTable(
        table: *mut c_void,
        size: *mut u32,
        order: i32,
        family: u32,
        class: u32,
        reserved: u32,
    ) -> u32;
}

#[link(name = "kernel32")]
extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
    fn QueryFullProcessImageNameW(
        process: *mut c_void,
        flags: u32,
        name: *mut u16,
        size: *mut u32,
    ) -> i32;
    fn TerminateProcess(process: *mut c_void, exit: u32) -> i32;
}

const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const PROCESS_TERMINATE: u32 = 0x0001;
const AF_INET: u32 = 2;
const TCP_TABLE_OWNER_LISTENER: u32 = 3;
const LOOPBACK_U32: u32 = u32::from_be_bytes([127, 0, 0, 1]);

/// MIB_TCPROW_OWNER_PID: state, local addr, local port, remote addr, remote
/// port, owning pid — all u32. Ports are network byte order in the low word.
const TCP_ROW_LEN: usize = 24;

/// PIDs of listeners on 127.0.0.1:`port`, parsed from a raw
/// MIB_TCPTABLE_OWNER_PID buffer (dwNumEntries then rows).
fn loopback_listener_pids(table: &[u8], port: u16) -> Vec<u32> {
    if table.len() < 4 {
        return Vec::new();
    }
    let count = u32::from_le_bytes([table[0], table[1], table[2], table[3]]) as usize;
    // dwLocalPort keeps the port in network byte order inside the low word:
    // reading the DWORD bytes big-endian yields `port << 16`.
    let port_key = (port as u32) << 16;
    let mut pids = Vec::new();
    for i in 0..count {
        let off = 4 + i * TCP_ROW_LEN;
        let Some(row) = table.get(off..off + TCP_ROW_LEN) else { break };
        let local_addr = u32::from_be_bytes([row[4], row[5], row[6], row[7]]);
        let local_port = u32::from_be_bytes([row[8], row[9], row[10], row[11]]);
        if local_addr == LOOPBACK_U32 && local_port == port_key {
            pids.push(u32::from_le_bytes([row[20], row[21], row[22], row[23]]));
        }
    }
    pids
}

/// Image file name (lowercased) of `pid`, or None if it cannot be queried.
fn process_image(pid: u32) -> Option<String> {
    unsafe {
        let raw = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if raw.is_null() {
            return None;
        }
        // OwnedHandle closes the process handle when this scope ends.
        let handle = OwnedHandle::from_raw_handle(raw);
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        (QueryFullProcessImageNameW(
            handle.as_raw_handle(),
            0,
            buf.as_mut_ptr(),
            &mut len,
        ) != 0)
            .then(|| String::from_utf16_lossy(&buf[..len as usize]).to_lowercase())
    }
}

/// Reclaim the fixed loopback IPC port from a stale daemon before spawning a
/// fresh one. A leaked or orphaned `coalesce-daemon.exe` (crashed parent,
/// replaced install) otherwise answers the new webview with 401s forever.
/// Only processes whose image is our own sidecar are terminated — an
/// unrelated local service holding the port is left alone (fail-open).
pub fn reclaim_ipc_port(port: u16) -> io::Result<()> {
    let mut size: u32 = 0;
    unsafe {
        if GetExtendedTcpTable(
            std::ptr::null_mut(),
            &mut size,
            0,
            AF_INET,
            TCP_TABLE_OWNER_LISTENER,
            0,
        ) == 0
        {
            return Ok(()); // no listeners at all
        }
    }
    let mut buf = vec![0u8; size as usize];
    let rc = unsafe {
        GetExtendedTcpTable(
            buf.as_mut_ptr() as *mut c_void,
            &mut size,
            0,
            AF_INET,
            TCP_TABLE_OWNER_LISTENER,
            0,
        )
    };
    if rc != 0 {
        return Err(io::Error::from_raw_os_error(rc as i32));
    }
    let mut killed = false;
    for pid in loopback_listener_pids(&buf, port) {
        let Some(image) = process_image(pid) else { continue };
        let is_sidecar = image
            .rsplit(['\\', '/'])
            .next()
            .is_some_and(|base| base.eq_ignore_ascii_case("coalesce-daemon.exe"));
        if !is_sidecar {
            continue;
        }
        unsafe {
            let raw = OpenProcess(PROCESS_TERMINATE, 0, pid);
            if !raw.is_null() {
                let handle = OwnedHandle::from_raw_handle(raw);
                if TerminateProcess(handle.as_raw_handle(), 1) != 0 {
                    killed = true;
                }
            }
        }
    }
    if killed {
        // Wait for the socket to actually close before the new daemon binds.
        let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
        for _ in 0..60 {
            if std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(25)).is_err() {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
    }
    Ok(())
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

    fn tcp_table_row(port: u16, pid: u32) -> [u8; TCP_ROW_LEN] {
        let mut row = [0u8; TCP_ROW_LEN];
        row[0..4].copy_from_slice(&2u32.to_le_bytes()); // MIB_TCP_STATE_LISTEN
        row[4..8].copy_from_slice(&LOOPBACK_U32.to_be_bytes()); // 127.0.0.1 wire bytes
        // dwLocalPort: network-order port in the low word → LE bytes [hi, lo, 0, 0].
        row[8..12].copy_from_slice(&(port.to_be() as u32).to_le_bytes());
        row[20..24].copy_from_slice(&pid.to_le_bytes());
        row
    }

    #[test]
    fn parses_only_loopback_listeners_for_the_port() {
        let mut table = 4u32.to_le_bytes().to_vec();
        table.extend(tcp_table_row(8787, 111)); // match
        table.extend(tcp_table_row(9999, 222)); // other port
        let mut remote = tcp_table_row(8787, 333);
        remote[4..8].copy_from_slice(&[0x0A, 0x00, 0x00, 0x01]); // 10.0.0.1 — not loopback
        table.extend(remote);
        table.extend(tcp_table_row(8787, 444)); // match
        assert_eq!(super::loopback_listener_pids(&table, 8787), vec![111, 444]);
        assert!(super::loopback_listener_pids(&table[..4], 8787).is_empty());
    }

    #[test]
    fn reclaim_leaves_non_sidecar_listeners_alone() {
        // A listener owned by this test binary (not coalesce-daemon.exe) must
        // survive reclaim — only our own sidecar image is ever terminated.
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        super::reclaim_ipc_port(port).unwrap();
        assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_ok());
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
