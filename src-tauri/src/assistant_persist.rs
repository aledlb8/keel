//! What the main agent keeps across a restart, in files beside
//! `assistant.json` (never in its own folder, which the agent can edit):
//!
//! - `assistant-reminders.json` — reminders it set, on wall-clock time, so one
//!   that came due while Keel was closed or paused fires once, late, instead
//!   of being lost.
//! - `assistant-panes.json` — the panes it started and the ones it passed a
//!   request to. Without them it couldn't close its own panes after a restart,
//!   and would take their outcomes for the user's.
//! - `assistant-queue.json` — messages still waiting for their turn, reminders
//!   that fired (with when), replies that couldn't reach the phone, the
//!   message being worked on when Keel closed, and the question with buttons
//!   still waiting for a tap. Pane reports are not kept: their screens are
//!   stale by the time Keel is back.
//! - `assistant-log.json` — the activity log the Telegram dialog shows, capped.
//!
//! Every write replaces the whole file atomically, as `keel.json` is written.

use std::path::Path;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::assistant_ask::Question;
use crate::assistant_queue::{Channel, Message};

pub const REMINDERS: &str = "assistant-reminders.json";
pub const PANES: &str = "assistant-panes.json";
pub const QUEUE: &str = "assistant-queue.json";
pub const LOG: &str = "assistant-log.json";

/// A file's contents, or the empty value when it's missing or unreadable.
pub fn load<T: DeserializeOwned + Default>(dir: &Path, name: &str) -> T {
    std::fs::read(dir.join(name))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub fn save<T: Serialize>(dir: &Path, name: &str, value: &T) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|err| err.to_string())?;
    let text = serde_json::to_string_pretty(value).map_err(|err| err.to_string())?;
    crate::store::write_atomic(&dir.join(name), &text)
}

// ---------------------------------------------------------------- reminders

/// A reminder the agent set with `remind_me`. Times are Unix milliseconds,
/// so they mean the same after a restart.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reminder {
    pub id: u64,
    pub note: String,
    /// Seconds between fires.
    pub every: u64,
    /// When it next fires.
    pub due: u64,
    /// When it was set.
    pub set: u64,
    /// Times it still fires, the next one included.
    pub left: u32,
    pub times: u32,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reminders {
    #[serde(default)]
    pub next_id: u64,
    #[serde(default)]
    pub list: Vec<Reminder>,
}

/// Past its time by more than this when it fires, a reminder says it's late.
pub const LATE_AFTER_MS: u64 = 2 * 60 * 1000;

/// A reminder firing: as it stood when it came due, how late it is, and when
/// it fired. Kept with the queue while it waits its turn.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fired {
    pub reminder: Reminder,
    /// Milliseconds past due, when that's more than a moment.
    pub late: Option<u64>,
    /// Unix milliseconds when it fired.
    #[serde(default)]
    pub at: u64,
}

/// Take what's due at `now`. Each reminder fires once however many times it
/// came due meanwhile (a PC that slept, Keel closed or the bot paused), and a
/// repeating one goes on from now, not from when it was due: one late fire,
/// not a burst.
pub fn fire_due(list: &mut Vec<Reminder>, now: u64) -> Vec<Fired> {
    let mut fired = Vec::new();
    for reminder in list.iter_mut().filter(|reminder| reminder.due <= now) {
        let behind = now - reminder.due;
        fired.push(Fired {
            reminder: reminder.clone(),
            late: (behind > LATE_AFTER_MS).then_some(behind),
            at: now,
        });
        reminder.left = reminder.left.saturating_sub(1);
        reminder.due = now + reminder.every * 1000;
    }
    list.retain(|reminder| reminder.left > 0);
    fired
}

// ---------------------------------------------------------------- panes

/// At most this many ids in each set; the oldest go first.
const PANES_LIMIT: usize = 500;

/// The panes the agent started, and the user's panes it passed a request to.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneSets {
    #[serde(default)]
    pub started: Vec<String>,
    #[serde(default)]
    pub handed: Vec<String>,
}

