//! Lessons a project's workers have taught: one line each in
//! `<repository>/.paddock/lessons.md`, added by the coordinator and passed to
//! every new worker. A plain file, so people can read, edit and commit it.

use std::path::{Path, PathBuf};

/// How many lessons a new worker is given: the most recent ones.
pub const PASSED_ON: usize = 15;

const HEADER: &str = "\
# Lessons for workers

<!-- Kept by Paddock (`paddock lesson`). One lesson per line, newest last.
     Each new worker in this project is given the most recent ones. Edit freely. -->
";

pub fn file(root: &Path) -> PathBuf {
    root.join(".paddock").join("lessons.md")
}

/// The lessons in `text`, oldest first.
pub fn parse(text: &str) -> Vec<String> {
    text.lines()
        .filter_map(|line| line.strip_prefix("- "))
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect()
}

pub fn load(root: &Path) -> Vec<String> {
    std::fs::read_to_string(file(root))
        .map(|text| parse(&text))
        .unwrap_or_default()
}

pub fn save(root: &Path, lessons: &[String]) -> Result<(), String> {
    let path = file(root);
    let failed = |e: std::io::Error| format!("cannot write {}: {e}", path.display());
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(failed)?;
    }
    let mut text = String::from(HEADER);
    text.push('\n');
    for lesson in lessons {
        text.push_str("- ");
        text.push_str(lesson);
        text.push('\n');
    }
    std::fs::write(&path, text).map_err(failed)
}

/// A lesson is one line: whitespace, line breaks included, becomes single spaces.
pub fn tidy(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn same(a: &str, b: &str) -> bool {
    let key = |s: &str| {
        s.chars()
            .filter(|c| c.is_alphanumeric())
            .flat_map(char::to_lowercase)
            .collect::<String>()
    };
    key(a) == key(b)
}

/// Adds a lesson unless it is already there. Returns whether it was added.
pub fn add(lessons: &mut Vec<String>, text: &str) -> bool {
    let text = tidy(text);
    if text.is_empty() || lessons.iter().any(|known| same(known, &text)) {
        return false;
    }
    lessons.push(text);
    true
}

/// What a new worker is told, after its task. Always asks for the friction
/// note, which is where the next lessons come from.
pub fn brief(lessons: &[String]) -> String {
    let mut text = String::new();
    let recent = &lessons[lessons.len().saturating_sub(PASSED_ON)..];
    if !recent.is_empty() {
        text.push_str(
            "Lessons from earlier workers on this project. Follow them unless your task says otherwise:\n",
        );
        for lesson in recent {
            text.push_str("- ");
            text.push_str(lesson);
            text.push('\n');
        }
        text.push('\n');
    }
    text.push_str(
        "End your final report with a section headed \"Friction\": what slowed you down, went wrong, \
         or was missing or mistaken in your instructions, in a few short lines. Write \"none\" if nothing did.",
    );
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lessons_round_trip_through_the_file() {
        let root = std::env::temp_dir().join(format!("paddock-lessons-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        assert!(load(&root).is_empty());

        let mut lessons = Vec::new();
        assert!(add(&mut lessons, "Run make test-unit;\n  make test needs a database."));
        assert!(!add(&mut lessons, "run MAKE test-unit; make test needs a database"));
        assert!(!add(&mut lessons, "   "));
        assert!(add(&mut lessons, "Do not push."));
        save(&root, &lessons).unwrap();

        assert_eq!(
            load(&root),
            ["Run make test-unit; make test needs a database.", "Do not push."]
        );
        // What a person adds by hand is read too; other lines are not lessons.
        let path = file(&root);
        let mut text = std::fs::read_to_string(&path).unwrap();
        text.push_str("- Added by hand.\n\nSome note that is not a lesson.\n");
        std::fs::write(&path, text).unwrap();
        assert_eq!(load(&root).len(), 3);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_worker_gets_the_recent_lessons_and_is_asked_for_friction() {
        let none = brief(&[]);
        assert!(!none.contains("Lessons from earlier"));
        assert!(none.contains("Friction"));

        let many: Vec<String> = (1..=20).map(|n| format!("lesson {n}")).collect();
        let text = brief(&many);
        assert!(!text.contains("- lesson 5\n"));
        assert!(text.contains("- lesson 6\n"));
        assert!(text.contains("- lesson 20\n"));
        assert!(text.contains("Friction"));
    }
}
