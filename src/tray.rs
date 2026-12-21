//! Keeps Torque alive without a window. Closing the window hides it and a
//! tray icon brings it back, so this device stays reachable for work
//! delegated from another one.
use gpui::*;
use std::sync::atomic::{AtomicBool, Ordering};

static INSTALLED: AtomicBool = AtomicBool::new(false);

/// Without an icon to come back through, closing the window has to quit.
pub fn available() -> bool {
    INSTALLED.load(Ordering::Relaxed)
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod native {
    use super::*;
    use tray_icon::{
        Icon, TrayIcon, TrayIconBuilder, TrayIconEvent,
        menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem},
    };

    // Dropping the icon removes it from the tray.
    struct Holder(#[allow(dead_code)] TrayIcon);
    impl Global for Holder {}

    enum Pick {
        Open,
        Quit,
    }

    fn build() -> Result<(TrayIcon, async_channel::Receiver<Pick>), Box<dyn std::error::Error>> {
        let open = MenuItem::new("Open Torque", true, None);
        let quit = MenuItem::new("Quit Torque", true, None);
        let menu = Menu::new();
        menu.append_items(&[&open, &PredefinedMenuItem::separator(), &quit])?;
        let (picks, inbox) = async_channel::unbounded();
        let (open, quit) = (open.id().clone(), quit.id().clone());
        let from_menu = picks.clone();
        MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |event: MenuEvent| {
            let pick = if event.id == open {
                Pick::Open
            } else if event.id == quit {
                Pick::Quit
            } else {
                return;
            };
            let _ = from_menu.send_blocking(pick);
        })));
        // Windows convention: double-click the icon to open the app.
        TrayIconEvent::set_event_handler(Some(move |event: TrayIconEvent| {
            if matches!(event, TrayIconEvent::DoubleClick { .. }) {
                let _ = picks.send_blocking(Pick::Open);
            }
        }));
        let tray = TrayIconBuilder::new()
            .with_menu(Box::new(menu))
            .with_tooltip("Torque");
        // The menu bar recolours the black mark to match itself. A black mark
        // would vanish on a dark taskbar, so Windows shows the app icon that
        // assets/torque.rc embeds as resource 1, at the tray's size.
        #[cfg(target_os = "macos")]
        let tray = {
            let pixels = image::load_from_memory(include_bytes!("../assets/tray.png"))?.into_rgba8();
            let (width, height) = pixels.dimensions();
            tray.with_icon_templated(Icon::from_rgba(pixels.into_raw(), width, height)?)
        };
        #[cfg(target_os = "windows")]
        let tray = tray.with_icon(Icon::from_resource(1, None)?);
        Ok((tray.build()?, inbox))
    }

    pub fn install(cx: &mut App) {
        let Ok((tray, inbox)) = build() else {
            return;
        };
        cx.set_global(Holder(tray));
        INSTALLED.store(true, Ordering::Relaxed);
        cx.spawn(async move |cx| {
            while let Ok(pick) = inbox.recv().await {
                cx.update(|cx| match pick {
                    Pick::Open => reveal(cx),
                    Pick::Quit => cx.quit(),
                });
            }
        })
        .detach();
    }

    #[cfg(target_os = "windows")]
    pub fn show(window: &Window, command: i32) {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        #[link(name = "user32")]
        unsafe extern "system" {
            fn ShowWindow(window: *mut core::ffi::c_void, command: i32) -> i32;
        }
        if let Ok(handle) = HasWindowHandle::window_handle(window)
            && let RawWindowHandle::Win32(handle) = handle.as_raw()
        {
            // SAFETY: the handle belongs to a live window of this process.
            unsafe { ShowWindow(handle.hwnd.get() as _, command) };
        }
    }
}

/// Adds the tray icon. Call once, on the main thread, after the app starts.
pub fn install(cx: &mut App) {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    native::install(cx);
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = cx;
}

/// Takes the window off screen without closing it.
pub fn hide(window: &mut Window, cx: &mut App) {
    #[cfg(target_os = "macos")]
    {
        let _ = window;
        cx.hide();
        // Out of the Dock too: the tray icon is where it lives now.
        cx.set_activation_policy(ActivationPolicy::Accessory);
    }
    #[cfg(target_os = "windows")]
    {
        let _ = cx;
        native::show(window, 0);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = cx;
        window.minimize_window();
    }
}

/// Brings every window back, from the tray icon or the Dock.
pub fn reveal(cx: &mut App) {
    #[cfg(target_os = "macos")]
    cx.set_activation_policy(ActivationPolicy::Regular);
    crate::dock::show_icon();
    cx.activate(true);
    for handle in cx.windows() {
        let _ = handle.update(cx, |_, window, _| {
            #[cfg(target_os = "windows")]
            native::show(window, 5);
            window.activate_window();
        });
    }
}
