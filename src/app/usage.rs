//! How much of each signed-in CLI's subscription is used: a compact readout
//! at the top right of the composer card, and the card it opens.
use super::*;
use chrono::Local;

/// What the engine last reported, and whether its card is open.
#[derive(Default)]
pub(super) struct Meter {
    harnesses: Vec<HarnessUsage>,
    // The pointer rests on the readout; a click keeps the card open after it leaves.
    hovered: bool,
    pinned: bool,
    // A timer is redrawing the countdowns.
    ticking: bool,
}

// The readout: text size, the gap between its parts, its padding and its bar.
const SIZE: f32 = 11.5;
const GAP: f32 = 6.;
const PAD: f32 = 8.;
const MARK: f32 = 14.;
const BAR: f32 = 44.;
// Where the message box's text starts inside the composer card, and how far
// from the card's right edge the readout ends.
const TEXT_LEFT: f32 = 19.;
const RIGHT: f32 = 12.;
// The least clear space between what is typed and the readout.
const CLEAR: f32 = 24.;
const CARD: f32 = 364.;

/// The colour a limit is drawn in: `quiet` until it is nearly used up.
fn tone(used: f32, quiet: u32) -> u32 {
    if used >= 95. {
        RED
    } else if used >= 80. {
        AMBER
    } else {
        quiet
    }
}
fn percent(used: f32) -> String {
    format!("{}%", used.round() as i32)
}
/// The time from `now` until `resets` in its two largest units: `1d 22h`,
/// `3h 12m`, `45m`. Empty when the harness gave no time.
fn time_left(resets: i64, now: i64) -> String {
    if resets <= 0 {
        return String::new();
    }
    let minutes = (resets - now).max(0) / 60_000;
    match (minutes / 1440, minutes % 1440 / 60, minutes % 60) {
        (0, 0, 0) => "<1m".into(),
        (0, 0, m) => format!("{m}m"),
        (0, h, 0) => format!("{h}h"),
        (0, h, m) => format!("{h}h {m}m"),
        (d, 0, _) => format!("{d}d"),
        (d, h, _) => format!("{d}d {h}h"),
    }
}
/// The harnesses with something to show, the composer's own first.
fn ordered<'a>(all: &'a [HarnessUsage], provider: &str) -> Vec<&'a HarnessUsage> {
    let mut list: Vec<_> = all
        .iter()
        .filter(|usage| !usage.windows.is_empty() || !usage.credits.is_empty())
        .collect();
    list.sort_by_key(|usage| usage.harness != provider);
    list
}
/// The first of `widths`, widest form first, that fits in `room`.
fn fitting(room: f32, widths: &[f32]) -> Option<usize> {
    widths.iter().position(|width| *width <= room)
}
/// A thin track filled as far as the limit is used.
fn bar(used: f32, width: f32) -> Div {
    let filled = width * used.clamp(0., 100.) / 100.;
    div()
        .w(px(width))
        .h(px(4.))
        .flex_shrink_0()
        .rounded_full()
        .bg(rgba(TINT_STRONG))
        .child(
            div()
                .h_full()
                // Anything used at all shows as a dot.
                .w(px(if used > 0. { filled.max(4.) } else { 0. }))
                .rounded_full()
                .bg(rgb(tone(used, MUTED))),
        )
}

