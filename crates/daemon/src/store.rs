//! The list of sessions that must survive the daemon, kept in `sessions.json`.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Record {
    pub id: String,
    pub cwd: String,
    /// Claude Code conversation that was in the foreground when last seen.
    #[serde(default)]
    pub claude_session: Option<String>,
    pub created_at: u64,
    /// For a worker: the session that spawned it.
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    /// The name its Claude Code conversation was last seen to have been given
    /// there. Only a new one replaces `name`, so that a name given in the app
    /// is not taken back a second later.
    #[serde(default)]
    pub claude_name: Option<String>,
    /// One of `paddock_proto::COLORS`, when the user gave it one.
    #[serde(default)]
    pub color: Option<String>,
    /// For a worker whose Claude Code has not come up yet: the task to start it on.
    #[serde(default)]
    pub launch: Option<String>,
    /// For a worker: extra arguments for `claude`.
    #[serde(default)]
    pub claude_args: Vec<String>,
    /// For an extra terminal: the session whose view it is shown in.
    #[serde(default)]
    pub pane_of: Option<String>,
}

#[derive(Serialize, Deserialize, Default)]
struct OnDisk {
    sessions: Vec<Record>,
}

pub struct Store {
    path: PathBuf,
    pub records: Vec<Record>,
    /// True when there was no list on disk at all: a first run.
    pub fresh: bool,
}

impl Store {
    pub fn load(dir: &Path) -> Store {
        let path = dir.join("sessions.json");
        let fresh = !path.exists();
        let records = match fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<OnDisk>(&bytes) {
                Ok(disk) => disk.sessions,
                Err(e) => {
                    // Keep the unreadable file for inspection instead of overwriting it.
                    eprintln!(
                        "paddock-daemon: {} is corrupt ({e}), starting empty",
                        path.display()
                    );
                    let _ = fs::rename(&path, path.with_extension("json.corrupt"));
                    Vec::new()
                }
            },
            Err(_) => Vec::new(),
        };
        Store {
            path,
            records,
            fresh,
        }
    }

    /// Writes the whole list, atomically.
    pub fn save(&self) {
        let disk = OnDisk {
            sessions: self.records.clone(),
        };
        let tmp = self.path.with_extension("json.tmp");
        let result = serde_json::to_vec_pretty(&disk)
            .map_err(std::io::Error::other)
            .and_then(|bytes| fs::write(&tmp, bytes))
            .and_then(|()| fs::rename(&tmp, &self.path));
        if let Err(e) = result {
            eprintln!(
                "paddock-daemon: could not save {}: {e}",
                self.path.display()
            );
        }
    }

    pub fn get(&self, id: &str) -> Option<&Record> {
        self.records.iter().find(|r| r.id == id)
    }

    pub fn get_mut(&mut self, id: &str) -> Option<&mut Record> {
        self.records.iter_mut().find(|r| r.id == id)
    }

    /// Returns whether a record was removed.
    pub fn remove(&mut self, id: &str) -> bool {
        let before = self.records.len();
        self.records.retain(|r| r.id != id);
        if self.records.len() == before {
            return false;
        }
        // Its extra terminals live on: the first one takes its place, and
        // with it the other terminals and any workers.
        let heir = self
            .records
            .iter_mut()
            .find(|r| r.pane_of.as_deref() == Some(id))
            .map(|r| {
                r.pane_of = None;
                r.id.clone()
            });
        for r in &mut self.records {
            if r.pane_of.as_deref() == Some(id) {
                r.pane_of = heir.clone();
            }
            if r.parent.as_deref() == Some(id) && heir.is_some() {
                r.parent = heir.clone();
            }
        }
        true
    }
}
