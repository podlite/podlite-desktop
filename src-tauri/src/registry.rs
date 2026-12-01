// The windows of the app as the shell keeps them, apart from Tauri's own windows so it can be tested without a window
// system: their labels, the file each holds, the files being opened or saved into, which window gets a menu command,
// and whether the app is quitting. One file has one window: a second Open of it shows the window that has it.
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq)]
pub enum Claim {
    // the file is the window's document
    Holds,
    // an offer of the file waits for the window to take it
    Offered(u64),
    // the window is saving into the file
    Saving,
    // the window holds the file and is saving into it
    HoldsSaving,
}

#[derive(Debug, Default)]
struct Entry {
    path: Option<PathBuf>,
    // the order windows were last focused in grows with each focus
    focused_at: u64,
}

#[derive(Debug, Default)]
pub struct Registry {
    next_label: u64,
    focus_count: u64,
    windows: BTreeMap<String, Entry>,
    files: HashMap<PathBuf, (String, Claim)>,
    focused: Option<String>,
    quitting: bool,
    // files asked to be opened while a closed window's save still claims them: opened once that save ends
    after_save: Vec<PathBuf>,
}

#[derive(Debug, PartialEq)]
pub enum OpenTo {
    // the file is already open, or being opened: show that window
    Show(String),
    // a closed window is still saving into the file: it is opened when that save ends
    AfterSave,
    // put the file in this window
    Into(String),
    // make a new window for it
    NewWindow,
}

impl Registry {
    // labels are never given twice while the app runs, so a late call for a closed window cannot reach a new one
    pub fn new_label(&mut self) -> String {
        self.next_label += 1;
        format!("w{}", self.next_label)
    }

    pub fn add(&mut self, label: &str) {
        self.windows.entry(label.to_string()).or_default();
    }

    pub fn has(&mut self, label: &str) -> bool {
        self.windows.contains_key(label)
    }

    pub fn labels(&self) -> Vec<String> {
        self.windows.keys().cloned().collect()
    }

    // the file routed to the window and not yet taken or turned down by it: the newest offer, the routing claim first
    pub fn being_opened_in(&self, label: &str) -> Option<PathBuf> {
        self.files
            .iter()
            .filter_map(|(path, (owner, claim))| match claim {
                Claim::Offered(id) if owner == label => Some((*id, path)),
                _ => None,
            })
            .max_by_key(|(id, _)| *id)
            .map(|(_, path)| path.clone())
    }

    // A window is gone: its file and offers are free; the offers it had not taken are given back to be moved to a new
    // window, unless the app is quitting. A save it started keeps its claim until the save ends: the claim lives as long
    // as the operation, not the window.
    pub fn remove(&mut self, label: &str) -> Vec<(PathBuf, u64)> {
        self.windows.remove(label);
        if self.focused.as_deref() == Some(label) {
            self.focused = None;
        }
        let mut waiting = Vec::new();
        self.files.retain(|path, (owner, claim)| {
            if owner != label {
                return true;
            }
            if *claim == Claim::HoldsSaving {
                *claim = Claim::Saving;
            }
            if *claim == Claim::Saving {
                return true;
            }
            if let Claim::Offered(offer) = claim {
                waiting.push((path.clone(), *offer));
            }
            false
        });
        if self.quitting {
            waiting.clear();
        }
        waiting
    }

    pub fn focus(&mut self, label: &str, focused: bool) {
        if focused {
            self.focus_count += 1;
            if let Some(entry) = self.windows.get_mut(label) {
                entry.focused_at = self.focus_count;
                self.focused = Some(label.to_string());
            }
        } else if self.focused.as_deref() == Some(label) {
            self.focused = None;
        }
    }

    // who gets a menu command: the focused window, else the one focused last that still lives, else the only window
    pub fn menu_target(&self) -> Option<String> {
        if let Some(label) = self.focused.as_ref().filter(|l| self.windows.contains_key(*l)) {
            return Some(label.clone());
        }
        let last = self.windows.iter().filter(|(_, e)| e.focused_at > 0).max_by_key(|(_, e)| e.focused_at);
        if let Some((label, _)) = last {
            return Some(label.clone());
        }
        (self.windows.len() == 1).then(|| self.windows.keys().next().unwrap().clone())
    }

    pub fn path_of(&self, label: &str) -> Option<PathBuf> {
        self.windows.get(label).and_then(|e| e.path.clone())
    }

    pub fn owner_of(&self, path: &Path) -> Option<String> {
        self.files.get(path).map(|(owner, _)| owner.clone())
    }

