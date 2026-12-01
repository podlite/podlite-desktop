// The quit protocol (plan D-80), apart from Tauri's windows so it is tested without a window system. A quit or an
// update is an attempt with a number; the windows open when it starts are asked one at a time, each answers ready
// or not for that attempt; until every one has said ready no window closes. A refusal, a window gone or made
// meanwhile, or silence stops the attempt and every window goes back to work. A window is silent when it owes the
// shell a step for ANSWER_TIME and has no dialog of the shell open: while a question or the Save dialog is up its
// clock stands. Time is a number of milliseconds given from outside.
use std::collections::{BTreeSet, HashMap, VecDeque};

// how long a window may owe a step; the number is Axona's (restart.rs), Podlite has no measure of its own
pub const ANSWER_TIME: u64 = 10_000;
// how long a quit macOS asks for (Dock, logout) may take in all, dialogs included: macOS waits two minutes at most
pub const SYSTEM_TIME: u64 = 100_000;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Purpose {
    Quit,
    // the user chose to restart into a downloaded update (D-85)
    #[cfg_attr(not(feature = "updater"), allow(dead_code))]
    Update,
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    // nothing to do now
    Pending,
    // ask this window
    Ask { attempt: u64, window: String },
    // every window said ready: the last session is written, then the purpose is carried out
    Go { attempt: u64, purpose: Purpose },
    // the attempt is over and every window goes back to work
    Blocked { attempt: u64, window: Option<String>, reason: String },
    // an answer for another attempt, another window or none asked
    Stale,
}

// what follows the last session once written
#[derive(Debug, PartialEq)]
pub enum Then {
    Exit,
    Install,
}

#[derive(Debug)]
struct Collecting {
    participants: BTreeSet<String>,
    queue: VecDeque<String>,
    asking: Option<String>,
    // since when the window asked owes a step; none while a dialog of the shell is open in it
    owed_since: Option<u64>,
}

#[derive(Debug)]
enum State {
    Idle,
    Collecting(Collecting),
    // every window said ready; the last session is being written or the purpose carried out
    Going(BTreeSet<String>),
    // the session is written and the app ends: nothing stops it any more
    Done,
    // the session is written and the installer runs: macOS's time no longer stops it, only the installer failing does
    Installing,
}

#[derive(Debug)]
pub struct Barrier {
    attempt: u64,
    purpose: Purpose,
    state: State,
    // a quit macOS asked for waits for one answer, by SYSTEM_TIME at most from when it was asked
    system_since: Option<u64>,
    dialogs: HashMap<String, u32>,
}

impl Default for Barrier {
    fn default() -> Self {
        Barrier { attempt: 0, purpose: Purpose::Quit, state: State::Idle, system_since: None, dialogs: HashMap::new() }
    }
}

impl Barrier {
    // during an attempt no window of it closes, the ones that said ready too
    pub fn holds_closes(&self) -> bool {
        !matches!(self.state, State::Idle)
    }

    // the windows an attempt that went was agreed by; the shell checks them against the registry before it writes
    pub fn going_with(&self, attempt: u64) -> Option<BTreeSet<String>> {
        match &self.state {
            State::Going(windows) if attempt == self.attempt => Some(windows.clone()),
            _ => None,
        }
    }

    // a dialog of the shell is open in the window: a command from its keys waits until it closes (plan D-81)
    pub fn has_dialog(&self, window: &str) -> bool {
        self.dialogs.contains_key(window)
    }

    pub fn waits_for_system(&self) -> bool {
        self.system_since.is_some()
    }

    // A quit or an update is asked for. During an attempt it joins that one (a quit macOS asks for adds its time
    // limit); with no window to ask, everything is ready at once.
    pub fn start(&mut self, purpose: Purpose, windows: Vec<String>, from_system: bool, now: u64) -> Outcome {
        if from_system && self.system_since.is_none() {
            self.system_since = Some(now);
        }
        if !matches!(self.state, State::Idle) {
            return Outcome::Pending;
        }
        self.attempt += 1;
        self.purpose = purpose;
        let participants: BTreeSet<String> = windows.iter().cloned().collect();
        let queue: VecDeque<String> = windows.into_iter().collect();
        self.state = State::Collecting(Collecting { participants, queue, asking: None, owed_since: None });
        self.next(now)
    }

