//! One caret for every stock text field: a glowing bar that glides to where
//! the text cursor goes and blinks once it has come to rest. The fields' own
//! carets are made invisible; this is drawn over the window from the geometry
//! they lay out each frame. The composer's editor draws its own the same way.
use super::*;
use std::time::Instant;

const GLIDE_MS: f32 = 120.;
/// How long the caret stays solid after it last moved.
const REST_MS: f32 = 600.;
const CYCLE_MS: f32 = 1150.;
/// Within a blink cycle: solid until `FADE`, dim from `DIM` to `RISE`, then back.
const FADE: f32 = 517.;
const DIM: f32 = 690.;
const RISE: f32 = 1035.;

/// Reads the focused field's caret from this frame's layout; `None` while it
/// has a selection.
pub(super) type Probe = Box<dyn Fn(&App) -> Option<Placement>>;

pub(super) struct Placement {
    pub cursor: Bounds<Pixels>,
    /// Window position of the document's origin, including this frame's scroll.
    pub origin: Point<Pixels>,
    pub clip: Option<Bounds<Pixels>>,
}

pub(super) struct Caret {
    owner: Cell<Option<EntityId>>,
    from: Cell<Bounds<Pixels>>,
    to: Cell<Bounds<Pixels>>,
    glide: Cell<Instant>,
    moved: Cell<Instant>,
    /// When the next blink phase starts, so only one wake-up is pending.
    wake: Cell<Option<Instant>>,
}
impl Default for Caret {
    fn default() -> Self {
        let now = Instant::now();
        Self {
            owner: Cell::new(None),
            from: Cell::default(),
            to: Cell::default(),
            glide: Cell::new(now),
            moved: Cell::new(now),
            wake: Cell::new(None),
        }
    }
}
fn ms(from: Instant, now: Instant) -> f32 {
    now.duration_since(from).as_secs_f32() * 1000.
}
fn lerp(a: Pixels, b: Pixels, t: f32) -> Pixels {
    a + (b - a) * t
}
/// Opacity for a caret that last moved `rest` ms ago, and whether it is mid-fade.
fn blink(rest: f32) -> (f32, bool) {
    if rest < REST_MS {
        return (1., false);
    }
    let phase = (rest - REST_MS) % CYCLE_MS;
    if phase < FADE {
        (1., false)
    } else if phase < DIM {
        (1. - 0.88 * (phase - FADE) / (DIM - FADE), true)
    } else if phase < RISE {
        (0.12, false)
    } else {
        (0.12 + 0.88 * (phase - RISE) / (CYCLE_MS - RISE), true)
    }
}
impl Caret {
    /// Milliseconds until the opacity next starts to change.
    fn until_fade(&self, now: Instant) -> f32 {
        let rest = ms(self.moved.get(), now);
        if rest < REST_MS {
            return REST_MS + FADE - rest;
        }
        let phase = (rest - REST_MS) % CYCLE_MS;
        if phase < FADE {
            FADE - phase
        } else if phase < RISE {
            RISE - phase
        } else {
            CYCLE_MS - phase + FADE
        }
    }
    fn position(
        &self,
        owner: EntityId,
        placement: Placement,
        now: Instant,
    ) -> (Bounds<Pixels>, bool) {
        // Interpolate only movement through the document. Wheel deltas, window
        // layout and autoscrolling apply equally to both ends of a glide.
        let mut target = placement.cursor;
        target.origin -= placement.origin;
        if self.owner.get() != Some(owner) {
            // Arriving in a field: appear where the cursor is, without travelling.
            self.owner.set(Some(owner));
            self.from.set(target);
            self.to.set(target);
            self.moved.set(now);
        } else if self.to.get() != target {
            self.from.set(self.at(now).0);
            self.to.set(target);
            self.glide.set(now);
            self.moved.set(now);
        }
        let (mut spot, gliding) = self.at(now);
        spot.origin += placement.origin;
        (spot, gliding)
    }
    fn paint(&self, owner: EntityId, placement: Placement, window: &mut Window) {
        let now = Instant::now();
        let (spot, gliding) = self.position(owner, placement, now);
        let (opacity, fading) = blink(ms(self.moved.get(), now));
        if gliding || fading {
            window.request_animation_frame();
        }
        let bar = Bounds::new(
            point(spot.origin.x - px(0.5), spot.origin.y),
            size(px(2.), spot.size.height),
        );
        let radii = Corners::all(px(1.));
        let light = |blur: f32, alpha: f32| BoxShadow {
            color: Hsla::from(rgb(ACCENT)).opacity(alpha * opacity),
            offset: point(px(0.), px(0.)),
            blur_radius: px(blur),
            spread_radius: px(0.),
            inset: false,
        };
        window.paint_drop_shadows(bar, radii, &[light(8., 0.9), light(20., 0.65)]);
        window.paint_quad(fill(bar, Hsla::from(rgb(ACCENT)).opacity(opacity)).corner_radii(radii));
    }
    fn at(&self, now: Instant) -> (Bounds<Pixels>, bool) {
        let t = (ms(self.glide.get(), now) / GLIDE_MS).min(1.);
        let eased = 1. - (1. - t).powi(3);
        let (a, b) = (self.from.get(), self.to.get());
        (
            Bounds::new(
                point(
                    lerp(a.origin.x, b.origin.x, eased),
                    lerp(a.origin.y, b.origin.y, eased),
                ),
                size(b.size.width, lerp(a.size.height, b.size.height, eased)),
            ),
            t < 1.,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::{Bounds, Caret, Duration, EntityId, Instant, Placement, Point, point, px, size};

    #[test]
    fn scrolling_translates_an_in_flight_glide_without_restarting_it() {
        let caret = Caret::default();
        let owner = EntityId::from(1);
        let now = Instant::now() + Duration::from_millis(200);
        let place = |x, origin| Placement {
            cursor: Bounds::new(point(px(x), px(250.)) + origin, size(px(2.), px(18.))),
            origin,
            clip: None,
        };
        let zero = Point::default();
        let scroll = point(px(-30.), px(-93.));
        caret.position(owner, place(100., zero), now);
        caret.position(owner, place(260., zero), now);
        let mid = now + Duration::from_millis(40);
        let (before, moving) = caret.position(owner, place(260., zero), mid);
        assert!(moving && before.origin.x > px(100.) && before.origin.x < px(260.));
        let (after, moving) = caret.position(owner, place(260., scroll), mid);
        assert!(moving);
        assert_eq!(after.origin, before.origin + scroll);
        let end = now + Duration::from_millis(121);
        assert_eq!(
            caret.position(owner, place(260., scroll), end),
            (place(260., scroll).cursor, false)
        );
        assert_eq!(
            caret.position(owner, place(260., zero), end),
            (place(260., zero).cursor, false)
        );
    }
}

impl Torque {
    /// The caret layer, drawn last so it sits over whatever field has focus.
    pub(super) fn caret_layer(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<impl IntoElement + use<>> {
        let Some((owner, probe)) = self
            .fields
            .caret_probe(window, cx)
            .or_else(|| self.file_caret(window, cx))
        else {
            self.caret.owner.set(None);
            return None;
        };
        // A blink is two short fades with stillness between them: sleep
        // through the stillness instead of drawing frames that look the same.
        let now = Instant::now();
        if self.caret.wake.get().is_none_or(|at| now >= at) {
            let pause = Duration::from_secs_f32(self.caret.until_fade(now).max(16.) / 1000.);
            self.caret.wake.set(Some(now + pause));
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(pause).await;
                let _ = this.update(cx, |_, cx| cx.notify());
            })
            .detach();
        }
        let caret = self.caret.clone();
        Some(
            canvas(
                move |_, _, cx| probe(cx),
                move |_, target, window, _| {
                    // The scripted test window is never the active one.
                    let active = cfg!(feature = "driver") || window.is_window_active();
                    if let Some(target) = target.filter(|_| active) {
                        if let Some(bounds) = target.clip {
                            window.with_content_mask(Some(ContentMask { bounds }), |window| {
                                caret.paint(owner, target, window)
                            });
                        } else {
                            caret.paint(owner, target, window);
                        }
                    } else {
                        caret.owner.set(None);
                    }
                },
            )
            .absolute()
            .size_full(),
        )
    }
}
