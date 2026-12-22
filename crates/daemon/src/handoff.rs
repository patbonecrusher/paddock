//! What a daemon leaves for the one that replaces it in place: which open
//! file descriptor is which. The old daemon writes this, then `exec`s the new
//! binary, which finds the descriptors still open and the shells still its
//! children.
//!
//! The format is a promise to older daemons: a new one must keep reading
//! every version it has ever been handed, or refuse it in `--check-handoff`
//! so that the old daemon stays as it is.

use serde::{Deserialize, Serialize};
use std::path::Path;

pub const VERSION: u32 = 1;

#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub struct Handoff {
    pub version: u32,
    /// The listening socket, already bound.
    pub listener: i32,
    /// The lock file, with the lock held.
    pub lock: i32,
    pub sessions: Vec<Entry>,
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub struct Entry {
    pub id: String,
    /// The master side of its terminal.
    pub fd: i32,
    /// The process started in it.
    pub pid: u32,
    /// Claude Code has run in it: without it there now, it has exited, not yet to start.
    #[serde(default)]
    pub seen_claude: bool,
}

pub fn read(path: &Path) -> Result<Handoff, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    let handoff: Handoff = serde_json::from_str(&text).map_err(|e| format!("cannot understand the handoff: {e}"))?;
    if handoff.version != VERSION {
        return Err(format!("handoff version {} is not one this daemon takes", handoff.version));
    }
    Ok(handoff)
}

pub fn write(path: &Path, handoff: &Handoff) -> Result<(), String> {
    let text = serde_json::to_string(handoff).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| format!("cannot write {}: {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_handoff_is_read_back_and_other_versions_are_refused() {
        let path = std::env::temp_dir().join(format!("paddock-handoff-{}.json", std::process::id()));
        let handoff = Handoff {
            version: VERSION,
            listener: 3,
            lock: 4,
            sessions: vec![Entry { id: "ab12cd34".into(), fd: 9, pid: 4242, seen_claude: true }],
        };
        write(&path, &handoff).unwrap();
        assert_eq!(read(&path).unwrap(), handoff);

        std::fs::write(&path, r#"{"version":99,"listener":3,"lock":4,"sessions":[]}"#).unwrap();
        assert!(read(&path).unwrap_err().contains("version 99"));
        std::fs::write(&path, "not json").unwrap();
        assert!(read(&path).is_err());
        std::fs::remove_file(&path).unwrap();
        assert!(read(&path).is_err());
    }
}
