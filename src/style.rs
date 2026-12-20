use chrono::{Local, TimeZone};
use gpui::{
    base::{
        animation::cubic_bezier,
        motion::{MotionReveal, Presence, Transition, TransitionId, transition},
    },
    component::{Icon, Theme, tooltip::Tooltip},
    prelude::FluentBuilder as _,
    *,
};
use std::{
    cell::Cell,
    panic::Location,
    rc::Rc,
    time::{Duration, Instant},
};

// Neon glass on a near-black canvas: one loud accent, cool secondary lights.
pub const FG: u32 = 0xeef0f6;
pub const TEXT: u32 = 0xdcdfe9;
pub const MUTED: u32 = 0x9199ab;
pub const FAINT: u32 = 0x737b90;
pub const ACCENT: u32 = 0xffe600;
pub const CYAN: u32 = 0x00e5ff;
pub const MAGENTA: u32 = 0xff2e88;
pub const MINT: u32 = 0x8dff3a;
pub const AMBER: u32 = 0xffb454;
pub const RED: u32 = 0xff5c7a;
pub const INK: u32 = 0x0a0b0f;
pub const LINE: u32 = 0xffffff17;
pub const LINE_STRONG: u32 = 0xffffff33;
pub const TINT: u32 = 0xffffff0d;
pub const TINT_STRONG: u32 = 0xffffff1a;
pub const HOVER: u32 = 0xffffff1a;
pub const WELL: u32 = 0x0000004d;
pub const SELECT: u32 = 0xffe60024;
pub const CANVAS: u32 = 0x07080c;
pub const MONO: &str = if cfg!(windows) { "Consolas" } else { "Menlo" };
pub const RAIL: f32 = 296.;
/// The sidebar folded to project tiles. Wide enough to hold macOS's traffic lights.
pub const SLIM: f32 = 76.;
pub const TOP: f32 = 52.;
pub const GAP: f32 = 10.;

/// Ring colors a project group can take, by stable name.
pub const SWATCHES: [(&str, u32); 8] = [
    ("blue", 0x4da3ff),
    ("cyan", CYAN),
    ("green", 0x5fe3a1),
    ("yellow", ACCENT),
    ("orange", 0xff9f43),
    ("red", RED),
    ("pink", MAGENTA),
    ("purple", 0xb388ff),
];
pub fn swatch(name: &str) -> Option<u32> {
    SWATCHES
        .iter()
        .find(|(key, _)| *key == name)
        .map(|(_, color)| *color)
}

pub fn install(cx: &mut App) {
    Theme::update(cx, |theme| {
        theme.background = rgb(CANVAS).into();
        theme.foreground = rgb(FG).into();
        theme.muted_foreground = rgb(MUTED).into();
        theme.muted = rgba(0x00000059).into();
        theme.border = rgba(LINE).into();
        theme.input = rgba(LINE_STRONG).into();
        theme.accent = rgba(TINT_STRONG).into();
        theme.link = rgb(CYAN).into();
        theme.link_hover = rgb(FG).into();
        theme.primary = rgb(ACCENT).into();
        theme.primary_foreground = rgb(INK).into();
        // Stock fields keep their caret invisible: the app draws one that
        // glides. Fully transparent would mean "unset" and fall back to white.
        theme.caret = hsla(0., 0., 0., 0.001);
        theme.ring = rgba(0xffe60099).into();
        theme.selection = rgba(0xffe6004d).into();
        theme.popover = rgb(0x1b1d26).into();
        theme.popover_foreground = rgb(FG).into();
    });
}