impl Torque {
    pub(super) fn usage_changed(&mut self, harnesses: Vec<HarnessUsage>, cx: &mut Context<Self>) {
        self.usage.harnesses = harnesses;
        if !self.usage.ticking && !self.usage.harnesses.is_empty() {
            // The countdowns move on without the engine saying anything.
            self.usage.ticking = true;
            cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor()
                        .timer(Duration::from_secs(30))
                        .await;
                    let live = this.update(cx, |this, cx| {
                        this.usage.ticking = !this.usage.harnesses.is_empty();
                        cx.notify();
                        this.usage.ticking
                    });
                    if !matches!(live, Ok(true)) {
                        break;
                    }
                }
            })
            .detach();
        }
        cx.notify()
    }
    /// Puts away a card that a click kept open. False when there was none.
    pub(super) fn usage_dismiss(&mut self, cx: &mut Context<Self>) -> bool {
        let pinned = std::mem::take(&mut self.usage.pinned);
        if pinned {
            cx.notify()
        }
        pinned
    }
    /// A window's share as it is drawn: gliding to a new reading.
    fn usage_share(
        harness: &str,
        index: usize,
        used: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> f32 {
        let id = SharedString::from(format!("usage-{harness}-{index}"));
        glide(id, used, 500, w, cx)
    }

    /// The composer's own harness at the top right of its card: glyph, bar,
    /// share, time to reset and other windows after a dot. It never sits over
    /// what is typed: with less room it says less, then nothing.
    pub(super) fn usage_readout(
        &mut self,
        width: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let now = Local::now().timestamp_millis();
        let found = ordered(&self.usage.harnesses, &self.composer.provider)
            .into_iter()
            .find(|usage| !usage.windows.is_empty())
            .map(|usage| (usage.harness.clone(), usage.windows.clone()));
        let style = w.text_style();
        let measure = |text: &str, size: f32, font: Font| {
            let run = TextRun {
                len: text.len(),
                font,
                color: style.color,
                background_color: None,
                underline: None,
                strikethrough: None,
            };
            w.text_system()
                .shape_line(text.to_owned().into(), px(size), &[run], None)
                .width
                .as_f32()
        };
        let form = found.as_ref().and_then(|(_, windows)| {
            let field = self.composer.field.read(cx);
            // Nine rows is as tall as the message box gets: past that its
            // first line may have scrolled away under the readout.
            if field.height().as_f32() > 8.5 * 24. {
                return None;
            }
            let text = field.text();
            let line = if text.is_empty() {
                composer::PLACEHOLDER
            } else {
                text.lines().next().unwrap_or_default()
            };
            // A mention or picture is drawn as a chip, wider than its text.
            let chips = field
                .atoms()
                .iter()
                .filter(|atom| atom.range.start <= line.len())
                .count() as f32;
            let typed = measure(line, 15.5, font(".SystemUIFont")) + chips * 18.;
            let card = (width - if width < 640. { 4. } else { 24. }).min(896.);
            let room = card - TEXT_LEFT - typed - CLEAR - RIGHT;
            let share = |window: &UsageWindow| percent(window.used);
            let short = 2. * PAD + MARK + GAP + measure(&share(&windows[0]), SIZE, style.font());
            let when = match time_left(windows[0].resets, now) {
                left if left.is_empty() => windows[0].label.clone(),
                left => left,
            };
            let mut brief = short + GAP + BAR;
            if !when.is_empty() {
                brief += GAP + measure(&when, SIZE, style.font());
            }
            let mut widths = vec![brief, short];
            for other in windows.iter().skip(1).take(2) {
                let words = format!("· {} {}", share(other), other.label);
                let wider = widths[0] + GAP + measure(&words, SIZE, style.font()) + 8.;
                widths.insert(0, wider);
            }
            let others = widths.len() - 2;
            // 0 is the widest form; the last two are the bar alone and the share alone.
            fitting(room, &widths).map(|at| (others.saturating_sub(at), at <= others, when))
        });
        let shown = reveal("usage-readout", form.is_some(), 180, w, cx);
        let ((harness, windows), (others, full, when)) = match (found, form) {
            (Some(found), Some(form)) => (found, form),
            _ => {
                // Nothing to rest the pointer on any more.
                self.usage.hovered = false;
                self.usage.pinned = false;
                return None;
            }
        };
        let open = self.usage.hovered || self.usage.pinned;
        let first = Self::usage_share(&harness, 0, windows[0].used, w, cx);
        let chip = control("usage", "Subscription usage")
            .h(px(24.))
            .px(px(PAD))
            .gap(px(GAP))
            .rounded_full()
            .text_size(px(SIZE))
            .text_color(rgb(MUTED))
            .when(open, |chip| chip.bg(rgba(TINT)))
            .child(provider_glyph(&harness, MARK))
            .when(full, |chip| chip.child(bar(first, BAR)))
            .child(
                div()
                    .text_color(rgb(tone(first, TEXT)))
                    .child(percent(first)),
            )
            .when(full && !when.is_empty(), |chip| chip.child(when))
            .children(
                windows
                    .iter()
                    .enumerate()
                    .skip(1)
                    .take(others)
                    .map(|(index, other)| {
                        let used = Self::usage_share(&harness, index, other.used, w, cx);
                        row()
                            .gap(px(4.))
                            .child(div().text_color(rgb(FAINT)).child("·"))
                            .child(div().text_color(rgb(tone(used, TEXT))).child(percent(used)))
                            .child(other.label.clone())
                    }),
            )
            .on_click(cx.listener(|this, _, w, cx| {
                this.usage.pinned = !this.usage.pinned;
                // A pressed button takes focus; typing goes on in the message box.
                this.composer
                    .field
                    .update(cx, |field, cx| field.focus(w, cx));
                cx.notify()
            }));
        Some(
            div()
                .id("usage-zone")
                .absolute()
                .top(px(14.))
                .right(px(RIGHT))
                .opacity(shown)
                // Resting the pointer here is enough to see every limit.
                .on_hover(cx.listener(|this, over: &bool, _, cx| {
                    this.usage.hovered = *over;
                    cx.notify()
                }))
                .child(chip)
                .into_any_element(),
        )
    }

    /// Every signed-in harness with all its windows, when each resets, its
    /// plan and its credits: over the composer's right corner while the
    /// pointer rests on the readout, or until a press elsewhere once clicked.
    pub(super) fn usage_card(
        &mut self,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        // One card over the composer at a time: its own menus come first.
        let open = (self.usage.hovered || self.usage.pinned)
            && !self.popup.composer()
            && self.popup != Popup::Effort;
        let shown = reveal("usage-card", open, 200, w, cx);
        let list: Vec<HarnessUsage> = ordered(&self.usage.harnesses, &self.composer.provider)
            .into_iter()
            .cloned()
            .collect();
        if shown <= 0.001 || list.is_empty() {
            return None;
        }
        let now = Local::now().timestamp_millis();
        let mut card = glass()
            .id("usage-card")
            .occlude()
            .absolute()
            .right(px(0.))
            .bottom(relative(1.))
            .mb(px(8. - (1. - shown) * 10.))
            .opacity(shown)
            .w(px(CARD))
            .rounded(px(20.))
            .p(px(14.))
            .gap(px(10.))
            // A press on the card itself must not take focus from the message box.
            .on_mouse_down(MouseButton::Left, |_, window, cx| {
                window.prevent_default();
                cx.stop_propagation()
            })
            .on_mouse_down_out(cx.listener(|this, _: &MouseDownEvent, _, cx| {
                // A press on the readout is its own to answer.
                if this.usage.pinned && !this.usage.hovered {
                    this.usage.pinned = false;
                    cx.notify()
                }
            }));
        for (at, usage) in list.iter().enumerate() {
            if at > 0 {
                card = card.child(rule())
            }
            let head = row()
                .gap(px(8.))
                .child(provider_glyph(&usage.harness, 15.))
                .child(heading(provider_label(&usage.harness)).text_size(px(13.)))
                .child(space())
                .child(dim(usage.plan.clone()));
            let windows = usage.windows.iter().enumerate().map(|(index, window)| {
                let used = Self::usage_share(&usage.harness, index, window.used, w, cx);
                let resets = match time_left(window.resets, now) {
                    left if left.is_empty() => String::new(),
                    left => format!("{left} · {}", format_time(window.resets, true)),
                };
                row()
                    .gap(px(8.))
                    .h(px(20.))
                    .child(
                        dim(window.label.clone())
                            .w(px(78.))
                            .flex_shrink_0()
                            .truncate(),
                    )
                    .child(bar(used, 64.))
                    .child(
                        dim(percent(used))
                            .w(px(34.))
                            .flex_shrink_0()
                            .text_color(rgb(tone(used, TEXT))),
                    )
                    .child(space())
                    .child(dim(resets).text_color(rgb(FAINT)))
            });
            card = card.child(
                col()
                    .gap(px(5.))
                    .child(head)
                    .children(windows)
                    .when(!usage.credits.is_empty(), |section| {
                        section.child(dim(usage.credits.clone()).text_color(rgb(FAINT)))
                    }),
            )
        }
        Some(card.into_any_element())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        AMBER, HarnessUsage, RED, UsageWindow, fitting, ordered, percent, time_left, tone,
    };

    #[test]
    fn time_to_reset_names_its_two_largest_units() {
        let (minute, now) = (60_000, 1_000_000_000);
        let left = |minutes: i64| time_left(now + minutes * minute, now);
        assert_eq!(left(46 * 60), "1d 22h");
        assert_eq!(left(48 * 60 + 5), "2d");
        assert_eq!(left(3 * 60 + 12), "3h 12m");
        assert_eq!(left(120), "2h");
        assert_eq!(left(45), "45m");
        assert_eq!(time_left(now + 20_000, now), "<1m");
        // A window that reset while nobody looked is due, not negative.
        assert_eq!(time_left(now - 5 * minute, now), "<1m");
        assert_eq!(time_left(0, now), "");
    }
    #[test]
    fn a_limit_turns_amber_at_80_and_red_at_95() {
        let quiet = 0x123456;
        assert_eq!(tone(79.9, quiet), quiet);
        assert_eq!(tone(80., quiet), AMBER);
        assert_eq!(tone(94.9, quiet), AMBER);
        assert_eq!(tone(95., quiet), RED);
        assert_eq!(tone(100., quiet), RED);
        assert_eq!(percent(47.6), "48%");
        assert_eq!(percent(0.4), "0%");
    }
    #[test]
    fn the_readout_says_less_in_less_room_then_nothing() {
        let widths = [230., 160., 60.];
        assert_eq!(fitting(400., &widths), Some(0));
        assert_eq!(fitting(200., &widths), Some(1));
        assert_eq!(fitting(60., &widths), Some(2));
        assert_eq!(fitting(59., &widths), None);
    }
    #[test]
    fn the_composers_harness_comes_first_and_empty_ones_are_left_out() {
        let usage = |harness: &str, windows: usize, credits: &str| HarnessUsage {
            harness: harness.into(),
            windows: vec![UsageWindow::default(); windows],
            credits: credits.into(),
            ..Default::default()
        };
        let all = [
            usage("codex", 1, ""),
            usage("claude", 2, ""),
            usage("agy", 0, ""),
        ];
        let names = |provider: &str| -> Vec<&str> {
            ordered(&all, provider)
                .iter()
                .map(|usage| usage.harness.as_str())
                .collect()
        };
        assert_eq!(names("claude"), ["claude", "codex"]);
        assert_eq!(names("omp"), ["codex", "claude"]);
        // Credits alone are still worth a line in the card.
        let credits = [usage("codex", 0, "12 credits")];
        assert_eq!(ordered(&credits, "codex").len(), 1);
    }
}
