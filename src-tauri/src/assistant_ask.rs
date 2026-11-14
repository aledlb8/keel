//! One-tap answers. Typing "the second one" on a phone is slow, so the main
//! agent can ask a question with a few short options (`ask_user`): buttons
//! under a Telegram message, or in Keel's window when that's where the user is
//! talking. The tap comes back to the agent as the user's answer to that
//! question, a message of theirs like any other.
//!
//! One question is open at a time. It closes when it is answered, when the
//! user says something else instead, when the agent asks another, when the
//! conversation starts over, or once it is `OPEN_FOR_MS` old; and one that
//! relays a pane's question closes when that pane stops waiting (answered in
//! Keel, or closed), or a late tap would answer whatever the pane shows by
//! then. A tap on a closed one is told "That question is closed" and does
//! nothing. The open question is kept with the queue (`assistant_persist`),
//! so a tap after Keel restarts still counts.
//!
//! Pure, so the rules are tested without Telegram or a window.

use serde::{Deserialize, Serialize};

use crate::assistant_queue::Channel;

pub const MIN_OPTIONS: usize = 2;
pub const MAX_OPTIONS: usize = 6;
/// Longer than this and a button is cut off on a phone.
pub const OPTION_CHARS: usize = 60;
const QUESTION_CHARS: usize = 1000;
/// A question older than this is closed: whatever it was about has moved on.
pub const OPEN_FOR_MS: u64 = 6 * 60 * 60 * 1000;
/// What a tap on a closed question is told.
pub const CLOSED: &str = "That question is closed";
/// What a relayed question's message says once its pane stopped waiting.
pub const PANE_MOVED_ON: &str = "Closed: the agent isn't waiting for this any more.";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    /// Unix milliseconds when it was asked, nudged up to stay unique, so a
    /// button from an older question never matches a newer one.
    pub id: u64,
    pub text: String,
    pub options: Vec<String>,
    pub channel: Channel,
    /// The Telegram message carrying the buttons.
    #[serde(default)]
    pub message_id: Option<i64>,
    pub asked: u64,
    /// The pane whose question this relays, if it does.
    #[serde(default)]
    pub pane: Option<String>,
}

impl Question {
    pub fn new(
        previous: Option<u64>,
        text: String,
        options: Vec<String>,
        channel: Channel,
        now: u64,
    ) -> Self {
        Self {
            id: previous.map_or(now, |id| now.max(id + 1)),
            text,
            options,
            channel,
            message_id: None,
            asked: now,
            pane: None,
        }
    }

    pub fn is_open(&self, now: u64) -> bool {
        now.saturating_sub(self.asked) < OPEN_FOR_MS
    }
}

/// The question and options as the agent gave them, trimmed, or what's wrong
/// with them in words it can fix.
pub fn checked(question: &str, options: &[String]) -> Result<(String, Vec<String>), String> {
    let question = question.trim();
    if question.is_empty() {
        return Err("Give the question as `question`.".into());
    }
    if question.chars().count() > QUESTION_CHARS {
        return Err(format!(
            "Keep the question under {QUESTION_CHARS} characters."
        ));
    }
    let mut clean: Vec<String> = Vec::new();
    for option in options {
        let option = option.split_whitespace().collect::<Vec<_>>().join(" ");
        if option.is_empty() || clean.iter().any(|seen| seen.eq_ignore_ascii_case(&option)) {
            continue;
        }
        if option.chars().count() > OPTION_CHARS {
            return Err(format!(
                "Keep each option under {OPTION_CHARS} characters, so it fits on a button: \"{option}\" is too long."
            ));
        }
        clean.push(option);
    }
    if !(MIN_OPTIONS..=MAX_OPTIONS).contains(&clean.len()) {
        return Err(format!(
            "Give {MIN_OPTIONS} to {MAX_OPTIONS} different options; for anything else, just ask in your reply."
        ));
    }
    Ok((question.to_string(), clean))
}

/// What a Telegram button carries: `q:<question>:<option>`, well inside the
/// 64 bytes Telegram allows.
pub fn button_data(id: u64, index: usize) -> String {
    format!("q:{id}:{index}")
}