// Motion. One curve for layout, one that overshoots for things that pop.
pub fn ease(ms: u64) -> Transition {
    Transition::new(Duration::from_millis(ms)).ease(cubic_bezier(0.2, 0.8, 0.2, 1.))
}
/// The layout curve itself, for motion that keeps its own clock and so
/// cannot be a `Transition`: `t` and the result run from 0 to 1.
pub fn eased(t: f32) -> f32 {
    cubic_bezier(0.2, 0.8, 0.2, 1.)(t)
}
pub fn spring(ms: u64) -> Transition {
    Transition::new(Duration::from_millis(ms)).ease(cubic_bezier(0.3, 1.45, 0.5, 1.))
}
/// A value that glides to `target` whenever it changes, like a CSS transition.
pub fn glide(
    id: impl Into<TransitionId>,
    target: f32,
    ms: u64,
    window: &mut Window,
    cx: &mut App,
) -> f32 {
    transition(id, target, ease(ms), window, cx)
}
/// 0 → 1 while `open`, back to 0 after. Sample every frame so the state survives.
pub fn reveal(
    id: impl Into<TransitionId>,
    open: bool,
    ms: u64,
    window: &mut Window,
    cx: &mut App,
) -> f32 {
    glide(id, if open { 1. } else { 0. }, ms, window, cx)
}
/// Plays once from 0 when the element identified by `id` first appears.
pub fn appear(id: impl Into<TransitionId>, ms: u64, window: &mut Window, cx: &mut App) -> f32 {
    Presence::new(id, true)
        .transition(ease(ms))
        .sample(window, cx)
        .progress
}
/// Fade and rise into place: the entry every popover, card and row shares.
pub fn rise<E: Styled>(el: E, progress: f32, distance: f32) -> E {
    el.opacity(progress.clamp(0., 1.))
        .mt(px((1. - progress) * distance))
}
/// Height-animated region: content slides open instead of popping in.
pub fn unfold(id: impl Into<ElementId>, progress: f32, body: impl IntoElement) -> AnyElement {
    // The same unshrinkable wrapper once open, so a scrolling parent cannot
    // squash the region the moment its animation ends.
    let region = div().w_full().flex_shrink_0();
    if progress >= 1. {
        return region.child(body).into_any_element();
    }
    region
        .opacity(progress)
        .child(MotionReveal::new(id, progress, body.into_any_element()))
        .into_any_element()
}
// Every animation frame redraws the window, so endless ones run at a film
// frame rate: a slow fade does not look any smoother at 120.
pub fn pulse(id: impl Into<ElementId>, el: Div) -> AnimationElement<Div> {
    el.with_animation(
        id,
        Animation::new(Duration::from_millis(1400))
            .repeat()
            .with_max_fps(24.)
            .with_easing(pulsating_between(0.35, 1.)),
        |el, value| el.opacity(value),
    )
}
/// Three dots that breathe in sequence while an agent is thinking.
pub fn typing(id: &str, color: u32) -> Div {
    let mut dots = row().gap(px(5.)).h(px(22.));
    for index in 0..3 {
        let phase = index as f32 * 0.18;
        dots = dots.child(
            div()
                .size(px(6.))
                .rounded_full()
                .bg(rgb(color))
                .with_animation(
                    SharedString::from(format!("{id}-dot-{index}")),
                    Animation::new(Duration::from_millis(1100))
                        .repeat()
                        .with_max_fps(24.),
                    move |el, time| {
                        let wave = ((time - phase).rem_euclid(1.) * std::f32::consts::TAU).sin();
                        el.opacity(0.3 + 0.7 * wave.max(0.))
                    },
                ),
        );
    }
    dots
}

pub fn shade(x: f32, y: f32, blur: f32, spread: f32, color: u32, inset: bool) -> BoxShadow {
    BoxShadow {
        color: rgba(color).into(),
        offset: point(px(x), px(y)),
        blur_radius: px(blur),
        spread_radius: px(spread),
        inset,
    }
}
/// The lit top edge and dark bottom edge that make a surface read as glass.
pub fn rim() -> Vec<BoxShadow> {
    vec![
        shade(0., 1., 0., 0., 0xffffff2b, true),
        shade(0., -1., 0., 0., 0x0000004d, true),
    ]
}
pub fn lift() -> Vec<BoxShadow> {
    let mut shadows = rim();
    shadows.push(shade(0., 24., 60., -16., 0x000000a6, false));
    shadows
}
/// A colored aura whose strength can be animated, e.g. on focus.
pub fn halo(color: u32, strength: f32) -> BoxShadow {
    let alpha = (strength.clamp(0., 1.) * 255.) as u32;
    shade(0., 0., 46., -14., (color << 8) | alpha, false)
}
pub fn glow(color: u32, alpha: u32) -> Vec<BoxShadow> {
    vec![shade(0., 8., 24., -6., (color << 8) | alpha, false)]
}
/// A soft colored light behind the glass. GPUI has no radial gradient, so a
/// point with a very wide shadow stands in for one.
pub fn haze(left: f32, top: f32, color: u32, alpha: u32) -> Div {
    div()
        .absolute()
        .left(relative(left))
        .top(relative(top))
        .size(px(2.))
        .rounded_full()
        .shadow(vec![shade(0., 0., 340., 170., (color << 8) | alpha, false)])
}