    // Where a file asked from a window goes: the window that has it or is getting it; the asking window if it holds no
    // document and expects none; otherwise a new window.
    pub fn open_to(&self, path: &Path, from: Option<&str>) -> OpenTo {
        if let Some(owner) = self.owner_of(path) {
            return if self.windows.contains_key(&owner) { OpenTo::Show(owner) } else { OpenTo::AfterSave };
        }
        match from {
            Some(label) if self.windows.contains_key(label) && self.is_empty(label) => OpenTo::Into(label.to_string()),
            _ => OpenTo::NewWindow,
        }
    }

    // a window with no document and nothing on its way to it
    pub fn is_empty(&self, label: &str) -> bool {
        self.path_of(label).is_none() && !self.files.values().any(|(owner, _)| owner == label)
    }

    // Claims a file for a window before it is read or written. Refused while another window holds or claims it.
    pub fn claim(&mut self, path: &Path, label: &str, claim: Claim) -> Result<(), String> {
        match self.files.get(path) {
            Some((owner, _)) if owner != label => Err(owner.clone()),
            Some((_, Claim::Holds | Claim::HoldsSaving)) if claim == Claim::Saving => {
                self.files.insert(path.to_path_buf(), (label.to_string(), Claim::HoldsSaving));
                Ok(())
            }
            Some((_, Claim::Holds)) if claim != Claim::Holds => Ok(()),
            _ => {
                self.files.insert(path.to_path_buf(), (label.to_string(), claim));
                Ok(())
            }
        }
    }

    // remembers a file to open once the save that claims it ends (see OpenTo::AfterSave)
    pub fn open_after_save(&mut self, path: &Path) {
        if !self.after_save.iter().any(|p| p == path) {
            self.after_save.push(path.to_path_buf());
        }
    }

    // An offer not taken, or a save that ended or failed: the claim goes, unless the window holds the file. Gives true
    // when the file was waiting to be opened, which the caller does now (not while quitting).
    pub fn release(&mut self, path: &Path, label: &str) -> bool {
        let alive = self.windows.contains_key(label);
        match self.files.get(path) {
            Some((owner, Claim::HoldsSaving)) if owner == label && alive => {
                self.files.insert(path.to_path_buf(), (label.to_string(), Claim::Holds));
            }
            Some((owner, claim)) if owner == label && *claim != Claim::Holds => {
                self.files.remove(path);
            }
            _ => {}
        }
        // a save that ended for a window still open makes it hold the file: a wait for it ends in showing that window
        let waited = self.after_save.iter().position(|p| p == path).is_some_and(|i| {
            self.after_save.remove(i);
            true
        });
        waited && !self.quitting
    }

    // Decides where a file goes and claims it for that window in the same step, so two Opens running together cannot
    // both find one empty window, or both miss one file: a new window gets its label here. Nothing while quitting.
    pub fn route(&mut self, path: &Path, from: Option<&str>) -> Option<OpenTo> {
        if self.quitting {
            return None;
        }
        let to = self.open_to(path, from);
        match &to {
            OpenTo::Into(label) => {
                let _ = self.claim(path, label, Claim::Offered(0));
            }
            OpenTo::NewWindow => {
                let label = self.new_label();
                self.add(&label);
                let _ = self.claim(path, &label, Claim::Offered(0));
                return Some(OpenTo::Into(label));
            }
            _ => {}
        }
        Some(to)
    }

    // the window now holds the file: its former file is free
    pub fn holds(&mut self, label: &str, path: &Path) {
        let Some(entry) = self.windows.get_mut(label) else { return };
        if let Some(old) = entry.path.replace(path.to_path_buf()) {
            if old != path {
                self.files.remove(&old);
            }
        }
        self.files.insert(path.to_path_buf(), (label.to_string(), Claim::Holds));
    }

    // a window still waiting for an offer to be taken: its editor has not shown that document yet
    pub fn waits_for_offer(&self, label: &str) -> bool {
        self.files.values().any(|(owner, claim)| owner == label && matches!(claim, Claim::Offered(_)))
    }

    pub fn quit(&mut self) {
        self.quitting = true;
    }

    // the quit was stopped: files go to windows again
    pub fn unquit(&mut self) {
        self.quitting = false;
    }

