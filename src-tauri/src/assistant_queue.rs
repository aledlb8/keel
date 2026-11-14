//! What the main agent's worker runs next.
//!
//! Three kinds of work wait for it: what the user said (from the phone or
//! typed in Keel), reminders the agent set itself, and Keel's reports on panes.
//! One turn runs at a time, and a turn can take minutes, so the order matters:
//!
//! - **The user first.** A message from the user runs before any queued
//!   report or reminder, however many are waiting.
//! - **One report per pane.** A newer report about a pane replaces the one
//!   still queued, so ten repaints of the same agent are one turn, not ten.
//! - **No stale questions.** A "waiting for input" report whose pane is no
//!   longer waiting when its turn comes (the user answered it in Keel) is
//!   dropped.
//! - **The user's own panes together.** Several queued reports from panes the
//!   user runs themselves go to the agent as one turn, to sum up in one
//!   message or none.
//! - **Owed outcomes are kept.** How a pane the agent started, or passed the
//!   user's request to, came out is never dropped or folded into a batch, not
//!   even by `/stop`: the agent promised the user that answer. A later outcome of the same pane
//!   replaces it (the newer one says more); a question on the way doesn't.
//!
//! Pure, so the rules are tested without threads, a window or Telegram.

use std::collections::VecDeque;
use std::time::Instant;

use serde::{Deserialize, Serialize};

use crate::assistant_persist::Fired;
use crate::telegram::Media;

/// Whose work a pane is doing, as the window tracks it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Whose {
    /// The agent opened it with `start_agent`.
    Started,
    /// The user opened it, and the agent then passed it the user's request
    /// (`send_to_pane`, or a menu choice), so the agent owes them the outcome.
    Handed,
    /// The user's own, and nothing the agent is waiting on.
    #[default]
    User,
}

impl Whose {
    /// The agent owes the user this pane's outcome.
    pub fn owed(self) -> bool {
        self != Whose::User
    }
}

/// How a handoff the agent started with notes came out: the new pane is open.
pub const HANDOFF: &str = "handoff";
/// The same, when it didn't go through.
pub const HANDOFF_FAILED: &str = "handoffFailed";

/// An agent pane finished, stopped to ask something, or exited; or a handoff
/// the agent started came out.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneEvent {
    /// `done`, `waiting` or `exited`, or `HANDOFF` / `HANDOFF_FAILED`.
    pub kind: String,
    pub pane_id: String,
    pub title: String,
    pub agent: String,
    pub project: String,
    #[serde(default)]
    pub whose: Whose,
    #[serde(default)]
    pub tail: String,
    #[serde(default)]
    pub window_focused: bool,
    /// The pane's folder, for what changed in it. Empty when the window
    /// didn't say.
    #[serde(default)]
    pub cwd: String,
    /// For a handoff, Keel's own line saying how it went.
    #[serde(default)]
    pub detail: String,
}

impl PaneEvent {
    pub fn waiting(&self) -> bool {
        self.kind == "waiting"
    }

    /// How a handoff came out, not news from the pane itself.
    pub fn is_handoff(&self) -> bool {
        self.kind == HANDOFF || self.kind == HANDOFF_FAILED
    }

    /// Finished or exited: how the work came out, not a question on the way.
    pub fn outcome(&self) -> bool {
        !self.waiting() && !self.is_handoff()
    }
}

/// Where the user spoke from, and so where the answer goes: a message typed
/// in Keel is answered in Keel, one from the phone on the phone.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Channel {
    /// Telegram. What a message saved before channels existed came from, as
    /// far as where its answer goes: every answer went to the phone then.
    #[default]
    Telegram,
    /// Keel's own window, the Telegram dialog's composer.
    Keel,
}

/// What the user said and sent.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub text: String,
    #[serde(default)]
    pub media: Vec<Media>,
    /// Photos sent as an album share this and become one turn.
    #[serde(default)]
    pub group: Option<String>,
    /// Unix milliseconds when it arrived, so a restart can tell its age.
    #[serde(default)]
    pub at: u64,
    #[serde(default)]
    pub channel: Channel,
    #[serde(skip, default = "Instant::now")]
    pub received: Instant,
}

impl Message {
    /// A message from the phone; `via` says otherwise.
    pub fn new(text: String, media: Vec<Media>, group: Option<String>, at: u64) -> Self {
        Self {
            text,
            media,
            group,
            at,
            channel: Channel::Telegram,
            received: Instant::now(),
        }
    }