pub fn row() -> Div {
    div().flex().flex_row().items_center().min_w_0()
}
pub fn col() -> Div {
    div().flex().flex_col().min_h_0().min_w_0()
}
/// GPUI scrolls every enclosing div on the same wheel event. Let its native
/// scroller move first, then keep the gesture here (even at either end).
/// Short content must still let the user scroll the conversation behind it.
pub fn nested_scroll(
    container: Div,
    id: impl Into<SharedString>,
    w: &mut Window,
    cx: &mut App,
) -> Stateful<Div> {
    let id = id.into();
    let scroll = w
        .use_keyed_state(id.clone(), cx, |_, _| ScrollHandle::new())
        .read(cx)
        .clone();
    container
        .id(id)
        .overflow_y_scroll()
        .restrict_scroll_to_axis()
        .track_scroll(&scroll)
        .on_scroll(move |_, _, cx| {
            if scroll.max_offset().y > px(0.) {
                cx.stop_propagation();
            }
        })
}
pub fn space() -> Div {
    div().flex_1()
}
pub fn rule() -> Div {
    div().w_full().h(px(1.)).flex_shrink_0().bg(rgba(LINE))
}
pub fn label(s: impl Into<SharedString>) -> Div {
    div()
        .text_size(px(13.))
        .line_height(px(19.))
        .text_color(rgb(TEXT))
        .child(s.into())
}
pub fn dim(s: impl Into<SharedString>) -> Div {
    label(s).text_size(px(12.)).text_color(rgb(MUTED))
}
pub fn heading(s: impl Into<SharedString>) -> Div {
    label(s)
        .text_size(px(14.))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(rgb(FG))
}
pub fn section(s: impl Into<SharedString>) -> Div {
    heading(s).mt(px(12.)).mb(px(2.))
}
/// Small uppercase mono caption above a group of rows.
pub fn eyebrow(s: impl AsRef<str>) -> Div {
    div()
        .font_family(MONO)
        .font_weight(FontWeight::SEMIBOLD)
        .text_size(px(10.))
        .line_height(px(14.))
        .text_color(rgb(FAINT))
        .child(s.as_ref().to_uppercase())
}
pub fn kbd(s: impl Into<SharedString>) -> Div {
    div()
        .px(px(5.))
        .h(px(18.))
        .flex_shrink_0()
        .rounded(px(6.))
        .border_1()
        .border_color(rgba(LINE))
        .bg(rgba(TINT))
        .font_family(MONO)
        .text_size(px(10.5))
        .line_height(px(16.))
        .text_color(rgb(MUTED))
        .child(s.into())
}
pub fn dot(color: u32) -> Div {
    div()
        .size(px(7.))
        .rounded_full()
        .flex_shrink_0()
        .bg(rgb(color))
}
pub fn glyph(name: &'static str, size: f32) -> Icon {
    Icon::default()
        .path(format!("icons/{name}.svg"))
        .size(px(size))
}
/// Torque's mark in its own three colours, on the light tile of the app icon:
/// its grey would sink into the dark interface. The toolkit tints an SVG in
/// one colour, so each path of `assets/torque.svg` is a mask of its own, drawn
/// in that path's fill.
pub fn mark(size: f32) -> Div {
    thread_local! {
        static PARTS: Vec<(Icon, u32)> = {
            let (open, paths) = include_str!("../assets/torque.svg")
                .trim_end()
                .trim_end_matches("</svg>")
                .split_once("<path")
                .expect("the mark has paths");
            paths
                .split("<path")
                .map(|path| {
                    let fill = path
                        .split_once("fill=\"#")
                        .and_then(|(_, hex)| u32::from_str_radix(hex.get(..6)?, 16).ok())
                        .expect("each path of the mark names its fill");
                    let part = format!("{open}<path{path}</svg>");
                    (Icon::default().data(part.as_bytes()), fill)
                })
                .collect()
        };
    }
    PARTS.with(|parts| {
        parts.iter().fold(
            div()
                .relative()
                .size(px(size))
                .flex_shrink_0()
                .rounded(px(size * 0.23))
                .bg(linear_gradient(
                    180.,
                    linear_color_stop(rgb(0xffffff), 0.),
                    linear_color_stop(rgb(0xe9ecf0), 1.),
                )),
            |mark, (part, fill)| {
                let part = part.clone().absolute().top_0().left_0();
                mark.child(part.size(px(size)).text_color(rgb(*fill)))
            },
        )
    })
}
/// Thin glass: the sidebar, the chat header, the composer, the inspector.
pub fn pane() -> Div {
    col()
        .bg(linear_gradient(
            160.,
            linear_color_stop(rgba(0x262931b3), 0.),
            linear_color_stop(rgba(0x14171fb3), 0.42),
        ))
        .border_1()
        .border_color(rgba(LINE))
        .shadow(lift())
}
/// Thick glass: menus, palettes and dialogs that float over everything.
pub fn glass() -> Div {
    col()
        .bg(linear_gradient(
            160.,
            linear_color_stop(rgba(0x282a33fc), 0.),
            linear_color_stop(rgba(0x14161efc), 0.42),
        ))
        .rounded(px(22.))
        .border_1()
        .border_color(rgba(LINE_STRONG))
        .shadow(lift())
        .p(px(6.))
        .gap(px(2.))
}
pub fn inset() -> Div {
    col()
        .rounded(px(14.))
        .bg(rgba(WELL))
        .border_1()
        .border_color(rgba(LINE))
        .p(px(12.))
        .gap(px(8.))
}
/// A square identity tile: initials for people, a mark for agents.
pub fn tile(size: f32, tone: u32) -> Div {
    row()
        .size(px(size))
        .flex_shrink_0()
        .justify_center()
        .rounded(px(size * 0.3))
        .bg(rgba((tone << 8) | 0x1c))
        .border_1()
        .border_color(rgba((tone << 8) | 0x57))
        .text_color(rgb(tone))
}
/// A value on its way to a target. `spring` overshoots before it settles,
/// which is what makes a released button bounce.
#[derive(Clone, Copy)]
struct Ease {
    from: f32,
    to: f32,
    start: Instant,
    ms: f32,
    spring: bool,
}
impl Ease {
    fn at(&self, now: Instant) -> (f32, bool) {
        let t = (now.duration_since(self.start).as_secs_f32() * 1000. / self.ms).min(1.);
        let back = t - 1.;
        let eased = if self.spring {
            1. + 2.9 * back.powi(3) + 1.9 * back.powi(2)
        } else {
            1. + back.powi(3)
        };
        (self.from + (self.to - self.from) * eased, t < 1.)
    }
}
/// How far one control is into being hovered and pressed, kept between frames.
struct Touch {
    hover: Cell<Ease>,
    press: Cell<Ease>,
    /// When the pointer last arrived: the icon wiggles once from then.
    arrived: Cell<Option<Instant>>,
}
/// How long an icon wiggles after the pointer arrives, in seconds.
const WIGGLE: f32 = 0.62;
/// The icon's tilt in radians `t` seconds into a wiggle: two quick swings,
/// each smaller than the last.
fn wiggle(t: f32) -> f32 {
    0.21 * (t * 20.5).sin() * (1. - t / WIGGLE).powi(2)
}
impl Default for Touch {
    fn default() -> Self {
        let rest = Ease {
            from: 0.,
            to: 0.,
            start: Instant::now(),
            ms: 1.,
            spring: false,
        };
        Self {
            hover: Cell::new(rest),
            press: Cell::new(rest),
            arrived: Cell::new(None),
        }
    }
}
fn aim(value: &Cell<Ease>, to: f32, ms: f32, spring: bool) {
    let now = Instant::now();
    let current = value.get();
    if current.to == to {
        return;
    }
    value.set(Ease {
        from: current.at(now).0,
        to,
        start: now,
        ms,
        spring,
    });
}
fn mix(a: Hsla, b: Hsla, t: f32) -> Hsla {
    let (a, b, t) = (Rgba::from(a), Rgba::from(b), t.clamp(0., 1.));
    Rgba {
        r: a.r + (b.r - a.r) * t,
        g: a.g + (b.g - a.g) * t,
        b: a.b + (b.b - a.b) * t,
        a: a.a + (b.a - a.a) * t,
    }
    .into()
}
/// What a control does under the pointer.
#[derive(Clone, Copy)]
enum Feel {
    /// A translucent wash fades in behind the content, stronger while pressed.
    Wash { hover: u32, press: u32 },
    /// A filled button brightens, and dims while pressed.
    Fill { rest: u32, lit: u32 },
    /// Nothing: it cannot be used right now.
    Still,
}
type Plain = gpui::base::ObservedElement<Stateful<Div>>;
/// Every button, row and chip in the app. It is a `div` that eases its hover
/// and press feedback instead of switching styles the instant the pointer
/// arrives, and bounces its icon when let go.
pub struct Control {
    inner: Plain,
    feel: Feel,
    /// Text brightens to full white while hovered.
    lift: bool,
    /// Scale and tilt handed to the icons made by `Control::icon`.
    pop: Rc<Cell<(f32, f32)>>,
    /// Scales those icons on top of their hover swell.
    swell: f32,
    shown: (f32, f32),
    tilt: f32,
}
impl Control {
    fn new(inner: Plain, feel: Feel, lift: bool) -> Self {
        Self {
            inner,
            feel,
            lift,
            pop: Rc::new(Cell::new((1., 0.))),
            swell: 1.,
            shown: (0., 0.),
            tilt: 0.,
        }
    }
    /// An icon that wiggles and swells on hover and dips on press with this control.
    pub fn icon(self, icon: Icon) -> Self {
        let pose = self.pop.clone();
        self.child(Pop { icon, pose })
    }
    /// Scales the control's icons by `by`: animated through a change of
    /// state, it makes the icon pop.
    pub fn swell(mut self, by: f32) -> Self {
        self.swell = by;
        self
    }
    /// Turns the feedback off, for a control that is shown but unavailable.
    pub fn still(mut self) -> Self {
        self.feel = Feel::Still;
        self.lift = false;
        self.cursor_default()
    }
}
impl Styled for Control {
    fn style(&mut self) -> &mut StyleRefinement {
        self.inner.style()
    }
}
impl InteractiveElement for Control {
    fn interactivity(&mut self) -> &mut Interactivity {
        self.inner.interactivity()
    }
    fn track_focus(mut self, focus: &FocusHandle) -> Self {
        self.inner = self.inner.track_focus(focus);
        self
    }
}
impl StatefulInteractiveElement for Control {}
impl ParentElement for Control {
    fn extend(&mut self, elements: impl IntoIterator<Item = AnyElement>) {
        self.inner.extend(elements)
    }
}
impl Element for Control {
    type RequestLayoutState = <Plain as Element>::RequestLayoutState;
    type PrepaintState = <Plain as Element>::PrepaintState;
    fn id(&self) -> Option<ElementId> {
        Element::id(&self.inner)
    }
    fn source_location(&self) -> Option<&'static Location<'static>> {
        self.inner.source_location()
    }
    fn request_layout(
        &mut self,
        id: Option<&GlobalElementId>,
        inspector: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        if let Some(id) = id.filter(|_| !matches!(self.feel, Feel::Still)) {
            let touch = window.with_element_state(id, |state: Option<Rc<Touch>>, _| {
                let touch = state.unwrap_or_default();
                (touch.clone(), touch)
            });
            let (over, down, up, out) =
                (touch.clone(), touch.clone(), touch.clone(), touch.clone());
            let interactivity = self.inner.interactivity();
            interactivity.on_hover(move |hovered, window, _| {
                if *hovered {
                    aim(&over.hover, 1., 140., false);
                    over.arrived.set(Some(Instant::now()))
                } else {
                    aim(&over.hover, 0., 240., false);
                    aim(&over.press, 0., 200., false)
                }
                window.refresh()
            });
            interactivity.on_mouse_down(MouseButton::Left, move |_, window, _| {
                aim(&down.press, 1., 80., false);
                window.refresh()
            });
            interactivity.on_mouse_up(MouseButton::Left, move |_, window, _| {
                aim(&up.press, 0., 340., true);
                window.refresh()
            });
            interactivity.on_mouse_up_out(MouseButton::Left, move |_, window, _| {
                aim(&out.press, 0., 200., false);
                window.refresh()
            });
            let now = Instant::now();
            let (hover, hovering) = touch.hover.get().at(now);
            let (press, pressing) = touch.press.get().at(now);
            let since = touch
                .arrived
                .get()
                .map(|at| now.duration_since(at).as_secs_f32())
                .filter(|t| *t < WIGGLE);
            if since.is_none() {
                touch.arrived.set(None)
            }
            if hovering || pressing || since.is_some() {
                window.request_animation_frame()
            }
            self.shown = (hover, press);
            self.tilt = since.map_or(0., wiggle);
        }
        let (hover, press) = self.shown;
        let scale = (1. + 0.14 * hover - 0.22 * press) * self.swell;
        self.pop.set((scale, self.tilt));
        if let Feel::Fill { rest, lit } = self.feel {
            let color = mix(rgb(rest).into(), rgb(lit).into(), hover - 0.6 * press);
            self.inner.style().background = Some(color.into());
        }
        if self.lift && hover > 0.003 {
            let text = &mut self.inner.style().text;
            let base = text.color.unwrap_or(rgb(TEXT).into());
            text.color = Some(mix(base, rgb(FG).into(), hover));
        }
        self.inner.request_layout(id, inspector, window, cx)
    }
    fn prepaint(
        &mut self,
        id: Option<&GlobalElementId>,
        inspector: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        layout: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) -> Self::PrepaintState {
        self.inner
            .prepaint(id, inspector, bounds, layout, window, cx)
    }
    fn paint(
        &mut self,
        id: Option<&GlobalElementId>,
        inspector: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        layout: &mut Self::RequestLayoutState,
        prepaint: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        let (hover, press) = self.shown;
        if let Feel::Wash {
            hover: lit,
            press: held,
        } = self.feel
            && (hover > 0.003 || press > 0.003)
        {
            // Under the content, so text and icons stay crisp over the wash.
            let limit = bounds.size.width.min(bounds.size.height) / 2.;
            let rem = window.rem_size();
            let radius = |corner: Option<AbsoluteLength>| {
                corner.map_or(px(0.), |length| length.to_pixels(rem).min(limit))
            };
            let corners = &self.inner.style().corner_radii;
            let radii = Corners {
                top_left: radius(corners.top_left),
                top_right: radius(corners.top_right),
                bottom_right: radius(corners.bottom_right),
                bottom_left: radius(corners.bottom_left),
            };
            for (color, amount) in [(lit, hover), (held, press)] {
                if amount > 0.003 {
                    let color = Hsla::from(rgba(color)).opacity(amount.min(1.));
                    window.paint_quad(fill(bounds, color).corner_radii(radii));
                }
            }
        }
        self.inner
            .paint(id, inspector, bounds, layout, prepaint, window, cx)
    }
    fn a11y_role(&self) -> Option<Role> {
        self.inner.a11y_role()
    }
    fn write_a11y_info(&self, node: &mut gpui::accesskit::Node) {
        self.inner.write_a11y_info(node)
    }
    fn a11y_synthetic_children(
        &mut self,
        prepaint: &mut Self::PrepaintState,
        builder: &mut A11ySubtreeBuilder,
    ) {
        Element::a11y_synthetic_children(&mut self.inner, prepaint, builder)
    }
}
/// An icon whose size and tilt follow its control's hover and press. Only the
/// drawing moves: nothing around it does.
struct Pop {
    icon: Icon,
    pose: Rc<Cell<(f32, f32)>>,
}
impl Element for Pop {
    type RequestLayoutState = AnyElement;
    type PrepaintState = ();
    fn id(&self) -> Option<ElementId> {
        None
    }
    fn source_location(&self) -> Option<&'static Location<'static>> {
        None
    }
    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, AnyElement) {
        let (scale, tilt) = self.pose.get();
        let pose = Transformation::scale(size(scale, scale)).with_rotation(radians(tilt));
        let mut icon = self.icon.clone().transform(pose).into_any_element();
        (icon.request_layout(window, cx), icon)
    }
    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        icon: &mut AnyElement,
        window: &mut Window,
        cx: &mut App,
    ) {
        icon.prepaint(window, cx);
    }
    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        icon: &mut AnyElement,
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        icon.paint(window, cx)
    }
}
fn clickable(id: impl Into<SharedString>, name: impl Into<SharedString>, feel: Feel) -> Control {
    let plain = row()
        .id(id.into())
        .role(Role::Button)
        .aria_label(name)
        .test_support()
        .tab_stop(true)
        .focusable()
        .text_color(rgb(TEXT))
        .text_size(px(13.))
        .line_height(px(18.))
        .gap(px(7.))
        .h(px(32.))
        .rounded(px(10.))
        .flex_shrink_0()
        .cursor_pointer()
        .border_1()
        .border_color(rgba(0))
        .focus_visible(|s| s.border_color(rgb(CYAN)));
    Control::new(plain, feel, matches!(feel, Feel::Wash { .. }))
}
pub fn control(id: impl Into<SharedString>, name: impl Into<SharedString>) -> Control {
    clickable(
        id,
        name,
        Feel::Wash {
            hover: HOVER,
            press: TINT_STRONG,
        },
    )
}
fn filled(
    id: impl Into<SharedString>,
    name: impl Into<SharedString>,
    color: u32,
    lit: u32,
) -> Control {
    clickable(id, name, Feel::Fill { rest: color, lit })
        .text_color(rgb(INK))
        .shadow(glow(color, 0x8c))
}
/// Row actions that fade in while the row's group is hovered. They float over
/// the row without occluding it: an occluding child would end the very hover
/// that shows it. A press on them must still not reach the row beneath.
pub fn hover_actions(group: SharedString) -> Div {
    row()
        .absolute()
        .right(px(3.))
        .gap(px(1.))
        .rounded_full()
        .bg(rgb(0x1c1f28))
        .opacity(0.)
        .group_hover(group, |s| s.opacity(1.))
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
}
fn accent_control(id: impl Into<SharedString>, name: impl Into<SharedString>) -> Control {
    filled(id, name, ACCENT, 0xfff04d)
}
/// The round action at the end of the composer.
#[derive(Clone, Copy, PartialEq)]
pub enum SendState {
    Ready,
    Stop,
    Off,
}
pub fn send_button(
    id: impl Into<SharedString>,
    name: &'static str,
    icon: &'static str,
    state: SendState,
) -> Control {
    match state {
        SendState::Ready => accent_control(id, name),
        SendState::Stop => filled(id, name, RED, 0xff7a92),
        SendState::Off => clickable(id, name, Feel::Still)
            .bg(rgba(TINT_STRONG))
            .text_color(rgb(FAINT))
            .cursor_default(),
    }
    .size(px(38.))
    .rounded_full()
    .justify_center()
    .tooltip(move |w, c| Tooltip::new(name).build(w, c))
    .icon(glyph(icon, 18.))
}
fn round(
    id: impl Into<SharedString>,
    name: impl Into<SharedString>,
    icon: &'static str,
    size: f32,
    mark: f32,
) -> Control {
    let name = name.into();
    clickable(
        id,
        name.clone(),
        Feel::Wash {
            hover: TINT_STRONG,
            press: LINE_STRONG,
        },
    )
    .size(px(size))
    .rounded_full()
    .justify_center()
    .text_color(rgb(MUTED))
    .tooltip(move |w, c| Tooltip::new(name.clone()).build(w, c))
    .icon(glyph(icon, mark))
}
pub fn icon_button(
    id: impl Into<SharedString>,
    name: impl Into<SharedString>,
    icon: &'static str,
) -> Control {
    round(id, name, icon, 32., 16.)
}
/// The larger borderless buttons along the composer's edge.
pub fn ghost(id: &'static str, name: &'static str, icon: &'static str) -> Control {
    round(id, name, icon, 38., 19.)
}
pub fn button(
    id: impl Into<SharedString>,
    name: impl Into<SharedString>,
    icon: &'static str,
) -> Control {
    let name = name.into();
    control(id, name.clone())
        .px(px(13.))
        .rounded_full()
        .bg(rgba(TINT))
        .border_color(rgba(LINE))
        .font_weight(FontWeight::MEDIUM)
        .when(!icon.is_empty(), |el| el.icon(glyph(icon, 14.)))
        .child(name)
}
pub fn primary(
    id: impl Into<SharedString>,
    name: impl Into<SharedString>,
    icon: &'static str,
) -> Control {
    let name = name.into();
    accent_control(id, name.clone())
        .px(px(14.))
        .rounded_full()
        .font_weight(FontWeight::SEMIBOLD)
        .when(!icon.is_empty(), |el| el.icon(glyph(icon, 14.)))
        .child(name)
}
/// The lit state shared by every picked row: a yellow wash with a hairline ring.
pub fn picked<E: Styled>(el: E) -> E {
    el.bg(linear_gradient(
        90.,
        linear_color_stop(rgba(0xffe60029), 0.),
        linear_color_stop(rgba(0xffe6000a), 1.),
    ))
    .border_color(rgba(0xffe60047))
}
pub fn option(
    id: impl Into<SharedString>,
    name: impl Into<SharedString>,
    icon: &'static str,
    selected: bool,
) -> Control {
    let name = name.into();
    control(id, name.clone())
        .w_full()
        .h(px(34.))
        .px(px(9.))
        .gap(px(9.))
        .rounded(px(12.))
        .aria_selected(selected)
        .when(selected, |el| picked(el).text_color(rgb(FG)))
        .when(!icon.is_empty(), |el| {
            el.icon(glyph(icon, 15.).text_color(rgb(if selected { ACCENT } else { MUTED })))
        })
        .child(div().flex_1().truncate().child(name))
}
/// A segmented choice: tabs, shells, roles.
pub fn chip(id: impl Into<SharedString>, name: &'static str, selected: bool) -> Control {
    control(id, name)
        .px(px(11.))
        .h(px(28.))
        .rounded_full()
        .when(selected, |el| picked(el).text_color(rgb(ACCENT)))
        .child(name)
}
pub fn format_time(at: i64, day: bool) -> String {
    Local
        .timestamp_millis_opt(at)
        .single()
        .map(|date| {
            date.format(if day { "%b %-d, %H:%M" } else { "%H:%M" })
                .to_string()
        })
        .unwrap_or_default()
}
/// Compact age for dense lists: now, 5m, 3h, 2d, then a date.
pub fn ago(at: i64) -> String {
    let minutes = (Local::now().timestamp_millis() - at) / 60_000;
    match minutes {
        _ if at <= 0 => String::new(),
        i64::MIN..1 => "now".into(),
        1..60 => format!("{minutes}m"),
        60..1440 => format!("{}h", minutes / 60),
        1440..10080 => format!("{}d", minutes / 1440),
        _ => Local
            .timestamp_millis_opt(at)
            .single()
            .map(|date| date.format("%b %-d").to_string())
            .unwrap_or_default(),
    }
}
pub fn provider_label(name: &str) -> &'static str {
    match name {
        "codex" => "ChatGPT",
        "claude" => "Claude",
        "agy" => "Antigravity",
        _ => "Torque",
    }
}
/// The stock glyph for a harness that has no mark of its own.
pub fn provider_icon(name: &str) -> &'static str {
    match name {
        "codex" => "hexagon",
        "claude" => "asterisk",
        "agy" => "orbit",
        _ => "zap",
    }
}
/// Each harness keeps one light so a running agent is recognisable at a
/// glance. A third party's light is its own brand colour, which is also what
/// its mark is drawn in; marks that are black or white by design take `FG`.
pub fn provider_tone(name: &str) -> u32 {
    match name {
        "claude" | "anthropic" => 0xd97757,
        "codex" | "openai" | "xai" | "ollama" | "ollama-cloud" | "github" | "moonshot" | "zai"
        | "vercel" => FG,
        "agy" => 0x4f8cff,
        "google" | "gemini" | "vertex" => 0x4e8cff,
        "openrouter" => 0x7b7dfa,
        "groq" => 0xf55036,
        "mistral" => 0xfa520f,
        "deepseek" => 0x4d6bfe,
        "lmstudio" => 0x8f7bff,
        "firecrawl" => 0xfa5d19,
        "bedrock" => 0xff9900,
        "azure" => 0x2b93e8,
        "cerebras" => 0xf15a29,
        "fireworks" => 0x8a5cff,
        "together" => 0x3b8bff,
        "huggingface" => 0xffd21e,
        "nvidia" => 0x76b900,
        "minimax" => 0xf23f5d,
        _ => ACCENT,
    }
}
/// A third party's own mark, as the single-colour mask its owner publishes.
/// The files are from `@lobehub/icons-static-svg` with each mark centred in
/// its box; `assets/logos/NOTICE` says where each one came from.
fn provider_mark(name: &str) -> Option<Icon> {
    macro_rules! marks {
        ($($id:pat => $file:literal,)*) => {
            match name {
                $($id => ($file, include_bytes!(concat!("../assets/logos/", $file, ".svg")).as_slice()),)*
                _ => return None,
            }
        };
    }
    let (file, bytes): (&'static str, &'static [u8]) = marks! {
        "claude" | "anthropic" => "claude",
        "codex" => "codex",
        "openai" => "openai",
        "agy" => "antigravity",
        "google" | "gemini" => "gemini",
        "vertex" => "vertexai",
        "openrouter" => "openrouter",
        "groq" => "groq",
        "mistral" => "mistral",
        "xai" => "xai",
        "deepseek" => "deepseek",
        "ollama" | "ollama-cloud" => "ollama",
        "lmstudio" => "lmstudio",
        "github" => "github",
        "firecrawl" => "firecrawl",
        "bedrock" => "bedrock",
        "azure" => "azure",
        "cerebras" => "cerebras",
        "fireworks" => "fireworks",
        "together" => "together",
        "huggingface" => "huggingface",
        "nvidia" => "nvidia",
        "moonshot" => "moonshot",
        "minimax" => "minimax",
        "zai" => "zai",
        "vercel" => "vercel",
    };
    // An icon keeps its bytes in shared storage: build each mark once and
    // hand out clones, instead of copying the file on every frame.
    thread_local! {
        static MARKS: std::cell::RefCell<std::collections::HashMap<&'static str, Icon>> =
            Default::default();
    }
    Some(MARKS.with_borrow_mut(|marks| {
        marks
            .entry(file)
            .or_insert_with(|| Icon::default().data(bytes))
            .clone()
    }))
}
/// The real logo of a known harness or API provider, in its brand colour.
/// `None` for the rest, which keep whatever stock glyph the caller shows.
pub fn provider_logo(name: &str, size: f32) -> Option<Icon> {
    Some(
        provider_mark(name)?
            .size(px(size))
            .text_color(rgb(provider_tone(name))),
    )
}
/// What stands for a harness everywhere: its logo when it has one, else its
/// stock glyph, already in the harness's colour. A later `.text_color`
/// replaces the tint, for a selected or disabled state.
pub fn provider_glyph(name: &str, size: f32) -> Icon {
    provider_logo(name, size)
        .unwrap_or_else(|| glyph(provider_icon(name), size).text_color(rgb(provider_tone(name))))
}
pub fn short(s: &str, max: usize) -> String {
    if let Some((i, _)) = s.char_indices().nth(max) {
        format!("{}…", &s[..i])
    } else {
        s.into()
    }
}
