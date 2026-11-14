//! Which process holds one end of a loopback TCP connection, or listens on a
//! port. Claude Code's http hooks carry no process identity (only the event
//! JSON and the headers Keel asks for), so the connection itself has to say
//! who sent an event. Windows only: elsewhere Keel keeps command hooks.
use std::net::SocketAddrV4;
use std::path::PathBuf;

/// The process whose socket is `peer`, connected to Keel's `local` end.
#[cfg(windows)]
pub fn connection_owner(local: SocketAddrV4, peer: SocketAddrV4) -> Option<u32> {
    use winapi::shared::iprtrmib::TCP_TABLE_OWNER_PID_CONNECTIONS;
    // Both ends of a loopback connection are listed; the peer's own row has
    // the peer as its local address.
    table(TCP_TABLE_OWNER_PID_CONNECTIONS)?
        .into_iter()
        .find(|row| row.pid != 0 && row.local == peer && row.remote == local)
        .map(|row| row.pid)
}

#[cfg(not(windows))]
pub fn connection_owner(_local: SocketAddrV4, _peer: SocketAddrV4) -> Option<u32> {
    None
}

/// The process listening on `port` at 127.0.0.1 or on every address.
#[cfg(windows)]
pub fn listener_owner(port: u16) -> Option<u32> {
    use winapi::shared::iprtrmib::TCP_TABLE_OWNER_PID_LISTENER;
    table(TCP_TABLE_OWNER_PID_LISTENER)?
        .into_iter()
        .find(|row| {
            row.pid != 0
                && row.local.port() == port
                && (row.local.ip().is_loopback() || row.local.ip().is_unspecified())
        })
        .map(|row| row.pid)
}

#[cfg(not(windows))]
pub fn listener_owner(_port: u16) -> Option<u32> {
    None
}

/// The full path of a running process's executable.
#[cfg(windows)]
pub fn image_path(pid: u32) -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use winapi::um::handleapi::CloseHandle;
    use winapi::um::processthreadsapi::OpenProcess;
    use winapi::um::winbase::QueryFullProcessImageNameW;
    use winapi::um::winnt::PROCESS_QUERY_LIMITED_INFORMATION;
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut buffer = vec![0u16; 32_768];
        let mut size = buffer.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut size);
        CloseHandle(handle);
        (ok != 0).then(|| PathBuf::from(std::ffi::OsString::from_wide(&buffer[..size as usize])))
    }
}

#[cfg(not(windows))]
pub fn image_path(_pid: u32) -> Option<PathBuf> {
    None
}

#[cfg(windows)]
struct Row {
    local: SocketAddrV4,
    remote: SocketAddrV4,
    pid: u32,
}

/// One IPv4 TCP table with owning PIDs. Addresses are stored in network byte
/// order and ports in the low 16 bits, also in network order.
#[cfg(windows)]
fn table(class: winapi::shared::iprtrmib::TCP_TABLE_CLASS) -> Option<Vec<Row>> {
    use std::net::Ipv4Addr;
    use winapi::shared::tcpmib::{MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID};
    use winapi::shared::winerror::{ERROR_INSUFFICIENT_BUFFER, NO_ERROR};
    use winapi::shared::ws2def::AF_INET;
    use winapi::um::iphlpapi::GetExtendedTcpTable;

    // u64 elements keep the table's DWORDs aligned.
    let mut buffer: Vec<u64> = Vec::new();
    let mut size: u32 = 0;
    let mut filled = false;
    // The table can grow between asking its size and reading it.
    for _ in 0..4 {
        let status = unsafe {
            GetExtendedTcpTable(
                buffer.as_mut_ptr().cast(),
                &mut size,
                0,
                AF_INET as u32,
                class,
                0,
            )
        };
        if status == NO_ERROR {
            filled = true;
            break;
        }
        if status != ERROR_INSUFFICIENT_BUFFER {
            return None;
        }
        let words = (size as usize).div_ceil(8) + 64;
        buffer = vec![0u64; words];
        size = (words * 8) as u32;
    }
    if !filled || (size as usize) < std::mem::size_of::<u32>() {
        return None;
    }
    let header = std::mem::size_of::<u32>();
    let row_size = std::mem::size_of::<MIB_TCPROW_OWNER_PID>();
    let table = unsafe { &*(buffer.as_ptr().cast::<MIB_TCPTABLE_OWNER_PID>()) };
    let count = table.dwNumEntries as usize;
    // The rows follow the count; never read past what the call filled in.
    let available = (buffer.len() * 8).saturating_sub(header) / row_size;
    let rows = unsafe { std::slice::from_raw_parts(table.table.as_ptr(), count.min(available)) };
    let address = |addr: u32, port: u32| {
        SocketAddrV4::new(
            Ipv4Addr::from(addr.to_ne_bytes()),
            u16::from_be(port as u16),
        )
    };
    Some(
        rows.iter()
            .map(|row| Row {
                local: address(row.dwLocalAddr, row.dwLocalPort),
                remote: address(row.dwRemoteAddr, row.dwRemotePort),
                pid: row.dwOwningPid,
            })
            .collect(),
    )
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::net::{SocketAddr, TcpListener, TcpStream};

    fn v4(address: SocketAddr) -> SocketAddrV4 {
        match address {
            SocketAddr::V4(address) => address,
            SocketAddr::V6(_) => panic!("loopback is IPv4 here"),
        }
    }

    #[test]
    fn finds_the_process_on_the_other_end_of_a_real_loopback_connection() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (server, peer) = listener.accept().unwrap();
        let local = v4(server.local_addr().unwrap());
        assert_eq!(v4(peer), v4(client.local_addr().unwrap()));
        assert_eq!(connection_owner(local, v4(peer)), Some(std::process::id()));
        // The listener's side is not the client: a swapped pair is someone else.
        let elsewhere = SocketAddrV4::new(*local.ip(), 1);
        assert_eq!(connection_owner(local, elsewhere), None);
        drop(client);
    }

    #[test]
    fn finds_who_listens_on_a_port_and_what_it_runs() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert_eq!(listener_owner(port), Some(std::process::id()));
        let image = image_path(std::process::id()).unwrap();
        let exe = std::env::current_exe().unwrap();
        assert_eq!(
            image.file_name().map(|name| name.to_ascii_lowercase()),
            exe.file_name().map(|name| name.to_ascii_lowercase())
        );
        drop(listener);
        assert_eq!(listener_owner(port), None);
    }
}