    pub fn via(self, channel: Channel) -> Self {
        Self { channel, ..self }
    }
}

/// One turn for the worker.
#[derive(Debug)]
pub enum Turn {
    User(Message),
    /// A reminder the agent set, firing. Written as its `[Keel]` text when its
    /// turn comes, so "you set it 20 minutes ago" is true then.
    Reminder(Fired),
    /// One pane the agent owes the outcome of, or several of the user's own.
    Panes(Vec<PaneEvent>),
}

#[derive(Debug)]
enum Report {
    Reminder(Fired),
    Pane(PaneEvent),
}

#[derive(Debug, Default)]
pub struct Queue {
    user: VecDeque<Message>,
    keel: VecDeque<Report>,
    /// How many times `/stop` was used. A turn taken before the latest one
    /// is called off, even if it hasn't started its CLI yet.
    stops: u64,
}

impl Queue {
    pub fn len(&self) -> usize {
        self.user.len() + self.keel.len()
    }

    pub fn push_message(&mut self, message: Message) {
        self.user.push_back(message);
    }

    pub fn push_reminder(&mut self, fired: Fired) {
        self.keel.push_back(Report::Reminder(fired));
    }

    /// Queue a pane's report, replacing what's still queued about that pane.
    /// How a handoff came out is a report of its own: it replaces nothing
    /// and nothing replaces it.
    pub fn push_pane(&mut self, mut event: PaneEvent) {
        if event.is_handoff() {
            self.keel.push_back(Report::Pane(event));
            return;
        }
        let mut slot = None;
        let mut index = 0;
        while index < self.keel.len() {
            let Report::Pane(old) = &self.keel[index] else {
                index += 1;
                continue;
            };
            if old.pane_id != event.pane_id || old.is_handoff() {
                index += 1;
                continue;
            }
            let owed_outcome = old.whose.owed() && old.outcome();
            if owed_outcome && event.waiting() {
                // A question after the outcome doesn't settle what's owed.
                index += 1;
                continue;
            }
            if owed_outcome && !event.whose.owed() {
                // Still owed, though the window stopped following the pane.
                event.whose = old.whose;
            }
            let _ = self.keel.remove(index);
            slot.get_or_insert(index);
        }
        let report = Report::Pane(event);
        match slot {
            // Where the replaced one was, so a newer report doesn't wait longer.
            Some(at) => self.keel.insert(at, report),
            None => self.keel.push_back(report),
        }
    }

    /// The other photos of an album, for the turn its first one starts.
    pub fn take_group(&mut self, group: &str) -> Vec<Message> {
        let (same, rest): (VecDeque<Message>, VecDeque<Message>) = self
            .user
            .drain(..)
            .partition(|message| message.group.as_deref() == Some(group));
        self.user = rest;
        same.into()
    }

    /// The next turn. `waiting` says whether a pane is still waiting for
    /// input now.
    pub fn pop(&mut self, waiting: impl Fn(&str) -> bool) -> Option<Turn> {
        if let Some(message) = self.user.pop_front() {
            return Some(Turn::User(message));
        }
        self.keel.retain(|report| match report {
            Report::Pane(event) => !event.waiting() || waiting(&event.pane_id),
            Report::Reminder(_) => true,
        });
        match self.keel.pop_front()? {
            Report::Reminder(fired) => Some(Turn::Reminder(fired)),
            Report::Pane(event) if event.whose.owed() => Some(Turn::Panes(vec![event])),
            Report::Pane(event) => {
                let mut batch = vec![event];
                let mut rest = VecDeque::new();
                for report in self.keel.drain(..) {
                    match report {
                        Report::Pane(other) if !other.whose.owed() => batch.push(other),
                        other => rest.push_back(other),
                    }
                }
                self.keel = rest;
                Some(Turn::Panes(batch))
            }
        }
    }

    /// `/stop`: drop the user's waiting messages, and call off the turn
    /// already taken (`stops` moves on). Keel's own reports stay: how a pane
    /// the agent started came out is owed to the user whatever was stopped,
    /// and a reminder is one the user asked for. Returns how many messages
    /// were dropped.
    pub fn stop(&mut self) -> usize {
        self.stops += 1;
        let count = self.user.len();
        self.user.clear();
        count
    }

    /// Changes with every `/stop`: a turn taken when it read differently has
    /// been called off.
    pub fn stops(&self) -> u64 {
        self.stops
    }

