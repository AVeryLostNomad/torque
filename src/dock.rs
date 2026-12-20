//! Torque's icon in the Dock and the app switcher on macOS when the bundle
//! has none to offer. `cargo run` starts a bare binary, and the bundle that
//! `dx serve` builds names an icon file it never writes, which the Dock shows
//! as a blank placeholder. The packaged app ships `Torque.icns` and is left
//! alone, so the system keeps drawing its icon its own way.

/// Call on the main thread once the app has launched, and again whenever it
/// returns to the Dock: a tile that comes back has forgotten the icon.
pub fn show_icon() {
    #[cfg(target_os = "macos")]
    {
        use objc2::{AnyThread, MainThreadMarker};
        use objc2_app_kit::{NSApplication, NSImage};
        use objc2_foundation::{NSBundle, NSData, ns_string};

        let Some(main) = MainThreadMarker::new() else {
            return;
        };
        let shipped = NSBundle::mainBundle()
            .URLsForResourcesWithExtension_subdirectory(Some(ns_string!("icns")), None);
        if shipped.is_some_and(|icons| !icons.is_empty()) {
            return;
        }
        // `assets/app.svg` at 256 px, drawn by `npm run icons`.
        let png = NSData::with_bytes(include_bytes!("../assets/dock.png"));
        if let Some(icon) = NSImage::initWithData(NSImage::alloc(), &png) {
            // SAFETY: the image is not nil, which is all the setter asks.
            unsafe { NSApplication::sharedApplication(main).setApplicationIconImage(Some(&icon)) };
        }
    }
}