    pub fn quitting(&self) -> bool {
        self.quitting
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> PathBuf {
        PathBuf::from(s)
    }

    fn with_windows(n: usize) -> (Registry, Vec<String>) {
        let mut r = Registry::default();
        let labels: Vec<String> = (0..n).map(|_| r.new_label()).collect();
        labels.iter().for_each(|l| r.add(l));
        (r, labels)
    }

    #[test]
    fn labels_are_never_given_twice() {
        let mut r = Registry::default();
        let a = r.new_label();
        r.add(&a);
        r.remove(&a);
        assert_ne!(r.new_label(), a);
    }

    #[test]
    fn a_file_open_or_being_opened_shows_its_window() {
        let (mut r, w) = with_windows(2);
        r.holds(&w[0], &p("/n/a.podlite"));
        assert_eq!(r.open_to(&p("/n/a.podlite"), Some(&w[1])), OpenTo::Show(w[0].clone()));
        // two Opens of one file: the first claims it, the second shows the window it goes to
        assert_eq!(r.open_to(&p("/n/b.podlite"), Some(&w[1])), OpenTo::Into(w[1].clone()));
        r.claim(&p("/n/b.podlite"), &w[1], Claim::Offered(1)).unwrap();
        assert_eq!(r.open_to(&p("/n/b.podlite"), Some(&w[0])), OpenTo::Show(w[1].clone()));
    }

    #[test]
    fn a_window_with_a_document_or_an_offer_on_its_way_sends_a_new_file_to_a_new_window() {
        let (mut r, w) = with_windows(1);
        r.holds(&w[0], &p("/n/a.podlite"));
        assert_eq!(r.open_to(&p("/n/c.podlite"), Some(&w[0])), OpenTo::NewWindow);
        let (mut r, w) = with_windows(1);
        r.claim(&p("/n/a.podlite"), &w[0], Claim::Offered(1)).unwrap();
        assert_eq!(r.open_to(&p("/n/c.podlite"), Some(&w[0])), OpenTo::NewWindow);
    }

    #[test]
    fn save_as_onto_a_file_another_window_holds_is_refused() {
        let (mut r, w) = with_windows(2);
        r.holds(&w[0], &p("/n/a.podlite"));
        r.holds(&w[1], &p("/n/b.podlite"));
        assert_eq!(r.claim(&p("/n/b.podlite"), &w[0], Claim::Saving), Err(w[1].clone()));
        // its own file, or a free one, can be saved into
        assert!(r.claim(&p("/n/a.podlite"), &w[0], Claim::Saving).is_ok());
        assert!(r.claim(&p("/n/c.podlite"), &w[0], Claim::Saving).is_ok());
        r.holds(&w[0], &p("/n/c.podlite"));
        assert_eq!(r.owner_of(&p("/n/a.podlite")), None, "the former file is free");
        assert_eq!(r.owner_of(&p("/n/c.podlite")), Some(w[0].clone()));
    }

    #[test]
    fn a_failed_save_or_an_offer_not_taken_frees_the_file_but_not_one_the_window_holds() {
        let (mut r, w) = with_windows(1);
        r.claim(&p("/n/c.podlite"), &w[0], Claim::Saving).unwrap();
        r.release(&p("/n/c.podlite"), &w[0]);
        assert_eq!(r.owner_of(&p("/n/c.podlite")), None);
        r.holds(&w[0], &p("/n/a.podlite"));
        r.claim(&p("/n/a.podlite"), &w[0], Claim::Saving).unwrap();
        r.release(&p("/n/a.podlite"), &w[0]);
        assert_eq!(r.owner_of(&p("/n/a.podlite")), Some(w[0].clone()));
    }

    #[test]
    fn a_closed_window_gives_back_its_waiting_offers_unless_the_app_quits() {
        let (mut r, w) = with_windows(2);
        r.holds(&w[0], &p("/n/a.podlite"));
        r.claim(&p("/n/b.podlite"), &w[0], Claim::Offered(5)).unwrap();
        assert_eq!(r.remove(&w[0]), vec![(p("/n/b.podlite"), 5)]);
        assert_eq!(r.owner_of(&p("/n/a.podlite")), None);
        r.claim(&p("/n/c.podlite"), &w[1], Claim::Offered(6)).unwrap();
        r.quit();
        assert!(r.remove(&w[1]).is_empty());
    }

    #[test]
    fn a_save_under_way_keeps_its_claim_after_its_window_closes_until_it_ends() {
        let (mut r, w) = with_windows(2);
        r.claim(&p("/n/x.podlite"), &w[0], Claim::Saving).unwrap();
        r.remove(&w[0]);
        assert_eq!(r.claim(&p("/n/x.podlite"), &w[1], Claim::Saving), Err(w[0].clone()));
        assert_eq!(r.open_to(&p("/n/x.podlite"), Some(&w[1])), OpenTo::AfterSave, "there is no window to show");
        // the save of the closed window ends: its claim goes, and no window comes back
        r.release(&p("/n/x.podlite"), &w[0]);
        assert!(!r.has(&w[0]));
        assert!(r.claim(&p("/n/x.podlite"), &w[1], Claim::Saving).is_ok());
    }

    #[test]
    fn opening_a_file_a_closed_window_still_saves_into_waits_for_that_save() {
        let (mut r, w) = with_windows(2);
        r.claim(&p("/n/x.podlite"), &w[0], Claim::Saving).unwrap();
        r.remove(&w[0]);
        assert_eq!(r.open_to(&p("/n/x.podlite"), Some(&w[1])), OpenTo::AfterSave);
        r.open_after_save(&p("/n/x.podlite"));
        r.open_after_save(&p("/n/x.podlite"));
        // the save ends: the file is to be opened, once
        assert!(r.release(&p("/n/x.podlite"), &w[0]));
        assert!(!r.release(&p("/n/x.podlite"), &w[0]));
        assert_eq!(r.open_to(&p("/n/x.podlite"), Some(&w[1])), OpenTo::Into(w[1].clone()), "the empty window takes it");
        // while quitting, nothing opens
        r.claim(&p("/n/y.podlite"), &w[1], Claim::Saving).unwrap();
        r.remove(&w[1]);
        r.open_after_save(&p("/n/y.podlite"));
        r.quit();
        assert!(!r.release(&p("/n/y.podlite"), &w[1]));
    }

    #[test]
    fn a_save_into_the_file_a_window_holds_keeps_it_claimed_if_the_window_closes_meanwhile() {
        let (mut r, w) = with_windows(2);
        r.holds(&w[0], &p("/n/a.podlite"));
        r.claim(&p("/n/a.podlite"), &w[0], Claim::Saving).unwrap();
        r.remove(&w[0]);
        assert_eq!(r.claim(&p("/n/a.podlite"), &w[1], Claim::Saving), Err(w[0].clone()));
        r.release(&p("/n/a.podlite"), &w[0]);
        assert_eq!(r.owner_of(&p("/n/a.podlite")), None);
        // a save that ends for a window still open leaves it holding the file
        r.holds(&w[1], &p("/n/b.podlite"));
        r.claim(&p("/n/b.podlite"), &w[1], Claim::Saving).unwrap();
        r.release(&p("/n/b.podlite"), &w[1]);
        assert_eq!(r.owner_of(&p("/n/b.podlite")), Some(w[1].clone()));
        assert_eq!(r.open_to(&p("/n/b.podlite"), Some(&w[1])), OpenTo::Show(w[1].clone()));
    }

    #[test]
    fn two_opens_together_cannot_put_two_files_in_one_empty_window_or_one_file_in_two() {
        let (mut r, w) = with_windows(1);
        assert_eq!(r.route(&p("/n/a.podlite"), Some(&w[0])), Some(OpenTo::Into(w[0].clone())));
        let second = r.route(&p("/n/b.podlite"), Some(&w[0])).unwrap();
        assert_ne!(second, OpenTo::Into(w[0].clone()), "the empty window is taken by the first");
        assert!(matches!(second, OpenTo::Into(ref l) if l != &w[0]), "a new window: {second:?}");
        assert_eq!(r.route(&p("/n/a.podlite"), None), Some(OpenTo::Show(w[0].clone())));
        r.quit();
        assert_eq!(r.route(&p("/n/c.podlite"), None), None);
    }

    #[test]
    fn a_menu_command_goes_to_the_focused_then_the_last_focused_then_the_only_window() {
        let (mut r, w) = with_windows(3);
        assert_eq!(r.menu_target(), None, "several windows, none focused: nobody");
        r.focus(&w[0], true);
        r.focus(&w[1], true);
        assert_eq!(r.menu_target(), Some(w[1].clone()));
        r.focus(&w[1], false);
        assert_eq!(r.menu_target(), Some(w[1].clone()), "the last focused while none is");
        r.remove(&w[1]);
        assert_eq!(r.menu_target(), Some(w[0].clone()), "the last focused that still lives");
        let (r, w) = with_windows(1);
        assert_eq!(r.menu_target(), Some(w[0].clone()));
    }
}