    // the next window in the queue is asked, or, with none left, the attempt goes
    fn next(&mut self, now: u64) -> Outcome {
        let State::Collecting(c) = &mut self.state else { return Outcome::Pending };
        match c.queue.pop_front() {
            Some(window) => {
                let open = self.dialogs.get(&window).copied().unwrap_or(0) > 0;
                c.owed_since = if open { None } else { Some(now) };
                c.asking = Some(window.clone());
                Outcome::Ask { attempt: self.attempt, window }
            }
            None => {
                self.state = State::Going(std::mem::take(&mut c.participants));
                Outcome::Go { attempt: self.attempt, purpose: self.purpose }
            }
        }
    }

    fn block(&mut self, window: Option<String>, reason: &str) -> Outcome {
        self.state = State::Idle;
        self.system_since = None;
        Outcome::Blocked { attempt: self.attempt, window, reason: reason.to_string() }
    }

    // the answer of the window asked, for this attempt; anything else is stale
    pub fn answer(&mut self, attempt: u64, window: &str, ready: bool, reason: &str, now: u64) -> Outcome {
        let State::Collecting(c) = &self.state else { return Outcome::Stale };
        if attempt != self.attempt || c.asking.as_deref() != Some(window) {
            return Outcome::Stale;
        }
        if !ready {
            return self.block(Some(window.to_string()), reason);
        }
        self.next(now)
    }

    // A dialog of the shell opens or closes in a window (a message sheet, the Save dialog): while one is open the
    // window's clock stands; when the last closes it owes its next step from then.
    pub fn dialog(&mut self, window: &str, open: bool, now: u64) {
        let count = self.dialogs.entry(window.to_string()).or_insert(0);
        if open {
            *count += 1;
        } else {
            *count = count.saturating_sub(1);
        }
        let none_open = *count == 0;
        if none_open {
            self.dialogs.remove(window);
        }
        if let State::Collecting(c) = &mut self.state {
            if c.asking.as_deref() == Some(window) {
                c.owed_since = if none_open { Some(now) } else { None };
            }
        }
    }

    // the time passes: a window that owes its step too long, or a quit macOS waits for too long, stops the attempt
    pub fn tick(&mut self, now: u64) -> Outcome {
        if let Some(since) = self.system_since {
            let running = matches!(self.state, State::Collecting(_) | State::Going(_));
            if now.saturating_sub(since) >= SYSTEM_TIME && running {
                return self.block(None, "macOS cannot wait longer");
            }
        }
        if let State::Collecting(c) = &self.state {
            if let (Some(window), Some(since)) = (&c.asking, c.owed_since) {
                if now.saturating_sub(since) >= ANSWER_TIME {
                    let window = window.clone();
                    return self.block(Some(window), "no answer");
                }
            }
        }
        Outcome::Pending
    }

    // a window of the attempt is gone before the attempt went: its text may be gone with it
    pub fn gone(&mut self, window: &str) -> Outcome {
        self.dialogs.remove(window);
        match &self.state {
            State::Collecting(c) if c.participants.contains(window) => {
                self.block(Some(window.to_string()), "window closed")
            }
            _ => Outcome::Pending,
        }
    }

    // a window made during the attempt was not asked
    pub fn appeared(&mut self, window: &str) -> Outcome {
        match &self.state {
            State::Collecting(_) => self.block(Some(window.to_string()), "window opened"),
            _ => Outcome::Pending,
        }
    }

    // The last session of an attempt that went is written: what follows, once; nothing for an attempt stopped since.
    // From here macOS's time running out no longer stops it: a quit is decided for good, an update goes to its
    // installer (plan D-85: else the windows could come back to work while the installer already runs).
    pub fn written(&mut self, attempt: u64) -> Option<Then> {
        if attempt != self.attempt || !matches!(self.state, State::Going(_)) {
            return None;
        }
        Some(match self.purpose {
            Purpose::Quit => {
                self.state = State::Done;
                Then::Exit
            }
            Purpose::Update => {
                self.state = State::Installing;
                Then::Install
            }
        })
    }

