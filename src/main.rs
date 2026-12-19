#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]
extern crate gpui_kit as gpui;

mod app;
mod bridge;
mod model;
mod style;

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
        Terminal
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
    gpui::application()
        .with_assets(gpui::assets::AllAssets)
        .run(|cx| {
            gpui::init(cx);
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
            ]);
            cx.on_action(|_: &Quit, cx| cx.quit());
            cx.set_menus([
                Menu::new("Torque").items([
                    MenuItem::action("Settings…", Preferences),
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
                    traffic_light_position: Some(point(px(17.), px(19.))),
                }),
                app_id: Some("dev.trytorque.desktop".into()),
                window_background: if cfg!(windows) {
                    WindowBackgroundAppearance::MicaBackdrop
                } else {
                    WindowBackgroundAppearance::Blurred
                },
                ..Default::default()
            };
            gpui::open_window(opts, cx, |window, cx| cx.new(|cx| Torque::new(window, cx)))
                .detach_and_log_err(cx);
            if !cfg!(feature = "driver") {
                cx.activate(true)
            }
        });
}