impl PaneSets {
    /// As the window sent them, kept to ids that look like ids, once each.
    pub fn cleaned(self) -> Self {
        let clean = |ids: Vec<String>| {
            let mut out: Vec<String> = Vec::new();
            for id in ids {
                let plausible = !id.is_empty()
                    && id.len() <= 128
                    && id
                        .chars()
                        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | ':'));
                if plausible && !out.contains(&id) {
                    out.push(id);
                }
            }
            let extra = out.len().saturating_sub(PANES_LIMIT);
            out.drain(..extra);
            out
        };
        Self {
            started: clean(self.started),
            handed: clean(self.handed),
        }
    }
}

// ---------------------------------------------------------------- the queue

/// What was still to do when Keel closed.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Unsent {
    #[serde(default)]
    pub messages: Vec<Message>,
    /// Reminders that had fired and were waiting their turn.
    #[serde(default)]
    pub fired: Vec<Fired>,
    /// The same, as a file from before they kept when they fired has them:
    /// their text, already written, with no telling how old.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reminders: Vec<String>,
    /// Replies and notices that didn't reach the phone.
    #[serde(default)]
    pub outbox: Vec<String>,
    /// The message whose turn was running when Keel closed.
    #[serde(default)]
    pub interrupted: Option<Message>,
    /// The question asked with `ask_user` that nobody has answered yet.
    #[serde(default)]
    pub question: Option<Question>,
}

/// A message older than this when Keel is back isn't run: the user has moved
/// on, and "commit it" an evening later could do harm. They're told instead.
/// A reminder that fired this long before isn't acted on either.
pub const REPLAY_MS: u64 = 60 * 60 * 1000;

/// What a restart picks up again.
#[derive(Debug, Default)]
pub struct Restored {
    pub messages: Vec<Message>,
    /// Fired reminders still recent enough to act on, each saying it's late.
    pub fired: Vec<Fired>,
    /// What to tell the phone, including what couldn't be sent before.
    pub outbox: Vec<String>,
    /// What to tell the user in Keel's window, about what they typed there.
    pub notes: Vec<String>,
    /// The question still waiting for a tap, if it isn't too old.
    pub question: Option<Question>,
}

impl Restored {
    /// Said where the message it is about came from.
    fn tell(&mut self, channel: Channel, text: String) {
        match channel {
            Channel::Telegram => self.outbox.push(text),
            Channel::Keel => self.notes.push(text),
        }
    }
}

/// Text, as a reminder of what it said: its first words, in quotes.
fn quoted(text: &str) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = text.chars().take(60).collect();
    if short.chars().count() < text.chars().count() {
        format!("\u{201c}{}\u{2026}\u{201d}", short.trim_end())
    } else {
        format!("\u{201c}{short}\u{201d}")
    }
}

/// A message, as a reminder of what it was: its first words, or what it
/// carried.
fn preview(message: &Message) -> String {
    if message.text.trim().is_empty() {
        return if message.media.iter().any(|item| item.is_audio()) {
            "a voice message".into()
        } else {
            "an image".into()
        };
    }
    quoted(&message.text)
}

/// What the user hears about messages too old to run.
fn too_old(old: &[&Message]) -> Option<String> {
    let first = old.first()?;
    Some(if old.len() == 1 {
        format!(
            "Keel was closed for a while, so I didn't pick up {}. Send it again if it still matters.",
            preview(first)
        )
    } else {
        format!(
            "Keel was closed for a while, so I didn't pick up {} of your messages, starting with {}. Send them again if they still matter.",
            old.len(),
            preview(first)
        )
    })
}

/// What the user hears about recent messages held back because the turn
/// before them was cut off.
fn held_back(held: &[&Message]) -> Option<String> {
    let first = held.first()?;
    Some(if held.len() == 1 {
        format!(
            "Keel closed before I got to {}. I didn't start it, since what I was doing before it was cut off. Send it again if it still needs doing.",
            preview(first)
        )
    } else {
        format!(
            "Keel closed before I got to {} of your messages, starting with {}. I didn't start them, since what I was doing before them was cut off. Send them again if they still need doing.",
            held.len(),
            preview(first)
        )
    })
}