    /// What survives a restart: the user's messages and reminders that have
    /// fired. Pane reports don't: their screens are old by then.
    pub fn lasting(&self) -> (Vec<Message>, Vec<Fired>) {
        let reminders = self
            .keel
            .iter()
            .filter_map(|report| match report {
                Report::Reminder(fired) => Some(fired.clone()),
                Report::Pane(_) => None,
            })
            .collect();
        (self.user.iter().cloned().collect(), reminders)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pane(id: &str, kind: &str, whose: Whose) -> PaneEvent {
        PaneEvent {
            kind: kind.into(),
            pane_id: id.into(),
            title: format!("pane {id}"),
            agent: "Codex".into(),
            project: "keel".into(),
            whose,
            tail: format!("{id} {kind}"),
            window_focused: false,
            cwd: String::new(),
            detail: String::new(),
        }
    }

    fn said(text: &str) -> Message {
        Message::new(text.into(), Vec::new(), None, 0)
    }

    fn reminder(id: u64) -> Fired {
        Fired {
            reminder: crate::assistant_persist::Reminder {
                id,
                note: format!("check {id}"),
                every: 600,
                due: 0,
                set: 0,
                left: 1,
                times: 1,
            },
            late: None,
            at: 0,
        }
    }

    fn always(_: &str) -> bool {
        true
    }

    fn panes(turn: Option<Turn>) -> Vec<(String, String)> {
        match turn {
            Some(Turn::Panes(events)) => events
                .into_iter()
                .map(|event| (event.pane_id, event.kind))
                .collect(),
            other => panic!("expected pane reports, got {other:?}"),
        }
    }

    #[test]
    fn the_user_goes_before_every_report() {
        let mut queue = Queue::default();
        for n in 0..10 {
            queue.push_pane(pane(&format!("p{n}"), "done", Whose::User));
        }
        queue.push_reminder(reminder(1));
        queue.push_message(said("what's running?"));
        assert_eq!(queue.len(), 12);
        assert!(matches!(queue.pop(always), Some(Turn::User(m)) if m.text == "what's running?"));
        // The ten forwarded reports are one turn after it.
        assert_eq!(panes(queue.pop(always)).len(), 10);
        assert!(matches!(queue.pop(always), Some(Turn::Reminder(_))));
        assert!(queue.pop(always).is_none());
    }

    #[test]
    fn reports_about_one_pane_collapse_to_the_latest() {
        let mut queue = Queue::default();
        queue.push_pane(pane("a", "waiting", Whose::User));
        queue.push_pane(pane("b", "done", Whose::User));
        queue.push_pane(pane("a", "done", Whose::User));
        queue.push_pane(pane("a", "exited", Whose::User));
        assert_eq!(queue.len(), 2);
        // The newest about "a", in the place its first report held.
        assert_eq!(
            panes(queue.pop(always)),
            [("a".into(), "exited".into()), ("b".into(), "done".into())]
        );
    }

    #[test]
    fn a_question_already_answered_is_dropped() {
        let mut queue = Queue::default();
        queue.push_pane(pane("a", "waiting", Whose::User));
        queue.push_pane(pane("b", "waiting", Whose::Started));
        queue.push_pane(pane("c", "waiting", Whose::User));
        let still = |id: &str| id == "c";
        assert_eq!(panes(queue.pop(still)), [("c".into(), "waiting".into())]);
        assert!(queue.pop(still).is_none());
    }

    #[test]
    fn owed_outcomes_are_never_dropped_or_batched() {
        let mut queue = Queue::default();
        queue.push_pane(pane("mine", "done", Whose::Started));
        queue.push_pane(pane("theirs", "done", Whose::User));
        // A question after the outcome doesn't replace it.
        queue.push_pane(pane("mine", "waiting", Whose::Started));
        queue.push_pane(pane("handed", "done", Whose::Handed));
        queue.push_pane(pane("theirs-too", "done", Whose::User));
        assert_eq!(queue.len(), 5);

        assert_eq!(panes(queue.pop(always)), [("mine".into(), "done".into())]);
        assert_eq!(
            panes(queue.pop(always)),
            [
                ("theirs".into(), "done".into()),
                ("theirs-too".into(), "done".into())
            ]
        );
        // Answered by now: the question goes, never the outcome before it.
        let answered = |id: &str| id != "mine";
        assert_eq!(
            panes(queue.pop(answered)),
            [("handed".into(), "done".into())]
        );
        assert!(queue.pop(answered).is_none());
    }

    #[test]
    fn a_later_outcome_replaces_an_owed_one_and_stays_owed() {
        let mut queue = Queue::default();
        queue.push_pane(pane("h", "done", Whose::Handed));
        // The window stopped following it once it finished.
        queue.push_pane(pane("h", "exited", Whose::User));
        let Some(Turn::Panes(events)) = queue.pop(always) else {
            panic!("expected the pane");
        };
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, "exited");
        assert_eq!(events[0].whose, Whose::Handed);
    }

