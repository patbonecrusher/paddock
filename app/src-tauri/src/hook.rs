//! Registering the Paddock hook in Claude Code's settings file.

use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

/// The Claude Code events the hook listens to.
pub const EVENTS: [&str; 4] = ["Notification", "PostToolUse", "Stop", "UserPromptSubmit"];
const NAME: &str = "paddock-hook";

/// The commands registered for `event` that run the Paddock hook.
fn commands<'a>(settings: &'a Value, event: &str) -> Vec<&'a str> {
    let groups = settings["hooks"][event].as_array();
    groups
        .into_iter()
        .flatten()
        .flat_map(|group| group["hooks"].as_array().into_iter().flatten())
        .filter_map(|hook| hook["command"].as_str())
        .filter(|command| command.contains(NAME))
        .collect()
}

/// The events that do not run the hook yet.
pub fn missing(settings: &Value) -> Vec<&'static str> {
    EVENTS.into_iter().filter(|event| commands(settings, event).is_empty()).collect()
}

/// The hook scripts the settings point at, with `$HOME` and `~` filled in.
pub fn scripts(settings: &Value, home: &Path) -> Vec<PathBuf> {
    let home = home.to_string_lossy();
    let mut found: Vec<PathBuf> = Vec::new();
    for event in EVENTS {
        for command in commands(settings, event) {
            let bare = command.replace(['"', '\''], "");
            let Some(word) = bare.split_whitespace().find(|word| word.ends_with(NAME)) else {
                continue;
            };
            let word = word.replace("${HOME}", &home).replace("$HOME", &home);
            let path = match word.strip_prefix("~/") {
                Some(rest) => Path::new(&*home).join(rest),
                None => PathBuf::from(word),
            };
            if path.is_absolute() && !found.contains(&path) {
                found.push(path);
            }
        }
    }
    found
}

/// The command line that runs the hook at `script`.
pub fn command_for(script: &Path, home: &Path) -> String {
    match script.strip_prefix(home) {
        Ok(rest) => format!("\"$HOME/{}\"", rest.display()),
        Err(_) => format!("\"{}\"", script.display()),
    }
}

fn object<'a>(value: &'a mut Value, what: &str) -> Result<&'a mut Map<String, Value>, String> {
    value.as_object_mut().ok_or(format!("{what} is not a JSON object"))
}

/// Adds `command` to every event that lacks the hook. Everything else in the
/// settings is left as it is. Returns whether anything was added.
pub fn register(settings: &mut Value, command: &str) -> Result<bool, String> {
    let lacking = missing(settings);
    let hooks = object(settings, "the settings file")?.entry("hooks").or_insert_with(|| json!({}));
    let hooks = object(hooks, "its \"hooks\" entry")?;
    for event in &lacking {
        let groups = hooks.entry(*event).or_insert_with(|| json!([]));
        let groups = groups.as_array_mut().ok_or(format!("its \"hooks.{event}\" entry is not a list"))?;
        groups.push(json!({
            "hooks": [{ "type": "command", "command": command, "async": true, "timeout": 5 }]
        }));
    }
    Ok(!lacking.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registers_only_what_is_missing_and_keeps_the_rest() {
        let mut settings = json!({
            "model": "opus",
            "hooks": {
                "Stop": [{ "hooks": [{ "type": "command", "command": "\"$HOME/.local/scripts/paddock-hook\"" }] }],
                "PostToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "lint" }] }]
            }
        });
        assert_eq!(missing(&settings), ["Notification", "PostToolUse", "UserPromptSubmit"]);
        assert!(register(&mut settings, "\"$HOME/.paddock/bin/paddock-hook\"").unwrap());
        assert!(missing(&settings).is_empty());
        assert_eq!(settings["model"], "opus");
        assert_eq!(settings["hooks"]["Stop"].as_array().unwrap().len(), 1);
        let post = settings["hooks"]["PostToolUse"].as_array().unwrap();
        assert_eq!(post.len(), 2);
        assert_eq!(post[0]["hooks"][0]["command"], "lint");
        // A second run changes nothing.
        let before = settings.clone();
        assert!(!register(&mut settings, "other").unwrap());
        assert_eq!(settings, before);
        assert_eq!(
            scripts(&settings, Path::new("/Users/me")),
            [
                PathBuf::from("/Users/me/.paddock/bin/paddock-hook"),
                PathBuf::from("/Users/me/.local/scripts/paddock-hook")
            ]
        );
    }

    #[test]
    fn starts_from_nothing_and_refuses_odd_shapes() {
        let mut settings = json!({});
        assert!(register(&mut settings, "x/paddock-hook").unwrap());
        assert!(missing(&settings).is_empty());
        assert!(register(&mut json!([]), "x").is_err());
        assert!(register(&mut json!({ "hooks": { "Stop": {} } }), "x").is_err());
    }

    #[test]
    fn writes_the_command_relative_to_home() {
        let home = Path::new("/Users/me");
        assert_eq!(command_for(Path::new("/Users/me/.paddock/bin/paddock-hook"), home), "\"$HOME/.paddock/bin/paddock-hook\"");
        assert_eq!(command_for(Path::new("/tmp/p/paddock-hook"), home), "\"/tmp/p/paddock-hook\"");
    }
}
