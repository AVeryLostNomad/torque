//! Settings › General › Notifications, and the window telling the engine
//! whether it is in front.
use super::*;

/// What can be announced: the engine's key for it, its name, a line about
/// it, and the sound it makes.
const KINDS: [(&str, &str, &str, &str); 5] = [
    (
        "done",
        "A turn finished",
        "An agent you started on this device is done.",
        "done",
    ),
    (
        "failed",
        "A turn failed",
        "A turn ended with an error instead of an answer.",
        "failed",
    ),
    (
        "request",
        "An agent needs you",
        "An approval or a question is waiting for you.",
        "request",
    ),
    (
        "job",
        "A long command finished",
        "A terminal command ran longer than 10 seconds.",
        "done",
    ),
    (
        "remote",
        "A turn from another device finished",
        "One you started from another of your devices.",
        "done",
    ),
];
/// Where this system files a notification that Torque asks it to show.
const BANNER: &str = if cfg!(target_os = "macos") {
    "A banner saying what happened, while Torque is in the background. macOS lists it under Script Editor."
} else if cfg!(target_os = "windows") {
    "A toast saying what happened, while Torque is in the background. Windows lists it under Windows PowerShell."
} else {
    "A notification saying what happened, while Torque is in the background."
};

/// A checkbox with a line under its name. A list of them is mostly ticked,
/// so only the box lights up: a wash on every row would shout.
fn toggle(key: &'static str, name: &'static str, detail: &'static str, on: bool) -> Control {
    control(format!("notify-{key}"), name)
        .flex_1()
        .min_w_0()
        .h_auto()
        .px(px(9.))
        .py(px(7.))
        .gap(px(9.))
        .rounded(px(12.))
        .aria_selected(on)
        .when(on, |el| el.text_color(rgb(FG)))
        .icon(
            glyph(if on { "square-check" } else { "square" }, 15.).text_color(rgb(if on {
                ACCENT
            } else {
                MUTED
            })),
        )
        .child(col().flex_1().child(name).child(dim(detail)))
}

impl Torque {
    /// The engine stays quiet about the conversation on screen while the
    /// window is in front, so it is told whenever that changes. A driver
    /// build has no window to activate: `TORQUE_WINDOW_ACTIVE` stands in.
    pub(super) fn report_focus(&self, window: &Window) {
        let active = if cfg!(feature = "driver") {
            std::env::var_os("TORQUE_WINDOW_ACTIVE").is_some()
        } else {
            window.is_window_active()
        };
        if let Some(bridge) = &self.bridge {
            bridge.send(json!({"op":"focus","active":active}));
        }
    }
    fn set_notification(&mut self, key: &'static str, value: bool, cx: &mut Context<Self>) {
        self.issue(json!({"op":"notifications","key":key,"value":value}), cx)
    }
    fn notification_toggle(
        &self,
        key: &'static str,
        name: &'static str,
        detail: &'static str,
        cx: &mut Context<Self>,
    ) -> Control {
        let on = self.workspace.notifications.get(key) == Some(&true);
        toggle(key, name, detail, on)
            .on_click(cx.listener(move |this, _, _, cx| this.set_notification(key, !on, cx)))
    }
    pub(super) fn notification_settings(
        &self,
        panel: Stateful<Div>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let chosen = |key: &str| self.workspace.notifications.get(key) == Some(&true);
        let enabled = chosen("enabled");
        let sound = chosen("sound");
        let panel =
            panel
                .child(heading("Notifications"))
                .child(
                    option(
                        "notify-enabled",
                        "Tell me when something needs my attention",
                        if enabled { "square-check" } else { "square" },
                        enabled,
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.set_notification("enabled", !enabled, cx)
                    })),
                )
                .child(dim(if enabled {
                    "Torque plays a short chime of its own when one of these happens."
                } else {
                    "Off. Torque makes no sound and shows no notification."
                }));
        let open = reveal("notify-choices", enabled, 240, w, cx);
        if open <= 0.001 {
            return panel;
        }
        // The reveal measures its content on its own: it needs the width said.
        let mut choices = col()
            .w_full()
            .gap(px(2.))
            .child(eyebrow("Tell me when").mb(px(4.)));
        for (key, name, detail, chime) in KINDS {
            choices = choices.child(
                row()
                    .gap(px(4.))
                    .child(self.notification_toggle(key, name, detail, cx))
                    .child(
                        icon_button(format!("play-{key}"), "Play its sound", "play").on_click(
                            cx.listener(move |this, _, _, cx| {
                                this.issue(json!({"op":"chime","sound":chime}), cx)
                            }),
                        ),
                    ),
            );
        }
        choices = choices
            .child(eyebrow("How").mt(px(10.)).mb(px(4.)))
            .child(self.notification_toggle(
                "sound",
                "Play a sound",
                "Soft chimes made by Torque, one for each outcome.",
                cx,
            ))
            .child(
                self.notification_toggle(
                    "quiet",
                    "Quieter",
                    "Play the chimes at about a third of their volume.",
                    cx,
                )
                .when(!sound, |el| el.opacity(0.5)),
            )
            .child(self.notification_toggle("banner", "Show a system notification", BANNER, cx))
            .child(self.notification_toggle(
                "background",
                "Only when Torque is in the background",
                "No alert for the conversation on screen while this window is active.",
                cx,
            ));
        panel.child(unfold("notify-choices-fold", open, choices))
    }
}