    // after the attempt went, it could not be carried out (the windows changed, or the installer failed): every window
    // goes back to work
    pub fn failed(&mut self, attempt: u64, reason: &str) -> Outcome {
        if attempt != self.attempt || !matches!(self.state, State::Going(_) | State::Installing) {
            return Outcome::Stale;
        }
        self.block(None, reason)
    }

    // the attempt running now and what it is for, if one runs and is not yet written
    #[cfg_attr(not(feature = "updater"), allow(dead_code))]
    pub fn running(&self) -> Option<(u64, Purpose)> {
        match self.state {
            State::Collecting(_) | State::Going(_) => Some((self.attempt, self.purpose)),
            _ => None,
        }
    }

    // a dialog of the shell is open in some window
    #[cfg_attr(not(feature = "updater"), allow(dead_code))]
    pub fn any_dialog(&self) -> bool {
        !self.dialogs.is_empty()
    }

    // macOS got its answer
    pub fn system_answered(&mut self) {
        self.system_since = None;
    }
}

// Closing one window: the window is asked about its unsaved text, once while it decides; its yes lets one close
// through; its no ends the request, and the next close asks again. During a quit attempt closes are held.
#[derive(Debug, Default)]
pub struct Closes {
    asking: HashMap<String, u64>,
    allowed: std::collections::HashSet<String>,
    next: u64,
}

#[derive(Debug, PartialEq)]
pub enum OnClose {
    // the close goes through
    Let,
    // held, nothing asked
    Hold,
    // held, and the window is asked with this request number
    Ask(u64),
}

#[derive(Debug, PartialEq)]
pub enum OnCloseAnswer {
    // close the window: the next close request goes through
    Close,
    // the window stays and works on
    Stay,
    // the window said yes, but a quit started meanwhile: it stays and works on until the quit asks it
    Blocked,
    // an answer to a request already over, or none
    Stale,
}

impl Closes {
    pub fn requested(&mut self, window: &str, quitting: bool) -> OnClose {
        // a yes given before the quit does not outlive it: after the quit stops the window works on and is asked again
        if quitting {
            self.allowed.remove(window);
            return OnClose::Hold;
        }
        if self.allowed.remove(window) {
            return OnClose::Let;
        }
        if self.asking.contains_key(window) {
            return OnClose::Hold;
        }
        self.next += 1;
        self.asking.insert(window.to_string(), self.next);
        OnClose::Ask(self.next)
    }

    pub fn answered(&mut self, window: &str, request: u64, ok: bool, quitting: bool) -> OnCloseAnswer {
        if self.asking.get(window) != Some(&request) {
            return OnCloseAnswer::Stale;
        }
        self.asking.remove(window);
        match (ok, quitting) {
            (false, _) => OnCloseAnswer::Stay,
            (true, true) => OnCloseAnswer::Blocked,
            (true, false) => {
                self.allowed.insert(window.to_string());
                OnCloseAnswer::Close
            }
        }
    }

