#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]
extern crate gpui_kit as gpui;

mod app;
mod bridge;
mod dock;
mod model;
mod style;
mod tray;

use app::Torque;
use gpui::{
    component::{
        Theme, ThemeMode,
        input::{Copy, Cut, Paste, Redo, SelectAll, Undo},
    },
    *,
};

actions!(
    torque,
    [
        Quit,
        OpenProject,
        NewConversation,
        SearchProjects,
        ToggleRail,
        Preferences,
        WhatsNew,
        Terminal,
        ClearTerminal,
        DraftCommand,
        ModelPicker,
        CycleEffort
    ]
);

macro_rules! shortcut {
    ($key:literal) => {
        if cfg!(target_os = "macos") {
            concat!("cmd-", $key)
        } else {
            concat!("ctrl-", $key)
        }
    };
}

fn main() {
    let app = gpui::application().with_assets(gpui::assets::AllAssets);
    // The Dock icon, or launching Torque again, brings back a hidden window.
    app.on_reopen(tray::reveal);
    app.run(|cx| {
        gpui::init(cx);
        tray::install(cx);
        dock::show_icon();
        Theme::change(ThemeMode::Dark, None, cx);
        style::install(cx);
        cx.bind_keys([
            KeyBinding::new(shortcut!("q"), Quit, None),
            KeyBinding::new(shortcut!("o"), OpenProject, None),
            KeyBinding::new(shortcut!("n"), NewConversation, None),
            KeyBinding::new(shortcut!("k"), SearchProjects, None),
            KeyBinding::new(shortcut!("b"), ToggleRail, None),
            KeyBinding::new(shortcut!(","), Preferences, None),
            KeyBinding::new("ctrl-`", Terminal, None),
            // Only while the terminal's prompt has the caret.
            KeyBinding::new("ctrl-l", ClearTerminal, Some("Prompt")),
            KeyBinding::new(shortcut!("i"), DraftCommand, Some("Prompt")),
            KeyBinding::new(shortcut!("p"), ModelPicker, None),
            // Bound after the toolkit's own keys and without a context, so it
            // wins over a text box's Shift+Tab. The handler passes the key on
            // when there is no effort to cycle.
            KeyBinding::new("shift-tab", CycleEffort, None),
        ]);
        cx.on_action(|_: &Quit, cx| cx.quit());
        cx.set_menus([
            Menu::new("Torque").items([
                MenuItem::action("Settings…", Preferences),
                MenuItem::action("What’s New", WhatsNew),
                MenuItem::separator(),
                MenuItem::action("Quit Torque", Quit),
            ]),
            Menu::new("File").items([
                MenuItem::action("New Conversation", NewConversation),
                MenuItem::action("Open Project…", OpenProject),
            ]),
            Menu::new("Edit").items([
                MenuItem::action("Undo", Undo),
                MenuItem::action("Redo", Redo),
                MenuItem::separator(),
                MenuItem::action("Cut", Cut),
                MenuItem::action("Copy", Copy),
                MenuItem::action("Paste", Paste),
                MenuItem::action("Select All", SelectAll),
            ]),
            Menu::new("View").items([
                MenuItem::action("Find Project", SearchProjects),
                MenuItem::action("Toggle Sidebar", ToggleRail),
                MenuItem::action("Terminal", Terminal),
            ]),
        ]);
        cx.on_window_closed(|cx, _| {
            if cx.windows().is_empty() {
                cx.quit()
            }
        })
        .detach();
        let bounds = Bounds::centered(None, size(px(1290.), px(825.)), cx);
        let opts = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            window_min_size: Some(size(px(840.), px(570.))),
            titlebar: Some(TitlebarOptions {
                title: Some("Torque".into()),
                appears_transparent: cfg!(target_os = "macos"),
                // Centred in the sidebar card's header, clear of its rounded corner.
                traffic_light_position: Some(point(px(22.), px(31.))),
            }),
            app_id: Some("dev.trytorque.desktop".into()),
            ..Default::default()
        };
        gpui::open_window(opts, cx, |window, cx| cx.new(|cx| Torque::new(window, cx)))
            .detach_and_log_err(cx);
        if !cfg!(feature = "driver") {
            cx.activate(true)
        }
    });
}