pub fn parse_data(data: &str) -> Option<(u64, usize)> {
    let mut parts = data.strip_prefix("q:")?.split(':');
    let id = parts.next()?.parse().ok()?;
    let index = parts.next()?.parse().ok()?;
    parts.next().is_none().then_some((id, index))
}

#[derive(Debug, PartialEq)]
pub enum Tap {
    /// The question it answered, now closed, and the option chosen.
    Answered(Question, String),
    Closed,
}

/// A tap on option `index` of question `id`, from Telegram message `message`
/// (`None` from Keel's window). Answering closes the question. A tap on an
/// older one leaves the open question as it is; an expired one is closed.
pub fn tap(
    open: &mut Option<Question>,
    id: u64,
    index: usize,
    message: Option<i64>,
    now: u64,
) -> Tap {
    let Some(question) = open.take() else {
        return Tap::Closed;
    };
    if !question.is_open(now) {
        return Tap::Closed;
    }
    let same_message = match (message, question.message_id) {
        (Some(tapped), Some(asked)) => tapped == asked,
        _ => true,
    };
    match question.options.get(index) {
        Some(choice) if question.id == id && same_message => {
            let choice = choice.clone();
            Tap::Answered(question, choice)
        }
        _ => {
            *open = Some(question);
            Tap::Closed
        }
    }
}

/// The open question, unless it has expired.
pub fn still_open(open: &Option<Question>, now: u64) -> Option<&Question> {
    open.as_ref().filter(|question| question.is_open(now))
}

/// `pane` stopped waiting: the open question, if it relays that pane's,
/// is closed and handed back, so its buttons can come off the phone.
pub fn close_for_pane(open: &mut Option<Question>, pane: &str) -> Option<Question> {
    if open.as_ref()?.pane.as_deref() == Some(pane) {
        open.take()
    } else {
        None
    }
}

/// A pane id as `ask_user` was given it: one that looks like an id, or none.
pub fn pane_id(given: &str) -> Result<Option<String>, String> {
    let given = given.trim();
    if given.is_empty() {
        return Ok(None);
    }
    let plausible = given.len() <= 128
        && given
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | ':'));
    if plausible {
        Ok(Some(given.to_string()))
    } else {
        Err("Give `pane_id` as a pane id from list_projects, or leave it out.".into())
    }
}