    pub fn gone(&mut self, window: &str) {
        self.asking.remove(window);
        self.allowed.remove(window);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ws(names: &[&str]) -> Vec<String> {
        names.iter().map(|n| n.to_string()).collect()
    }

    fn ask(attempt: u64, window: &str) -> Outcome {
        Outcome::Ask { attempt, window: window.into() }
    }

    #[test]
    fn the_windows_are_asked_one_at_a_time_and_the_attempt_goes_once_all_said_ready() {
        let mut b = Barrier::default();
        assert_eq!(b.start(Purpose::Quit, ws(&["w1", "w2"]), false, 0), ask(1, "w1"));
        assert_eq!(b.answer(1, "w2", true, "", 1), Outcome::Stale, "w2 is not asked yet");
        assert_eq!(b.answer(1, "w1", true, "", 1), ask(1, "w2"));
        assert!(b.holds_closes(), "w1 said ready and still does not close");
        assert_eq!(b.answer(1, "w2", true, "", 2), Outcome::Go { attempt: 1, purpose: Purpose::Quit });
        assert!(b.holds_closes());
        assert_eq!(b.going_with(1), Some(["w1".to_string(), "w2".to_string()].into_iter().collect()));
        assert_eq!(b.written(1), Some(Then::Exit));
    }

    #[test]
    fn one_refusal_stops_the_attempt_and_the_windows_that_said_ready_go_back_to_work() {
        let mut b = Barrier::default();
        b.start(Purpose::Quit, ws(&["w1", "w2"]), false, 0);
        b.answer(1, "w1", true, "", 1);
        let blocked = b.answer(1, "w2", false, "cancel", 2);
        assert_eq!(blocked, Outcome::Blocked { attempt: 1, window: Some("w2".into()), reason: "cancel".into() });
        assert!(!b.holds_closes());
        assert_eq!(b.written(1), None, "a stopped attempt writes nothing and does not exit");
    }

    #[test]
    fn a_stale_foreign_or_repeated_answer_does_not_count() {
        let mut b = Barrier::default();
        b.start(Purpose::Quit, ws(&["w1"]), false, 0);
        b.answer(1, "w1", false, "cancel", 1);
        assert_eq!(b.start(Purpose::Quit, ws(&["w1", "w2"]), false, 2), ask(2, "w1"));
        assert_eq!(b.answer(1, "w1", true, "", 3), Outcome::Stale, "an answer to the attempt before");
        assert_eq!(b.answer(2, "w9", true, "", 3), Outcome::Stale, "a window not asked");
        assert_eq!(b.answer(2, "w1", true, "", 3), ask(2, "w2"));
        assert_eq!(b.answer(2, "w1", true, "", 3), Outcome::Stale, "said twice");
    }

    #[test]
    fn a_window_is_silent_only_while_it_owes_a_step_with_no_dialog_open() {
        let mut b = Barrier::default();
        b.start(Purpose::Quit, ws(&["w1", "w2"]), false, 0);
        // w2 waits its turn: not silent however long
        assert_eq!(b.tick(ANSWER_TIME - 1), Outcome::Pending);
        // w1 opens its question: the clock stands as long as it is open
        b.dialog("w1", true, 5_000);
        assert_eq!(b.tick(10 * ANSWER_TIME), Outcome::Pending);
        // the question closed, a Save dialog opened and closed: the step after it is owed from then
        b.dialog("w1", false, 10 * ANSWER_TIME);
        b.dialog("w1", true, 10 * ANSWER_TIME + 10);
        assert_eq!(b.tick(100 * ANSWER_TIME), Outcome::Pending);
        b.dialog("w1", false, 100 * ANSWER_TIME);
        assert_eq!(b.tick(101 * ANSWER_TIME - 1), Outcome::Pending);
        let silent = b.tick(101 * ANSWER_TIME);
        assert_eq!(silent, Outcome::Blocked { attempt: 1, window: Some("w1".into()), reason: "no answer".into() });
        // a late answer after that changes nothing
        assert_eq!(b.answer(1, "w1", true, "", 101 * ANSWER_TIME + 1), Outcome::Stale);
    }

    #[test]
    fn a_window_asked_while_a_sheet_of_its_own_is_open_owes_nothing_until_it_closes() {
        let mut b = Barrier::default();
        b.dialog("w1", true, 0);
        b.start(Purpose::Quit, ws(&["w1"]), false, 0);
        assert_eq!(b.tick(10 * ANSWER_TIME), Outcome::Pending);
        b.dialog("w1", false, 10 * ANSWER_TIME);
        assert!(matches!(b.tick(11 * ANSWER_TIME), Outcome::Blocked { .. }));
    }

    #[test]
    fn a_window_gone_or_made_during_the_attempt_stops_it_even_one_that_said_ready() {
        let mut b = Barrier::default();
        b.start(Purpose::Quit, ws(&["w1", "w2"]), false, 0);
        b.answer(1, "w1", true, "", 1);
        assert!(matches!(b.gone("w1"), Outcome::Blocked { window: Some(ref w), .. } if w == "w1"));
        b.start(Purpose::Quit, ws(&["w1", "w2"]), false, 2);
        assert!(matches!(b.appeared("w3"), Outcome::Blocked { window: Some(ref w), .. } if w == "w3"));
        // outside an attempt windows come and go freely
        assert_eq!(b.gone("w1"), Outcome::Pending);
        assert_eq!(b.appeared("w4"), Outcome::Pending);
    }

    #[test]
    fn with_no_window_it_goes_at_once_and_a_second_request_joins_the_attempt() {
        let mut b = Barrier::default();
        assert_eq!(b.start(Purpose::Quit, vec![], false, 0), Outcome::Go { attempt: 1, purpose: Purpose::Quit });
        assert_eq!(b.start(Purpose::Quit, vec![], false, 1), Outcome::Pending, "the second Quit joins");
        let mut b = Barrier::default();
        b.start(Purpose::Update, ws(&["w1"]), false, 0);
        assert_eq!(b.start(Purpose::Quit, ws(&["w1"]), false, 1), Outcome::Pending, "joins, keeps its purpose");
        b.answer(1, "w1", true, "", 2);
        assert_eq!(b.written(1), Some(Then::Install));
    }

    #[test]
    fn an_update_installs_only_after_the_last_session_is_written_and_a_failure_brings_the_windows_back() {
        let mut b = Barrier::default();
        b.start(Purpose::Update, ws(&["w1"]), false, 0);
        assert_eq!(b.written(1), None, "nothing is written or installed before every window said ready");
        assert_eq!(b.answer(1, "w1", true, "", 1), Outcome::Go { attempt: 1, purpose: Purpose::Update });
        assert_eq!(b.written(1), Some(Then::Install));
        let failed = b.failed(1, "the installer failed");
        assert_eq!(failed, Outcome::Blocked { attempt: 1, window: None, reason: "the installer failed".into() });
        assert!(!b.holds_closes());
        assert_eq!(b.written(1), None, "a late write of that attempt does nothing");
        assert_eq!(b.failed(1, "again"), Outcome::Stale);
    }

    // a quit macOS asks for joins an update; its time can stop the update until the session is written, never
    // after, when the installer may already run
    #[test]
    fn macos_time_stops_an_update_before_its_session_is_written_and_not_after() {
        let mut b = Barrier::default();
        b.start(Purpose::Update, ws(&["w1"]), false, 0);
        assert_eq!(b.start(Purpose::Quit, ws(&["w1"]), true, 10), Outcome::Pending, "the quit joins the update");
        assert_eq!(b.answer(1, "w1", true, "", 20), Outcome::Go { attempt: 1, purpose: Purpose::Update });
        assert!(matches!(b.tick(10 + SYSTEM_TIME), Outcome::Blocked { window: None, .. }), "still writing: stopped");
        assert_eq!(b.written(1), None, "its write then leads nowhere: no installer");

        let mut b = Barrier::default();
        b.start(Purpose::Update, ws(&["w1"]), false, 0);
        b.start(Purpose::Quit, ws(&["w1"]), true, 10);
        b.answer(1, "w1", true, "", 20);
        assert_eq!(b.written(1), Some(Then::Install));
        assert_eq!(b.tick(10 + SYSTEM_TIME), Outcome::Pending, "written: the time no longer stops it");
        assert_eq!(b.tick(10 + 2 * SYSTEM_TIME), Outcome::Pending);
        assert!(b.holds_closes(), "the windows stay held while the installer runs");
        assert_eq!(b.running(), None);
        assert!(
            matches!(b.failed(1, "the installer failed"), Outcome::Blocked { .. }),
            "only the installer failing does"
        );
        assert!(!b.holds_closes());
    }

    #[test]
    fn the_attempt_running_is_told_until_it_is_written() {
        let mut b = Barrier::default();
        assert_eq!(b.running(), None);
        b.start(Purpose::Update, ws(&["w1", "w2"]), false, 0);
        assert_eq!(b.running(), Some((1, Purpose::Update)));
        b.answer(1, "w1", true, "", 1);
        b.answer(1, "w2", true, "", 2);
        assert_eq!(b.running(), Some((1, Purpose::Update)), "going, not yet written");
        b.written(1);
        assert_eq!(b.running(), None);
        assert!(!b.any_dialog());
        b.dialog("w2", true, 3);
        assert!(b.any_dialog());
    }

    #[test]
    fn a_quit_macos_asks_for_stops_after_its_time_dialogs_or_not_also_while_the_session_is_written() {
        let mut b = Barrier::default();
        b.start(Purpose::Quit, ws(&["w1"]), true, 0);
        assert!(b.waits_for_system());
        b.dialog("w1", true, 1);
        assert_eq!(b.tick(SYSTEM_TIME - 1), Outcome::Pending);
        assert!(matches!(b.tick(SYSTEM_TIME), Outcome::Blocked { window: None, .. }));
        assert!(!b.waits_for_system());
        // the time runs out while the session is written: the attempt is stopped and its write leads nowhere
        b.dialog("w1", false, SYSTEM_TIME);
        b.start(Purpose::Quit, ws(&["w1"]), true, 2 * SYSTEM_TIME);
        assert!(matches!(b.answer(2, "w1", true, "", 2 * SYSTEM_TIME + 1), Outcome::Go { .. }));
        assert!(matches!(b.tick(3 * SYSTEM_TIME), Outcome::Blocked { .. }));
        assert_eq!(b.written(2), None);
        // written first: the quit is decided and the time running out after it changes nothing
        b.start(Purpose::Quit, ws(&["w1"]), true, 4 * SYSTEM_TIME);
        assert!(matches!(b.answer(3, "w1", true, "", 4 * SYSTEM_TIME + 1), Outcome::Go { .. }));
        assert_eq!(b.written(3), Some(Then::Exit));
        assert_eq!(b.tick(6 * SYSTEM_TIME), Outcome::Pending);
        assert!(b.holds_closes());
    }

    #[test]
    fn a_close_asks_once_lets_one_close_through_on_yes_and_asks_again_after_no() {
        let mut c = Closes::default();
        assert_eq!(c.requested("w1", false), OnClose::Ask(1));
        assert_eq!(c.requested("w1", false), OnClose::Hold, "no second question while it decides");
        assert_eq!(c.answered("w1", 1, false, false), OnCloseAnswer::Stay);
        assert_eq!(c.answered("w1", 1, true, false), OnCloseAnswer::Stale, "a late answer to the request over");
        assert_eq!(c.requested("w1", false), OnClose::Ask(2), "Cancel, then the next close asks again");
        assert_eq!(c.answered("w1", 2, true, false), OnCloseAnswer::Close);
        assert_eq!(c.requested("w1", false), OnClose::Let, "the close that follows the yes goes through");
        assert_eq!(c.requested("w1", false), OnClose::Ask(3), "once");
    }

    #[test]
    fn a_yes_to_closing_given_before_a_quit_does_not_let_a_later_close_through() {
        let mut c = Closes::default();
        assert_eq!(c.requested("w1", false), OnClose::Ask(1));
        assert_eq!(c.answered("w1", 1, true, false), OnCloseAnswer::Close);
        // the quit starts before the close that follows the yes comes
        assert_eq!(c.requested("w1", true), OnClose::Hold);
        assert_eq!(c.requested("w1", false), OnClose::Ask(2), "after the quit stopped the window is asked again");
    }

    #[test]
    fn during_a_quit_closes_are_held_and_a_yes_given_meanwhile_keeps_the_window() {
        let mut c = Closes::default();
        assert_eq!(c.requested("w1", true), OnClose::Hold);
        assert_eq!(c.requested("w2", false), OnClose::Ask(1));
        assert_eq!(c.answered("w2", 1, true, true), OnCloseAnswer::Blocked);
        assert_eq!(c.requested("w2", false), OnClose::Ask(2), "not let through by the yes the quit stopped");
        c.gone("w2");
        assert_eq!(c.answered("w2", 2, true, false), OnCloseAnswer::Stale);
    }

    #[test]
    fn a_dialog_of_one_window_holds_its_commands_and_not_the_others() {
        let mut b = Barrier::default();
        b.dialog("w1", true, 0);
        assert!(b.has_dialog("w1"));
        assert!(!b.has_dialog("w2"));
        b.dialog("w1", false, 1);
        assert!(!b.has_dialog("w1"), "closed: its commands go again");
    }

    #[test]
    fn no_new_window_comes_while_a_quit_runs_and_one_does_after_it_stopped() {
        let mut b = Barrier::default();
        b.start(Purpose::Quit, ws(&["w1"]), false, 0);
        assert!(b.holds_closes(), "New is refused: holds_closes is what the shell asks");
        b.answer(1, "w1", false, "cancel", 1);
        assert!(!b.holds_closes());
    }
}
