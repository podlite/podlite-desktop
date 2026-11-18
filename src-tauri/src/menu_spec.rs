// The menu as data, apart from Tauri so it is tested without a window system (plan D-81): one table feeds the menu
// and the window's key handler. Each command says how it runs — by the shell, as an event to the window, or as a
// ready-made item of the system — and what window it needs. The composition follows the Electron menu (menu.ts of
// 0.9.0) without Import → Markdown and the exports (D-84). Delete is the window's own: Tauri 2.12.5 has no ready-made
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
            command(CLOSE_WINDOW, "Close Window", keys(false, 'w'), Run::Shell, Target::Window),
        ],
        help: false,
    });
    out.push(MenuSpec {
        title: "Edit",
        items: vec![
            native("Undo", Native::Undo),
            native("Redo", Native::Redo),
            Item::Separator,
            native("Cut", Native::Cut),
            native("Copy", Native::Copy),
            native("Paste", Native::Paste),
            command("edit-delete", "Delete", None, Run::Event, Target::Window),
            native("Select All", Native::SelectAll),
        ],
        help: false,
    });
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
        .flat_map(|m| m.items)
        .filter_map(|item| match item {
            Item::Command { id, keys: Some(keys), run: Run::Shell | Run::Event, .. } => Some((id, keys)),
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
        .flat_map(|m| m.items)
        .find(|item| matches!(item, Item::Command { id: i, .. } if *i == id))
}

#[cfg(test)]
mod tests {
    use super::*;

    // the menu as a list of «Menu / Item» lines, separators left out
    fn lines(os: Os, devtools: bool) -> Vec<String> {
        menus(os, devtools)
            .iter()
            .flat_map(|m| {
                m.items.iter().filter_map(move |i| match i {
                    Item::Command { label, .. } => Some(format!("{} / {label}", m.title)),
                    Item::Separator => None,
                })
            })
            .collect()
    }

    // Electron's menu.ts of 0.9.0, as it shows on each system, without Import → Markdown and Export (D-84)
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
        out.extend(["File / New", "File / Open", "File / Save", "File / Save as", "File / Close Window"]);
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
            .flat_map(|m| m.items)
            .filter_map(|i| match i {
                Item::Command { id, run: Run::Event, .. } => Some(id),
                _ => None,
            })
            .collect();
        // the names App.tsx listens to
        assert_eq!(
            events,
            ["menu-file-save", "menu-file-save-as", "edit-delete", "view-preview-toggle", "view-halfpreview-toggle"]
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
}