/// What the agent is told when the user taps: their answer, quoting the
/// question it answers, as a message of theirs.
pub fn answer_prompt(question: &Question, choice: &str) -> String {
    let asked = question
        .text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let asked = if asked.chars().count() > 300 {
        format!(
            "{}…",
            asked.chars().take(299).collect::<String>().trim_end()
        )
    } else {
        asked
    };
    format!("[Tapped an answer to your question \u{201c}{asked}\u{201d}]\n\u{201c}{choice}\u{201d}")
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: u64 = 60 * 60 * 1000;

    fn strings(list: &[&str]) -> Vec<String> {
        list.iter().map(|item| (*item).to_string()).collect()
    }

    fn asked(id: u64) -> Question {
        Question {
            message_id: Some(77),
            ..Question::new(
                None,
                "Which branch?".into(),
                strings(&["main", "dev"]),
                Channel::Telegram,
                id,
            )
        }
    }

    #[test]
    fn options_are_two_to_six_short_ones() {
        let (question, options) =
            checked("  Which branch? ", &strings(&[" main ", "dev", "", "Main"])).unwrap();
        assert_eq!(question, "Which branch?");
        assert_eq!(options, ["main", "dev"], "blanks and repeats go");
        assert!(checked("Which?", &strings(&["only"]))
            .unwrap_err()
            .contains("2 to 6"));
        assert!(
            checked("Which?", &strings(&["a", "b", "c", "d", "e", "f", "g"]))
                .unwrap_err()
                .contains("2 to 6")
        );
        assert!(checked("Which?", &["x".repeat(61), "b".into()])
            .unwrap_err()
            .contains("fits on a button"));
        assert!(checked(" ", &strings(&["a", "b"])).is_err());
    }

    #[test]
    fn buttons_name_their_question_and_option() {
        let data = button_data(1_731_600_000_123, 5);
        assert!(data.len() <= 64);
        assert_eq!(parse_data(&data), Some((1_731_600_000_123, 5)));
        for junk in ["", "q:", "q:1", "q:x:1", "q:1:2:3", "z:1:2"] {
            assert_eq!(parse_data(junk), None, "{junk}");
        }
    }

    #[test]
    fn a_tap_answers_the_open_question_once() {
        let now = 10 * HOUR;
        let mut open = Some(asked(now));
        assert_eq!(
            tap(&mut open, now, 1, Some(77), now + 1000),
            Tap::Answered(asked(now), "dev".into())
        );
        assert!(open.is_none());
        // Tapped again: it's closed.
        assert_eq!(tap(&mut open, now, 0, Some(77), now + 2000), Tap::Closed);
    }

    #[test]
    fn older_and_stale_questions_are_closed() {
        let now = 10 * HOUR;
        // A button from a question asked before this one leaves it open.
        let mut open = Some(asked(now));
        assert_eq!(tap(&mut open, now - 5, 0, Some(70), now), Tap::Closed);
        assert_eq!(open, Some(asked(now)));
        // So does a button that isn't on the question's message.
        assert_eq!(tap(&mut open, now, 0, Some(70), now), Tap::Closed);
        assert!(open.is_some());
        // Too old, and it's gone.
        assert!(still_open(&open, now + OPEN_FOR_MS).is_none());
        assert_eq!(
            tap(&mut open, now, 0, Some(77), now + OPEN_FOR_MS),
            Tap::Closed
        );
        assert!(open.is_none());
        // From Keel's window there's no message to match.
        let mut keel = Some(Question {
            channel: Channel::Keel,
            message_id: None,
            ..asked(now)
        });
        assert!(
            matches!(tap(&mut keel, now, 0, None, now), Tap::Answered(_, choice) if choice == "main")
        );
    }

    #[test]
    fn ids_stay_unique_and_the_answer_quotes_the_question() {
        let first = Question::new(None, "a?".into(), strings(&["x", "y"]), Channel::Keel, 500);
        let second = Question::new(
            Some(first.id),
            "b?".into(),
            strings(&["x", "y"]),
            Channel::Keel,
            500,
        );
        assert!(second.id > first.id);
        let prompt = answer_prompt(&asked(1), "dev");
        assert_eq!(
            prompt,
            "[Tapped an answer to your question \u{201c}Which branch?\u{201d}]\n\u{201c}dev\u{201d}"
        );
    }

    #[test]
    fn questions_round_trip() {
        let question = Question {
            pane: Some("p-7".into()),
            ..asked(42)
        };
        let text = serde_json::to_string(&question).unwrap();
        let back: Question = serde_json::from_str(&text).unwrap();
        assert_eq!(back, question);
        // Saved before questions named their pane.
        let old: Question = serde_json::from_str(
            r#"{"id":1,"text":"a?","options":["x","y"],"channel":"telegram","asked":1}"#,
        )
        .unwrap();
        assert_eq!(old.pane, None);
    }

    #[test]
    fn a_relayed_question_closes_when_its_pane_is_answered_in_keel() {
        let now = 10 * HOUR;
        let relayed = Question {
            pane: Some("p-7".into()),
            ..asked(now)
        };
        let mut open = Some(relayed.clone());
        // Another pane moving on leaves it be.
        assert_eq!(close_for_pane(&mut open, "p-8"), None);
        assert!(open.is_some());
        assert_eq!(close_for_pane(&mut open, "p-7"), Some(relayed));
        // A tap after that is on a closed question; it can't press "2"
        // into whatever the pane shows by then.
        assert_eq!(tap(&mut open, now, 1, Some(77), now + 1000), Tap::Closed);
        // A question of Bob's own isn't any pane's.
        let mut own = Some(asked(now));
        assert_eq!(close_for_pane(&mut own, "p-7"), None);
        assert!(own.is_some());
        assert_eq!(close_for_pane(&mut None, "p-7"), None);
    }

    #[test]
    fn pane_ids_given_to_ask_user_look_like_ids() {
        assert_eq!(pane_id(""), Ok(None));
        assert_eq!(pane_id(" p-1_a:2 "), Ok(Some("p-1_a:2".into())));
        assert!(pane_id("../x").is_err());
        assert!(pane_id(&"a".repeat(129)).is_err());
    }
}
