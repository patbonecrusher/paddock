//! The daemon's own handle on a terminal: the master side's file descriptor
//! and the child's process id, nothing more. Plain numbers survive `exec`, so
//! a new daemon can take over the terminals of the one it replaces.

use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};

pub struct Pty {
    fd: OwnedFd,
}

/// Sets or clears close-on-exec, which decides whether `exec` keeps `fd` open.
pub fn set_cloexec(fd: RawFd, on: bool) -> io::Result<()> {
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        if flags < 0 {
            return Err(io::Error::last_os_error());
        }
        let flags = if on { flags | libc::FD_CLOEXEC } else { flags & !libc::FD_CLOEXEC };
        if libc::fcntl(fd, libc::F_SETFD, flags) < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

impl Pty {
    /// Takes a copy of an open master side.
    pub fn copy_of(fd: RawFd) -> io::Result<Pty> {
        let copy = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 3) };
        if copy < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Pty { fd: unsafe { OwnedFd::from_raw_fd(copy) } })
    }

    /// Takes over a master side left open for us by the daemon we replace.
    ///
    /// # Safety
    /// `fd` must be open and owned by nothing else in this process.
    pub unsafe fn adopt(fd: RawFd) -> io::Result<Pty> {
        set_cloexec(fd, true)?;
        Ok(Pty { fd: unsafe { OwnedFd::from_raw_fd(fd) } })
    }

    pub fn raw(&self) -> RawFd {
        self.fd.as_raw_fd()
    }

    /// Another handle on the terminal, to read its output or write its input.
    pub fn file(&self) -> io::Result<File> {
        Ok(File::from(self.fd.try_clone()?))
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        let size = libc::winsize {
            ws_row: rows.max(1),
            ws_col: cols.max(1),
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        unsafe { libc::ioctl(self.raw(), libc::TIOCSWINSZ, &size) };
    }

    /// The process group in the terminal's foreground.
    pub fn foreground(&self) -> Option<i32> {
        let group = unsafe { libc::tcgetpgrp(self.raw()) };
        (group > 0).then_some(group)
    }
}

/// Waits until `fd` has output to read or has closed. Reads nothing, so the
/// caller can decide under a lock whether it is still the one to read it.
pub fn wait_readable(fd: RawFd) {
    let mut poll = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
    loop {
        let ready = unsafe { libc::poll(&mut poll, 1, -1) };
        if ready > 0 || (ready < 0 && io::Error::last_os_error().kind() != io::ErrorKind::Interrupted) {
            return;
        }
    }
}

/// Waits for our child `pid` to end. Its exit code, or 1 if a signal ended it.
pub fn wait(pid: u32) -> Option<u32> {
    loop {
        let mut status = 0;
        let got = unsafe { libc::waitpid(pid as libc::pid_t, &mut status, 0) };
        if got < 0 {
            if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return None;
        }
        return Some(if libc::WIFEXITED(status) { libc::WEXITSTATUS(status) as u32 } else { 1 });
    }
}

pub fn signal(pid: u32, signal: libc::c_int) {
    unsafe { libc::kill(pid as libc::pid_t, signal) };
}