    #[test]
    fn a_stop_calls_off_the_turn_already_taken() {
        let mut queue = Queue::default();
        queue.push_message(said("🎤 a voice note, still being transcribed"));
        queue.push_message(said("and then this"));
        let Some(Turn::User(_)) = queue.pop(always) else {
            panic!("the voice note");
        };
        // Taken, but not started: what the worker noted when it took it.
        let taken = queue.stops();
        assert_eq!(queue.stops(), taken, "taking a turn calls nothing off");
        assert_eq!(queue.stop(), 1);
        assert_ne!(queue.stops(), taken, "the voice note is called off");
        assert!(queue.pop(always).is_none());
    }

    #[test]
    fn a_stop_drops_the_users_messages_but_never_an_owed_outcome() {
        let mut queue = Queue::default();
        queue.push_pane(pane("mine", "done", Whose::Started));
        queue.push_pane(pane("handed", "exited", Whose::Handed));
        queue.push_reminder(reminder(4));
        queue.push_message(said("then commit"));
        queue.push_message(said("and push"));
        assert_eq!(queue.stop(), 2);
        assert_eq!(panes(queue.pop(always)), [("mine".into(), "done".into())]);
        assert_eq!(
            panes(queue.pop(always)),
            [("handed".into(), "exited".into())]
        );
        assert!(matches!(queue.pop(always), Some(Turn::Reminder(_))));
        assert!(queue.pop(always).is_none());
    }

    #[test]
    fn how_a_handoff_came_out_is_a_report_of_its_own() {
        let mut queue = Queue::default();
        // The notes turn finished in the pane being handed off…
        queue.push_pane(pane("src", "done", Whose::Started));
        // …then the handoff from it failed.
        queue.push_pane(pane("src", HANDOFF_FAILED, Whose::Started));
        queue.push_pane(pane("src", "exited", Whose::Started));
        assert_eq!(queue.len(), 2);
        assert_eq!(panes(queue.pop(always)), [("src".into(), "exited".into())]);
        assert_eq!(
            panes(queue.pop(always)),
            [("src".into(), HANDOFF_FAILED.into())]
        );
        assert!(!pane("n", HANDOFF, Whose::Started).outcome());
        assert!(pane("n", HANDOFF, Whose::Started).is_handoff());
    }

    #[test]
    fn albums_are_gathered_and_only_lasting_work_is_kept() {
        let mut queue = Queue::default();
        let photo = |text: &str| Message::new(text.into(), Vec::new(), Some("g1".into()), 0);
        queue.push_message(photo("first"));
        queue.push_message(said("unrelated"));
        queue.push_message(photo("second"));
        queue.push_pane(pane("a", "done", Whose::Started));
        queue.push_reminder(reminder(2));

        let (messages, reminders) = queue.lasting();
        assert_eq!(messages.len(), 3);
        assert_eq!(reminders, [reminder(2)]);

        let Some(Turn::User(first)) = queue.pop(always) else {
            panic!("the album's first photo");
        };
        assert_eq!(first.text, "first");
        let rest = queue.take_group("g1");
        assert_eq!(rest.len(), 1);
        assert_eq!(rest[0].text, "second");
        assert_eq!(queue.stop(), 1);
        assert_eq!(queue.len(), 2, "the owed outcome and the reminder stay");
    }

    #[test]
    fn messages_round_trip_without_their_clock() {
        let message = Message::new("commit it".into(), Vec::new(), None, 1_700_000_000_000)
            .via(Channel::Keel);
        let text = serde_json::to_string(&message).unwrap();
        assert!(!text.contains("received"));
        let back: Message = serde_json::from_str(&text).unwrap();
        assert_eq!(back.text, "commit it");
        assert_eq!(back.at, 1_700_000_000_000);
        assert_eq!(back.channel, Channel::Keel);
        // Saved before channels: every answer went to the phone then.
        let old: Message = serde_json::from_str(r#"{"text":"run the tests","at":5}"#).unwrap();
        assert_eq!(old.channel, Channel::Telegram);
    }
}
