//! Per-session output history: a bounded in-memory buffer for replay on
//! attach, mirrored to a file so it can be shown again after a reboot.

use std::collections::{BTreeMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

/// Raw output kept per session.
pub const CAP: usize = 2 * 1024 * 1024;
/// How far past the cap trimming may run to finish an escape sequence.
const BOUNDARY_SLACK: usize = 4096;

#[derive(Clone, Copy, Default, PartialEq)]
enum Scan {
    #[default]
    Ground,
    Esc,
    Csi,
    /// Inside an OSC, DCS, APC, PM or SOS string.
    Str,
    StrEsc,
}

/// Follows the terminal modes set by an output stream (bracketed paste, mouse
/// reporting, alternate screen, ...). The buffer forgets old output, but a
/// mode set in the forgotten part must still be applied on replay.
#[derive(Clone, Default)]
pub struct Modes {
    scan: Scan,
    params: Vec<u8>,
    /// DEC private modes, `CSI ? n h` / `CSI ? n l`.
    private: BTreeMap<u16, bool>,
    /// Kitty keyboard protocol flag stack, `CSI > n u` / `CSI < n u`.
    kitty: Vec<u16>,
}

impl Modes {
    pub fn feed(&mut self, b: u8) {
        match self.scan {
            Scan::Ground => {
                if b == 0x1b {
                    self.scan = Scan::Esc;
                }
            }
            Scan::Esc | Scan::StrEsc => match b {
                b'[' => {
                    self.params.clear();
                    self.scan = Scan::Csi;
                }
                b']' | b'P' | b'_' | b'^' | b'X' => self.scan = Scan::Str,
                0x1b => self.scan = Scan::Esc,
                // Intermediate bytes: the sequence continues.
                0x20..=0x2f => self.scan = Scan::Esc,
                b'c' => {
                    // Full reset.
                    self.private.clear();
                    self.kitty.clear();
                    self.scan = Scan::Ground;
                }
                _ => self.scan = Scan::Ground,
            },
            Scan::Csi => match b {
                0x20..=0x3f => {
                    if self.params.len() < 64 {
                        self.params.push(b);
                    }
                }
                0x40..=0x7e => {
                    self.dispatch(b);
                    self.scan = Scan::Ground;
                }
                0x1b => self.scan = Scan::Esc,
                0x18 | 0x1a => self.scan = Scan::Ground,
                _ => {}
            },
            Scan::Str => match b {
                0x07 | 0x18 | 0x1a => self.scan = Scan::Ground,
                0x1b => self.scan = Scan::StrEsc,
                _ => {}
            },
        }
    }

    fn dispatch(&mut self, last: u8) {
        let Some((&prefix, rest)) = self.params.split_first() else {
            return;
        };
        let numbers = |bytes: &[u8]| -> Vec<u16> {
            bytes
                .split(|&b| b == b';')
                .filter_map(|n| std::str::from_utf8(n).ok()?.parse().ok())
                .collect()
        };
        match (prefix, last) {
            (b'?', b'h' | b'l') => {
                for mode in numbers(rest) {
                    self.private.insert(mode, last == b'h');
                }
            }
            (b'>', b'u') => {
                if self.kitty.len() < 16 {
                    self.kitty.push(numbers(rest).first().copied().unwrap_or(0));
                }
            }
            (b'<', b'u') => {
                let count = numbers(rest).first().copied().unwrap_or(1).max(1) as usize;
                let keep = self.kitty.len().saturating_sub(count);
                self.kitty.truncate(keep);
            }
            (b'=', b'u') => {
                let flags = numbers(rest).first().copied().unwrap_or(0);
                match self.kitty.last_mut() {
                    Some(top) => *top = flags,
                    None => self.kitty.push(flags),
                }
            }
            _ => {}
        }
    }

    fn in_ground(&self) -> bool {
        self.scan == Scan::Ground
    }

    /// Sequences that put a fresh terminal into the tracked state.
    pub fn prelude(&self) -> Vec<u8> {
        let mut out = Vec::new();
        for (&mode, &on) in &self.private {
            // 2026 is synchronized output: transient, and it would hold back rendering.
            if mode != 2026 {
                out.extend(format!("\x1b[?{mode}{}", if on { 'h' } else { 'l' }).bytes());
            }
        }
        for flags in &self.kitty {
            out.extend(format!("\x1b[>{flags}u").bytes());
        }
        out
    }

    /// Sequences that take a terminal in the tracked state back to defaults.
    fn reset_sequence(&self) -> Vec<u8> {
        let mut out = Vec::new();
        for (&mode, &on) in &self.private {
            if on {
                out.extend(format!("\x1b[?{mode}l").bytes());
            }
        }
        if !self.kitty.is_empty() {
            out.extend(format!("\x1b[<{}u", self.kitty.len()).bytes());
        }
        // Cursor visible, autowrap on, default colors.
        out.extend(b"\x1b[?25h\x1b[?7h\x1b[0m");
        out
    }
}

pub struct Scrollback {
    buf: VecDeque<u8>,
    /// Mode state at the start of `buf`, built from everything trimmed off.
    modes: Modes,
    path: PathBuf,
    file: Option<File>,
    file_len: usize,
}

impl Scrollback {
    /// Opens the history at `path`. If output from an earlier process is
    /// there, it is loaded and closed off with a marker line.
    pub fn open(path: &Path) -> Scrollback {
        let mut sb = Scrollback {
            buf: VecDeque::new(),
            modes: Modes::default(),
            path: path.to_path_buf(),
            file: None,
            file_len: 0,
        };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(mut old) = File::open(path) {
            let len = old.metadata().map(|m| m.len()).unwrap_or(0);
            let _ = old.seek(SeekFrom::Start(len.saturating_sub(2 * CAP as u64)));
            let mut bytes = Vec::new();
            let _ = old.read_to_end(&mut bytes);
            sb.buf.extend(bytes);
            sb.trim();
        }
        if !sb.buf.is_empty() {
            // The old process is gone, so undo whatever modes it left set.
            let mut end = sb.modes.clone();
            sb.buf.iter().for_each(|&b| end.feed(b));
            let mut tail = end.reset_sequence();
            tail.extend(
                "\r\n\x1b[2m── restored: the earlier process ended here ──\x1b[0m\r\n".bytes(),
            );
            sb.buf.extend(tail);
        }
        sb.rewrite();
        sb
    }

    /// Takes up the history of a process that is still running, as the
    /// daemon before us left it with `settle`: no marker, nothing undone.
    pub fn adopt(path: &Path) -> Scrollback {
        let mut sb = Scrollback {
            buf: VecDeque::new(),
            modes: Modes::default(),
            path: path.to_path_buf(),
            file: None,
            file_len: 0,
        };
        // The file starts with the modes then in force, so they are replayed
        // as part of it, and reach the tracker when that part is trimmed off.
        sb.buf.extend(fs::read(path).unwrap_or_default());
        sb.trim();
        sb.rewrite();
        sb
    }

    /// Makes the file say exactly what a new terminal would be shown.
    pub fn settle(&mut self) {
        self.rewrite();
    }

    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend(bytes);
        self.trim();
        if let Some(file) = &mut self.file {
            if file.write_all(bytes).is_err() {
                self.file = None;
                return;
            }
            self.file_len += bytes.len();
            if self.file_len > 2 * CAP + BOUNDARY_SLACK {
                self.rewrite();
            }
        }
    }

    /// Everything a newly attached terminal needs to show the current state.
    pub fn replay(&self) -> Vec<u8> {
        let mut out = self.modes.prelude();
        out.extend(self.buf.iter());
        out
    }

    /// The most recent output, at most `limit` bytes of it.
    pub fn tail(&self, limit: usize) -> Vec<u8> {
        let skip = self.buf.len().saturating_sub(limit);
        self.buf.iter().skip(skip).copied().collect()
    }

    /// Stops mirroring to disk and deletes the file.
    pub fn discard(&mut self) {
        self.file = None;
        let _ = fs::remove_file(&self.path);
    }

    /// Drops the oldest bytes down to the cap, feeding them to the mode
    /// tracker and stopping only between escape sequences and characters.
    fn trim(&mut self) {
        let excess = self.buf.len().saturating_sub(CAP);
        if excess == 0 {
            return;
        }
        let mut dropped = 0;
        while let Some(b) = self.buf.pop_front() {
            self.modes.feed(b);
            dropped += 1;
            if dropped < excess {
                continue;
            }
            if dropped >= excess + BOUNDARY_SLACK {
                self.modes.scan = Scan::Ground;
                break;
            }
            let mid_char = self.buf.front().is_some_and(|&next| next & 0xc0 == 0x80);
            if self.modes.in_ground() && !mid_char {
                break;
            }
        }
    }

    /// Replaces the file with the current replay, then appends from there.
    fn rewrite(&mut self) {
        self.file = None;
        let replay = self.replay();
        let tmp = self.path.with_extension("log.tmp");
        let written = fs::write(&tmp, &replay).and_then(|()| fs::rename(&tmp, &self.path));
        if written.is_ok() {
            self.file = OpenOptions::new().append(true).open(&self.path).ok();
            self.file_len = replay.len();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn modes_after(bytes: &[u8]) -> Modes {
        let mut m = Modes::default();
        bytes.iter().for_each(|&b| m.feed(b));
        m
    }

    #[test]
    fn a_settled_history_is_adopted_as_it_was() {
        let path = std::env::temp_dir().join(format!("paddock-adopt-{}.log", std::process::id()));
        let _ = fs::remove_file(&path);
        let mut old = Scrollback::open(&path);
        old.push(b"\x1b[?2004hprompt$ ");
        // Enough to push the mode off the front of the buffer.
        old.push(&vec![b'x'; CAP + 10]);
        old.push(b"tail");
        let shown = old.replay();
        assert!(shown.starts_with(b"\x1b[?2004h"));
        old.settle();

        let mut new = Scrollback::adopt(&path);
        assert_eq!(new.replay(), shown);
        assert!(!String::from_utf8_lossy(&new.replay()).contains("restored"));
        // And it goes on from there, on disk too.
        new.push(b" more");
        drop(new);
        let again = Scrollback::adopt(&path);
        assert!(again.replay().ends_with(b"tail more"));
        assert!(again.replay().starts_with(b"\x1b[?2004h"));
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn tracks_private_modes_and_kitty_stack() {
        let m = modes_after(b"hi\x1b[?2004h\x1b[?1000;1006h\x1b[?1000l\x1b[>1u\x1b[>3u\x1b[<u");
        assert_eq!(m.prelude(), b"\x1b[?1000l\x1b[?1006h\x1b[?2004h\x1b[>1u");
        assert_eq!(
            m.reset_sequence(),
            b"\x1b[?1006l\x1b[?2004l\x1b[<1u\x1b[?25h\x1b[?7h\x1b[0m"
        );
    }

    #[test]
    fn ignores_mode_text_inside_strings() {
        // An OSC title whose text merely looks like a mode change.
        let m = modes_after(b"\x1b]0;[?2004h and [?1000h\x07");
        assert!(m.prelude().is_empty());
        assert!(m.in_ground());
    }

    #[test]
    fn trimming_keeps_modes_and_cuts_on_a_boundary() {
        let dir = std::env::temp_dir().join(format!("paddock-sb-{}", std::process::id()));
        let path = dir.join("t.log");
        let mut sb = Scrollback::open(&path);
        sb.push(b"\x1b[?2004h");
        // Sized so that the cap falls two bytes into the color sequence.
        let mut filler = b"\x1b[31m".to_vec();
        filler.extend(vec![b'x'; CAP - 6]);
        filler.extend(b"red");
        sb.push(&filler);

        let replay = sb.replay();
        assert!(
            replay.starts_with(b"\x1b[?2004h"),
            "mode set in trimmed output is replayed"
        );
        let body = &replay[b"\x1b[?2004h".len()..];
        assert!(body.starts_with(b"xxx"), "no torn sequence at the cut");
        assert!(replay.ends_with(b"red"));

        drop(sb);
        let restored = Scrollback::open(&path);
        let text = String::from_utf8_lossy(&restored.replay()).into_owned();
        assert!(
            text.contains("red\x1b[?2004l"),
            "restore undoes the dead process's modes"
        );
        assert!(text.contains("restored"));
        let _ = fs::remove_dir_all(dir);
    }
}