/// Pick up what was left at `now`. Recent messages run, unless the turn
/// before them was cut off: "then commit and push" must not go ahead on
/// half-done work. Those, old ones and the turn that was cut off are
/// mentioned to the user once, where they said them. Recent fired reminders
/// run, saying they're late; older ones are mentioned in Keel's window.
/// Unsent replies go out.
pub fn restore(unsent: Unsent, now: u64) -> Restored {
    let mut restored = Restored {
        outbox: unsent.outbox,
        question: unsent.question.filter(|question| question.is_open(now)),
        ..Restored::default()
    };
    let cut_off = unsent.interrupted.is_some();
    if let Some(cut) = &unsent.interrupted {
        restored.tell(
            cut.channel,
            format!(
                "Keel closed while I was working on {}. Ask again if it still needs doing.",
                preview(cut)
            ),
        );
    }
    let (recent, old): (Vec<Message>, Vec<Message>) = unsent
        .messages
        .into_iter()
        .partition(|message| now.saturating_sub(message.at) <= REPLAY_MS);
    fn said_in(messages: &[Message], channel: Channel) -> Vec<&Message> {
        messages.iter().filter(|m| m.channel == channel).collect()
    }
    for channel in [Channel::Telegram, Channel::Keel] {
        if let Some(text) = too_old(&said_in(&old, channel)) {
            restored.tell(channel, text);
        }
        if cut_off {
            if let Some(text) = held_back(&said_in(&recent, channel)) {
                restored.tell(channel, text);
            }
        }
    }
    if !cut_off {
        restored.messages = recent;
    }
    for mut fired in unsent.fired {
        if now.saturating_sub(fired.at) > REPLAY_MS {
            restored.notes.push(format!(
                "Reminder #{} fired before Keel closed, over an hour ago, so I didn't act on it: {}",
                fired.reminder.id,
                quoted(&fired.reminder.note)
            ));
            continue;
        }
        // It waited out a restart: late, whatever it was when it fired.
        let behind = now.saturating_sub(fired.reminder.due);
        if behind > LATE_AFTER_MS {
            fired.late = Some(behind);
        }
        restored.fired.push(fired);
    }
    for text in unsent.reminders {
        restored.notes.push(format!(
            "A reminder fired before Keel closed and wasn't acted on, as there's no telling how old it is: {}",
            quoted(&text)
        ));
    }
    restored
}

// ---------------------------------------------------------------- the log

