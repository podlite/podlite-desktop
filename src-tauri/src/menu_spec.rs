// The menu as data, apart from Tauri so it is tested without a window system (plan D-81): one table feeds the menu
// and the window's key handler. Each command says how it runs — by the shell, as an event to the window, or as a
// ready-made item of the system — and what window it needs. The composition follows the Electron menu (menu.ts of
// 0.9.0) without Import → Markdown. Delete is the window's own: Tauri 2.12.5 has no ready-made
// Delete item, so the window deletes the selection itself.

pub const HOME_PAGE: &str = "https://github.com/podlite/podlite-desktop";
pub const RELEASE_PAGE: &str = "https://github.com/podlite/podlite-desktop/releases";
pub const QUICK_TOUR_PAGE: &str = "https://podlite.org/quick-tour";
pub const SPECIFICATION_PAGE: &str = "https://podlite.org/specification";
pub const BUG_REPORT_URL: &str = "https://github.com/podlite/podlite-desktop/issues";

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Os {
    Mac,
    Windows,
    Linux,
}

pub fn this_os() -> Os {
    if cfg!(target_os = "macos") {
        Os::Mac
    } else if cfg!(target_os = "windows") {
        Os::Windows
    } else {
        Os::Linux
    }
}

// the system's own items, carried out by the menu library and the web view
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Native {
    About,
    HideOthers,
    ShowAll,
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    SelectAll,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Run {
    // the shell does it (lib.rs, run_command)
    Shell,
    // the window does it: the event of this name goes to it
    Event,
    // a ready-made item of the menu library
    Native(Native),
    // a check item kept by the shell
    Check,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Target {
    // no window: the command is the app's (it works with no window open)
    None,
    // the window the command is for; with none, nothing happens
    Window,
    // works with no window; the window it came from, if any, goes along (Open…)
    Source,
}

// a shortcut: Cmd on macOS, Ctrl elsewhere, with Shift or not, and one key: a Latin letter, or «\» or «.»
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Keys {
    pub shift: bool,
    pub key: char,
}

impl Keys {
    pub fn accelerator(&self) -> String {
        let key = self.key.to_ascii_uppercase();
        if self.shift {
            format!("CmdOrCtrl+Shift+{key}")
        } else {
            format!("CmdOrCtrl+{key}")
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Item {
    Command { id: &'static str, label: &'static str, keys: Option<Keys>, run: Run, target: Target },
    Separator,
    // a submenu of commands (File → Export to…)
    Submenu { label: &'static str, items: Vec<Item> },
}

// the commands of a menu's items, those of its submenus among them
fn commands(items: Vec<Item>) -> Vec<Item> {
    items
        .into_iter()
        .flat_map(|item| match item {
            Item::Submenu { items, .. } => commands(items),
            item => vec![item],
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq)]
pub struct MenuSpec {
    pub title: &'static str,
    pub items: Vec<Item>,
    // the Help menu: macOS adds its search field to it
    pub help: bool,
}

pub const NEW: &str = "file-new";
pub const OPEN: &str = "file-open";
pub const CLOSE_WINDOW: &str = "file-close-window";
pub const QUIT: &str = "app-quit";
pub const OPEN_IN_PREVIEW: &str = "view-open-in-preview";
pub const DEVTOOLS: &str = "help-devtools";
// the Edit items on Linux, the app's own commands (plan D-87, S10): the system's ready-made items do nothing there (muda's
// GTK items send keys only with libxdo, and Undo and Redo it does not have). As Electron's roles: Undo, Redo and Select
// All with their shortcuts registered, carried out by the page; Cut, Copy and Paste with the shortcut only shown (the
// page keeps the keys), carried out by the web engine's own editing commands
pub const EDIT_UNDO: &str = "edit-undo";
pub const EDIT_REDO: &str = "edit-redo";
pub const EDIT_SELECT_ALL: &str = "edit-select-all";
pub const EDIT_CUT: &str = "edit-cut";
pub const EDIT_COPY: &str = "edit-copy";
pub const EDIT_PASTE: &str = "edit-paste";
// the shortcut shown beside Cut, Copy and Paste on Linux, not registered (windows.rs show_edit_keys)
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub const SHOWN_ONLY: [(&str, char); 3] = [(EDIT_CUT, 'x'), (EDIT_COPY, 'c'), (EDIT_PASTE, 'v')];
const EDIT_COMMANDS: [&str; 6] = [EDIT_UNDO, EDIT_REDO, EDIT_SELECT_ALL, EDIT_CUT, EDIT_COPY, EDIT_PASTE];

// the web engine's editing command of a Linux Edit item
pub fn editing_command(id: &str) -> Option<&'static str> {
    match id {
        EDIT_CUT => Some("Cut"),
        EDIT_COPY => Some("Copy"),
        EDIT_PASTE => Some("Paste"),
        _ => None,
    }
}

const fn keys(shift: bool, key: char) -> Option<Keys> {
    Some(Keys { shift, key })
}

fn command(id: &'static str, label: &'static str, keys: Option<Keys>, run: Run, target: Target) -> Item {
    Item::Command { id, label, keys, run, target }
}

fn native(label: &'static str, which: Native) -> Item {
    command("", label, None, Run::Native(which), Target::None)
}

// the address a Help item opens
pub fn link_of(id: &str) -> Option<&'static str> {
    match id {
        "help-website" => Some(HOME_PAGE),
        "help-release-notes" => Some(RELEASE_PAGE),
        "help-quick-tour" => Some(QUICK_TOUR_PAGE),
        "help-specification" => Some(SPECIFICATION_PAGE),
        "help-report-issue" => Some(BUG_REPORT_URL),
        _ => None,
    }
}

pub fn menus(os: Os, devtools: bool) -> Vec<MenuSpec> {
    let mac = os == Os::Mac;
    let mut out = Vec::new();
    if mac {
        out.push(MenuSpec {
            title: "podlite",
            items: vec![
                native("About podlite", Native::About),
                Item::Separator,
                native("Hide Others", Native::HideOthers),
                native("Show All", Native::ShowAll),
                Item::Separator,
                // Quit goes through the shell: the system's own Quit ends the app without an exit request (D-79)
                command(QUIT, "Quit podlite", keys(false, 'q'), Run::Shell, Target::None),
            ],
            help: false,
        });
    }
    out.push(MenuSpec {
        title: "File",
        items: vec![
            command(NEW, "New", keys(false, 'n'), Run::Shell, Target::None),
            command(OPEN, "Open", keys(false, 'o'), Run::Shell, Target::Source),
            command("menu-file-save", "Save", keys(false, 's'), Run::Event, Target::Window),
            command("menu-file-save-as", "Save as", keys(true, 's'), Run::Event, Target::Window),
            Item::Separator,
            // the window exports its document (D-84); as in Electron, no shortcut
            Item::Submenu {
                label: "Export to...",
                items: vec![
                    command("exportHtml", "Html", None, Run::Event, Target::Window),
                    command("exportPdf", "Pdf", None, Run::Event, Target::Window),
                ],
            },
            Item::Separator,
            command(CLOSE_WINDOW, "Close Window", keys(false, 'w'), Run::Shell, Target::Window),
        ],
        help: false,
    });
    let edit = if os == Os::Linux {
        vec![
            command(EDIT_UNDO, "Undo", keys(false, 'z'), Run::Event, Target::Window),
            command(EDIT_REDO, "Redo", keys(true, 'z'), Run::Event, Target::Window),
            Item::Separator,
            command(EDIT_CUT, "Cut", None, Run::Shell, Target::Window),
            command(EDIT_COPY, "Copy", None, Run::Shell, Target::Window),
            command(EDIT_PASTE, "Paste", None, Run::Shell, Target::Window),
            command("edit-delete", "Delete", None, Run::Event, Target::Window),
            command(EDIT_SELECT_ALL, "Select All", keys(false, 'a'), Run::Event, Target::Window),
        ]
    } else {
        vec![
            native("Undo", Native::Undo),
            native("Redo", Native::Redo),
            Item::Separator,
            native("Cut", Native::Cut),
            native("Copy", Native::Copy),
            native("Paste", Native::Paste),
            command("edit-delete", "Delete", None, Run::Event, Target::Window),
            native("Select All", Native::SelectAll),
        ]
    };
    out.push(MenuSpec { title: "Edit", items: edit, help: false });
    out.push(MenuSpec {
        title: "View",
        items: vec![
            command("view-preview-toggle", "Toggle Preview", keys(false, '\\'), Run::Event, Target::Window),
            command("view-halfpreview-toggle", "Toggle Half Preview", keys(false, '.'), Run::Event, Target::Window),
            Item::Separator,
            command(OPEN_IN_PREVIEW, "Open Files in Preview", None, Run::Check, Target::None),
        ],
        help: false,
    });
    let mut help = vec![
        command("help-website", "Website", None, Run::Shell, Target::None),
        command("help-release-notes", "Release notes", None, Run::Shell, Target::None),
        command("help-quick-tour", "Podlite Quick Tour", None, Run::Shell, Target::None),
        command("help-specification", "Podlite Specification", None, Run::Shell, Target::None),
        Item::Separator,
    ];
    if devtools {
        help.push(command(DEVTOOLS, "Open DevTools", None, Run::Shell, Target::Window));
    }
    help.push(command("help-report-issue", "Report an Issue...", None, Run::Shell, Target::None));
    if !mac {
        help.push(native("About podlite", Native::About));
    }
    out.push(MenuSpec { title: "Help", items: help, help: true });
    out
}

// the commands the window's key handler may send: the shell's and the window's own with a shortcut, never a
// ready-made item (Undo, Copy and the rest belong to the editor and the system)
pub fn key_commands(os: Os, devtools: bool) -> Vec<(&'static str, Keys)> {
    menus(os, devtools)
        .into_iter()
        .flat_map(|m| commands(m.items))
        .filter_map(|item| match item {
            // the Linux Edit items take their keys through the menu's own accelerators, never from the window's handler
            Item::Command { id, keys: Some(keys), run: Run::Shell | Run::Event, .. }
                if !EDIT_COMMANDS.contains(&id) =>
            {
                Some((id, keys))
            }
            _ => None,
        })
        .collect()
}

// where the menu does not get the key presses while the web view has the focus (measured on Windows in probe D-72),
// the window catches them itself
pub fn key_handler_on(os: Os) -> bool {
    os == Os::Windows
}

pub fn find(os: Os, devtools: bool, id: &str) -> Option<Item> {
    menus(os, devtools)
        .into_iter()
        .flat_map(|m| commands(m.items))
        .find(|item| matches!(item, Item::Command { id: i, .. } if *i == id))
}

// what a command does, decided apart from Tauri (lib.rs run_command carries it out)
#[derive(Debug, PartialEq)]
pub enum Action {
    Nothing,
    ToggleOpenInPreview,
    // the Open dialog, with the window it came from if any
    Open(Option<String>),
    Quit,
    NewWindow,
    Close(String),
    DevTools(String),
    // the event of this name to the window
    Emit(String, &'static str),
    // the web engine's editing command in the window (Linux Edit items)
    Edit(String, &'static str),
    OpenUrl(&'static str),
}

// The state a command is decided in: the window the keys were pressed in (none for a menu click), the menu's target,
// whether a quit runs, whether the window the keys came from has a dialog open.
pub struct Context<'a> {
    pub source: Option<&'a str>,
    pub menu_target: Option<&'a str>,
    pub quit_running: bool,
    pub source_has_dialog: bool,
    // the window the command goes to has a dialog open
    pub target_has_dialog: bool,
}

pub fn decide(os: Os, devtools: bool, id: &str, from_keys: bool, cx: &Context) -> Action {
    let Some(Item::Command { id, run, target, .. }) = find(os, devtools, id) else { return Action::Nothing };
    // a shortcut the window caught: only the table's keyed commands, and none while a dialog of that window is open
    if from_keys && (cx.source_has_dialog || !key_commands(os, devtools).iter().any(|(k, _)| *k == id)) {
        return Action::Nothing;
    }
    let window = || cx.source.or(cx.menu_target).map(String::from);
    match (id, run, target) {
        (_, Run::Native(_), _) => Action::Nothing,
        (_, Run::Check, _) => Action::ToggleOpenInPreview,
        (OPEN, _, _) => Action::Open(window()),
        (QUIT, _, _) => Action::Quit,
        // no window comes while a quit runs: it would stop the quit (D-80)
        (NEW, _, _) if cx.quit_running => Action::Nothing,
        (NEW, _, _) => Action::NewWindow,
        // an Edit item does not reach a window under its dialog
        (_, _, Target::Window) if EDIT_COMMANDS.contains(&id) && cx.target_has_dialog => Action::Nothing,
        (_, _, Target::Window) => match (id, window()) {
            (_, None) => Action::Nothing,
            (_, Some(w)) if editing_command(id).is_some() => Action::Edit(w, editing_command(id).unwrap_or_default()),
            (CLOSE_WINDOW, Some(w)) => Action::Close(w),
            (DEVTOOLS, Some(w)) => Action::DevTools(w),
            (_, Some(w)) => match run {
                Run::Event => Action::Emit(w, id),
                _ => Action::Nothing,
            },
        },
        _ => link_of(id).map(Action::OpenUrl).unwrap_or(Action::Nothing),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // the menu as a list of «Menu / Item» lines (a submenu's as «Menu / Submenu / Item»), separators left out
    fn lines(os: Os, devtools: bool) -> Vec<String> {
        fn of(path: &str, items: &[Item], out: &mut Vec<String>) {
            for item in items {
                match item {
                    Item::Command { label, .. } => out.push(format!("{path} / {label}")),
                    Item::Submenu { label, items } => of(&format!("{path} / {label}"), items, out),
                    Item::Separator => {}
                }
            }
        }
        let mut out = Vec::new();
        for m in menus(os, devtools) {
            of(m.title, &m.items, &mut out);
        }
        out
    }

    // Electron's menu.ts of 0.9.0, as it shows on each system, without Import → Markdown
    fn electron(os: Os) -> Vec<String> {
        let mut out = Vec::new();
        if os == Os::Mac {
            out.extend([
                "podlite / About podlite",
                "podlite / Hide Others",
                "podlite / Show All",
                "podlite / Quit podlite",
            ]);
        }
        out.extend([
            "File / New",
            "File / Open",
            "File / Save",
            "File / Save as",
            "File / Export to... / Html",
            "File / Export to... / Pdf",
            "File / Close Window",
        ]);
        out.extend([
            "Edit / Undo",
            "Edit / Redo",
            "Edit / Cut",
            "Edit / Copy",
            "Edit / Paste",
            "Edit / Delete",
            "Edit / Select All",
        ]);
        out.extend(["View / Toggle Preview", "View / Toggle Half Preview", "View / Open Files in Preview"]);
        out.extend([
            "Help / Website",
            "Help / Release notes",
            "Help / Podlite Quick Tour",
            "Help / Podlite Specification",
        ]);
        out.extend(["Help / Open DevTools", "Help / Report an Issue..."]);
        if os != Os::Mac {
            out.push("Help / About podlite");
        }
        out.into_iter().map(String::from).collect()
    }

    #[test]
    fn the_menu_is_electrons_on_each_system_with_its_named_exceptions() {
        for os in [Os::Mac, Os::Windows, Os::Linux] {
            let mut expected = electron(os);
            assert_eq!(lines(os, true), expected, "{os:?} with the devtools feature");
            expected.retain(|l| l != "Help / Open DevTools");
            assert_eq!(lines(os, false), expected, "{os:?} without it");
        }
    }

    #[test]
    fn the_shortcuts_are_electrons() {
        let shortcuts: Vec<(String, String)> = menus(Os::Mac, true)
            .iter()
            .flat_map(|m| m.items.iter())
            .filter_map(|i| match i {
                Item::Command { label, keys: Some(k), .. } => Some((label.to_string(), k.accelerator())),
                _ => None,
            })
            .collect();
        let expected = [
            ("Quit podlite", "CmdOrCtrl+Q"),
            ("New", "CmdOrCtrl+N"),
            ("Open", "CmdOrCtrl+O"),
            ("Save", "CmdOrCtrl+S"),
            ("Save as", "CmdOrCtrl+Shift+S"),
            ("Close Window", "CmdOrCtrl+W"),
            ("Toggle Preview", "CmdOrCtrl+\\"),
            ("Toggle Half Preview", "CmdOrCtrl+."),
        ];
        assert_eq!(shortcuts, expected.map(|(l, a)| (l.to_string(), a.to_string())));
    }

    #[test]
    fn the_events_carry_the_names_the_window_listens_to() {
        let events: Vec<&str> = menus(Os::Mac, true)
            .into_iter()
            .flat_map(|m| commands(m.items))
            .filter_map(|i| match i {
                Item::Command { id, run: Run::Event, .. } => Some(id),
                _ => None,
            })
            .collect();
        // the names App.tsx listens to
        assert_eq!(
            events,
            [
                "menu-file-save",
                "menu-file-save-as",
                "exportHtml",
                "exportPdf",
                "edit-delete",
                "view-preview-toggle",
                "view-halfpreview-toggle"
            ]
        );
    }

    #[test]
    fn the_key_handler_takes_the_apps_commands_only_and_runs_where_the_menu_misses_keys() {
        let ids: Vec<&str> = key_commands(Os::Windows, true).into_iter().map(|(id, _)| id).collect();
        assert_eq!(
            ids,
            [
                NEW,
                OPEN,
                "menu-file-save",
                "menu-file-save-as",
                CLOSE_WINDOW,
                "view-preview-toggle",
                "view-halfpreview-toggle"
            ]
        );
        // Quit is a macOS menu item; Undo and the other system items are never the handler's; nor is the editor's search
        assert!(key_commands(Os::Mac, true).iter().all(|(_, k)| k.key != 'f' && k.key != 'z'));
        assert!(key_handler_on(Os::Windows));
        assert!(!key_handler_on(Os::Mac));
        assert!(!key_handler_on(Os::Linux));
    }

    #[test]
    fn each_help_item_opens_its_own_address_and_open_takes_its_source() {
        assert_eq!(link_of("help-website"), Some("https://github.com/podlite/podlite-desktop"));
        assert_eq!(link_of("help-release-notes"), Some("https://github.com/podlite/podlite-desktop/releases"));
        assert_eq!(link_of("help-quick-tour"), Some("https://podlite.org/quick-tour"));
        assert_eq!(link_of("help-specification"), Some("https://podlite.org/specification"));
        assert_eq!(link_of("help-report-issue"), Some("https://github.com/podlite/podlite-desktop/issues"));
        assert_eq!(link_of(NEW), None);
        assert!(matches!(find(Os::Mac, true, OPEN), Some(Item::Command { target: Target::Source, .. })));
        assert!(matches!(
            find(Os::Mac, true, OPEN_IN_PREVIEW),
            Some(Item::Command { target: Target::None, run: Run::Check, .. })
        ));
        assert!(matches!(find(Os::Mac, true, DEVTOOLS), Some(Item::Command { target: Target::Window, .. })));
        assert_eq!(find(Os::Mac, false, DEVTOOLS), None);
    }

    fn cx<'a>(source: Option<&'a str>, menu_target: Option<&'a str>) -> Context<'a> {
        Context { source, menu_target, quit_running: false, source_has_dialog: false, target_has_dialog: false }
    }

    #[test]
    fn commands_are_decided_by_their_kind_and_window() {
        let none = cx(None, None);
        let a = cx(None, Some("w1"));
        assert_eq!(decide(Os::Mac, true, NEW, false, &none), Action::NewWindow, "New with no window");
        assert_eq!(
            decide(Os::Mac, true, "help-website", false, &none),
            Action::OpenUrl(HOME_PAGE),
            "Help with no window"
        );
        assert_eq!(decide(Os::Mac, true, "help-report-issue", false, &a), Action::OpenUrl(BUG_REPORT_URL));
        assert_eq!(decide(Os::Mac, true, DEVTOOLS, false, &none), Action::Nothing, "DevTools with no window");
        assert_eq!(decide(Os::Mac, true, DEVTOOLS, false, &a), Action::DevTools("w1".into()));
        assert_eq!(decide(Os::Mac, false, DEVTOOLS, false, &a), Action::Nothing, "no devtools feature, no command");
        assert_eq!(
            decide(Os::Mac, true, "menu-file-save", false, &none),
            Action::Nothing,
            "a window command with none"
        );
        assert_eq!(decide(Os::Mac, true, "menu-file-save", false, &a), Action::Emit("w1".into(), "menu-file-save"));
        assert_eq!(decide(Os::Mac, true, "edit-delete", false, &a), Action::Emit("w1".into(), "edit-delete"));
        assert_eq!(decide(Os::Mac, true, CLOSE_WINDOW, false, &a), Action::Close("w1".into()));
        assert_eq!(decide(Os::Mac, true, OPEN_IN_PREVIEW, false, &none), Action::ToggleOpenInPreview);
        assert_eq!(decide(Os::Mac, true, QUIT, false, &none), Action::Quit);
        assert_eq!(decide(Os::Mac, true, "no-such-id", false, &a), Action::Nothing);
    }

    #[test]
    fn open_takes_the_window_the_keys_came_from_and_works_with_none() {
        assert_eq!(decide(Os::Windows, true, OPEN, true, &cx(Some("w2"), Some("w1"))), Action::Open(Some("w2".into())));
        assert_eq!(decide(Os::Mac, true, OPEN, false, &cx(None, Some("w1"))), Action::Open(Some("w1".into())));
        assert_eq!(decide(Os::Mac, true, OPEN, false, &cx(None, None)), Action::Open(None));
    }

    #[test]
    fn no_new_window_while_a_quit_runs() {
        let quitting = Context { quit_running: true, ..cx(None, Some("w1")) };
        assert_eq!(decide(Os::Mac, true, NEW, false, &quitting), Action::Nothing);
        assert_eq!(decide(Os::Mac, true, NEW, false, &cx(None, Some("w1"))), Action::NewWindow);
    }

    #[test]
    fn a_shortcut_from_a_window_with_a_dialog_or_of_another_kind_does_nothing() {
        let busy = Context { source_has_dialog: true, ..cx(Some("w1"), Some("w2")) };
        assert_eq!(decide(Os::Windows, true, "menu-file-save", true, &busy), Action::Nothing, "its dialog is open");
        let other = cx(Some("w2"), Some("w1"));
        assert_eq!(
            decide(Os::Windows, true, "menu-file-save", true, &other),
            Action::Emit("w2".into(), "menu-file-save")
        );
        // a key-sent id that has no shortcut, or is the system's, is not run
        assert_eq!(decide(Os::Windows, true, "help-website", true, &other), Action::Nothing);
        assert_eq!(decide(Os::Windows, true, OPEN_IN_PREVIEW, true, &other), Action::Nothing);
    }

    #[test]
    fn linux_edit_items_are_the_apps_own_the_others_the_systems() {
        let edit = |os| menus(os, false).into_iter().find(|m| m.title == "Edit").unwrap().items;
        let linux: Vec<_> = edit(Os::Linux)
            .into_iter()
            .filter_map(|i| match i {
                Item::Command { id, keys, run, target: Target::Window, .. } => {
                    Some((id, keys.map(|k| (k.shift, k.key)), run))
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            linux,
            vec![
                (EDIT_UNDO, Some((false, 'z')), Run::Event),
                (EDIT_REDO, Some((true, 'z')), Run::Event),
                (EDIT_CUT, None, Run::Shell),
                (EDIT_COPY, None, Run::Shell),
                (EDIT_PASTE, None, Run::Shell),
                ("edit-delete", None, Run::Event),
                (EDIT_SELECT_ALL, Some((false, 'a')), Run::Event),
            ]
        );
        for os in [Os::Mac, Os::Windows] {
            let natives =
                edit(os).into_iter().filter(|i| matches!(i, Item::Command { run: Run::Native(_), .. })).count();
            assert_eq!(natives, 6, "{os:?} keeps the system's Edit items");
        }
        // their keys go through the menu, never through the window's own handler
        for os in [Os::Linux, Os::Mac, Os::Windows] {
            assert!(!key_commands(os, true).iter().any(|(id, _)| EDIT_COMMANDS.contains(id)));
        }
    }

    #[test]
    fn a_linux_edit_item_goes_to_its_window_and_not_under_its_dialog() {
        let cx = |target_has_dialog| Context {
            source: None,
            menu_target: Some("w2"),
            quit_running: false,
            source_has_dialog: false,
            target_has_dialog,
        };
        assert_eq!(decide(Os::Linux, false, EDIT_COPY, false, &cx(false)), Action::Edit("w2".into(), "Copy"));
        assert_eq!(decide(Os::Linux, false, EDIT_CUT, false, &cx(false)), Action::Edit("w2".into(), "Cut"));
        assert_eq!(decide(Os::Linux, false, EDIT_PASTE, false, &cx(false)), Action::Edit("w2".into(), "Paste"));
        assert_eq!(decide(Os::Linux, false, EDIT_UNDO, false, &cx(false)), Action::Emit("w2".into(), EDIT_UNDO));
        assert_eq!(
            decide(Os::Linux, false, EDIT_SELECT_ALL, false, &cx(false)),
            Action::Emit("w2".into(), EDIT_SELECT_ALL)
        );
        for id in EDIT_COMMANDS {
            assert_eq!(decide(Os::Linux, false, id, false, &cx(true)), Action::Nothing, "{id} under a dialog");
            assert_eq!(decide(Os::Linux, false, id, true, &cx(false)), Action::Nothing, "{id} from the window's keys");
            let nowhere = Context { menu_target: None, ..cx(false) };
            assert_eq!(decide(Os::Linux, false, id, false, &nowhere), Action::Nothing, "{id} with no window");
        }
        // elsewhere the ids do not exist: the system carries the items
        assert_eq!(decide(Os::Windows, false, EDIT_COPY, false, &cx(false)), Action::Nothing);
    }
}