/// One line of the activity log.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub id: u64,
    pub at: u64,
    /// `in` from the phone, `out` to it, `tool`, `event` or `error`.
    pub kind: String,
    pub text: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: u64 = 60 * 1000;

    fn reminder(id: u64, every_min: u64, due: u64, left: u32) -> Reminder {
        Reminder {
            id,
            note: format!("check {id}"),
            every: every_min * 60,
            due,
            set: 0,
            left,
            times: left,
        }
    }

    #[test]
    fn a_reminder_that_came_due_while_closed_fires_once_and_late() {
        let start = 1_000_000;
        let mut list = vec![
            reminder(1, 10, start, 6),
            reminder(2, 60, start + 60 * MINUTE, 1),
        ];
        // Keel was closed for three hours.
        let now = start + 180 * MINUTE;
        let fired = fire_due(&mut list, now);
        assert_eq!(fired.len(), 2);
        assert_eq!(fired[0].reminder.id, 1);
        assert_eq!(fired[0].late, Some(180 * MINUTE));
        assert_eq!(fired[1].late, Some(120 * MINUTE));
        // The check-in goes on from now; the one-off is done.
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].left, 5);
        assert_eq!(list[0].due, now + 10 * MINUTE);
        assert!(fire_due(&mut list, now + MINUTE).is_empty());

        // On time is on time.
        let mut list = vec![reminder(3, 5, start, 1)];
        let fired = fire_due(&mut list, start + 1000);
        assert_eq!(fired[0].late, None);
    }

    #[test]
    fn reminders_survive_a_restart() {
        let dir =
            std::env::temp_dir().join(format!("keel-assistant-persist-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let saved = Reminders {
            next_id: 4,
            list: vec![reminder(4, 10, 123, 2)],
        };
        save(&dir, REMINDERS, &saved).unwrap();
        let back: Reminders = load(&dir, REMINDERS);
        assert_eq!(back.next_id, 4);
        assert_eq!(back.list, saved.list);
        // Missing or broken files read as empty.
        let none: Reminders = load(&dir, "nothing.json");
        assert!(none.list.is_empty());
        std::fs::write(dir.join(PANES), "not json").unwrap();
        assert_eq!(load::<PaneSets>(&dir, PANES), PaneSets::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pane_sets_keep_plausible_ids_once() {
        let sets = PaneSets {
            started: vec!["p-1".into(), "p-1".into(), "../../x".into(), String::new()],
            handed: (0..PANES_LIMIT + 3).map(|n| format!("h{n}")).collect(),
        }
        .cleaned();
        assert_eq!(sets.started, ["p-1"]);
        assert_eq!(sets.handed.len(), PANES_LIMIT);
        assert_eq!(sets.handed[0], "h3", "the oldest go first");
    }

    #[test]
    fn a_restart_runs_recent_messages_and_mentions_old_ones() {
        let now = 10 * REPLAY_MS;
        let message = |text: &str, age: u64| Message::new(text.into(), Vec::new(), None, now - age);
        let restored = restore(
            Unsent {
                messages: vec![
                    message("commit and push", 3 * REPLAY_MS),
                    message("run the tests", MINUTE),
                    message("and the linter", 2 * REPLAY_MS),
                ],
                outbox: vec!["Done, tests pass.".into()],
                ..Unsent::default()
            },
            now,
        );
        assert_eq!(restored.messages.len(), 1);
        assert_eq!(restored.messages[0].text, "run the tests");
        assert_eq!(restored.outbox.len(), 2);
        assert_eq!(restored.outbox[0], "Done, tests pass.");
        assert!(restored.outbox[1]
            .contains("2 of your messages, starting with \u{201c}commit and push\u{201d}"));
        assert!(restored.notes.is_empty());
    }

    #[test]
    fn nothing_queued_behind_a_turn_that_was_cut_off_runs() {
        let now = 10 * REPLAY_MS;
        let message = |text: &str, age: u64| Message::new(text.into(), Vec::new(), None, now - age);
        let restored = restore(
            Unsent {
                messages: vec![
                    message("then commit and push", MINUTE),
                    message("and the linter", 2 * REPLAY_MS),
                ],
                interrupted: Some(message("fix the login bug in keel please", 2 * MINUTE)),
                ..Unsent::default()
            },
            now,
        );
        // Bob mustn't commit and push half-done work.
        assert!(restored.messages.is_empty());
        assert_eq!(restored.outbox.len(), 3);
        assert!(restored.outbox[0].starts_with(
            "Keel closed while I was working on \u{201c}fix the login bug in keel please\u{201d}."
        ));
        assert!(restored.outbox[1].contains("didn't pick up \u{201c}and the linter\u{201d}"));
        assert_eq!(
            restored.outbox[2],
            "Keel closed before I got to \u{201c}then commit and push\u{201d}. I didn't start it, since what I was doing before it was cut off. Send it again if it still needs doing."
        );

        // Two held back, one typed in Keel: each is told where it was said.
        let restored = restore(
            Unsent {
                messages: vec![
                    message("then commit", MINUTE),
                    message("and push", MINUTE),
                    message("open a PR", MINUTE).via(Channel::Keel),
                ],
                interrupted: Some(message("fix it", 2 * MINUTE)),
                ..Unsent::default()
            },
            now,
        );
        assert!(restored.messages.is_empty());
        assert!(restored.outbox[1].starts_with(
            "Keel closed before I got to 2 of your messages, starting with \u{201c}then commit\u{201d}."
        ));
        assert_eq!(restored.notes.len(), 1);
        assert!(restored.notes[0].contains("\u{201c}open a PR\u{201d}"));
    }

    #[test]
    fn fired_reminders_keep_when_they_fired_across_a_restart() {
        let now = 10 * REPLAY_MS;
        let fired = |id: u64, due: u64, at: u64| Fired {
            reminder: Reminder {
                set: due - 20 * MINUTE,
                ..reminder(id, 20, due, 1)
            },
            late: None,
            at,
        };
        let text = serde_json::to_string(&Unsent {
            fired: vec![
                // Fired a minute before Keel closed, ten minutes ago.
                fired(1, now - 11 * MINUTE, now - 11 * MINUTE),
                // Fired the evening before.
                fired(2, now - 5 * REPLAY_MS, now - 5 * REPLAY_MS),
            ],
            ..Unsent::default()
        })
        .unwrap();
        assert!(!text.contains("\"reminders\""), "{text}");
        let restored = restore(serde_json::from_str(&text).unwrap(), now);
        assert_eq!(restored.fired.len(), 1);
        assert_eq!(restored.fired[0].reminder.id, 1);
        // It says it's late, as it waited out a restart.
        assert_eq!(restored.fired[0].late, Some(11 * MINUTE));
        assert_eq!(restored.notes.len(), 1);
        assert_eq!(
            restored.notes[0],
            "Reminder #2 fired before Keel closed, over an hour ago, so I didn't act on it: \u{201c}check 2\u{201d}"
        );

        // A file from before reminders kept their time: mentioned, not run.
        let old: Unsent =
            serde_json::from_str(r#"{"reminders":["[Keel] Reminder #3 you set 20 min ago: x"]}"#)
                .unwrap();
        let restored = restore(old, now);
        assert!(restored.fired.is_empty());
        assert!(
            restored.notes[0].contains("\u{201c}[Keel] Reminder #3 you set 20 min ago: x\u{201d}")
        );
    }

    #[test]
    fn what_was_typed_in_keel_is_mentioned_in_keel() {
        let now = 10 * REPLAY_MS;
        let typed = |text: &str, age: u64| {
            Message::new(text.into(), Vec::new(), None, now - age).via(Channel::Keel)
        };
        let restored = restore(
            Unsent {
                messages: vec![
                    typed("old one", 2 * REPLAY_MS),
                    Message::new(
                        "from the phone".into(),
                        Vec::new(),
                        None,
                        now - 3 * REPLAY_MS,
                    ),
                ],
                interrupted: Some(typed("open a PR", MINUTE)),
                ..Unsent::default()
            },
            now,
        );
        assert!(restored.messages.is_empty());
        assert_eq!(restored.outbox.len(), 1);
        assert!(restored.outbox[0].contains("\u{201c}from the phone\u{201d}"));
        assert_eq!(restored.notes.len(), 2);
        assert!(restored.notes[0].contains("working on \u{201c}open a PR\u{201d}"));
        assert!(restored.notes[1].contains("\u{201c}old one\u{201d}"));
    }

    #[test]
    fn a_question_waiting_for_a_tap_survives_a_restart_while_it_is_fresh() {
        let now = 10 * REPLAY_MS;
        let asked = |at: u64| {
            Question::new(
                None,
                "Which branch?".into(),
                vec!["main".into(), "dev".into()],
                Channel::Telegram,
                at,
            )
        };
        let text = serde_json::to_string(&Unsent {
            question: Some(asked(now - MINUTE)),
            ..Unsent::default()
        })
        .unwrap();
        let unsent: Unsent = serde_json::from_str(&text).unwrap();
        assert_eq!(restore(unsent, now).question, Some(asked(now - MINUTE)));
        let stale = Unsent {
            question: Some(asked(now - crate::assistant_ask::OPEN_FOR_MS)),
            ..Unsent::default()
        };
        assert_eq!(restore(stale, now).question, None);
        // A file from before questions has none.
        let old: Unsent = serde_json::from_str(r#"{"outbox":["hi"]}"#).unwrap();
        assert!(old.question.is_none());
    }

    #[test]
    fn previews_are_short() {
        let long = Message::new("word ".repeat(40), Vec::new(), None, 0);
        let shown = preview(&long);
        assert!(shown.ends_with("\u{2026}\u{201d}"));
        assert!(shown.chars().count() < 70);
        let voice = Message::new(
            String::new(),
            vec![crate::telegram::Media {
                kind: crate::telegram::MediaKind::Voice,
                file_id: "v".into(),
                file_name: None,
                mime: None,
                size: None,
                duration: Some(3),
            }],
            None,
            0,
        );
        assert_eq!(preview(&voice), "a voice message");
    }
}
