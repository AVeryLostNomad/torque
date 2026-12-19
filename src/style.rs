use chrono::{Local, TimeZone};
use gpui::{
    component::{Icon, Theme, tooltip::Tooltip},
    prelude::FluentBuilder as _,
    *,
};

pub const FG: u32 = 0xf1eff9;
pub const TEXT: u32 = 0xd6d6e4;
pub const MUTED: u32 = 0xa6a6bb;
pub const FAINT: u32 = 0x9494ab;
pub const ACCENT: u32 = 0xc2afff;
pub const MINT: u32 = 0x82debd;
pub const AMBER: u32 = 0xf1c285;
pub const RED: u32 = 0xff9c9e;
pub const INK: u32 = 0x191628;
pub const SURFACE: u32 = 0x282836;
pub const LINE: u32 = 0xffffff17;
pub const HOVER: u32 = 0xffffff0e;
pub const SELECT: u32 = 0xb6a7ff23;
pub const CANVAS: u32 = 0x191922;
pub const GLASS: u32 = 0x252532df;
pub const MONO: &str = if cfg!(windows) { "Consolas" } else { "Menlo" };
pub const RAIL: f32 = 254.;
pub const TOP: f32 = 53.;

pub fn install(cx: &mut App) {
    Theme::update(cx, |theme| {
        theme.background = rgba(0x17172240).into();
        theme.foreground = rgb(FG).into();
        theme.muted_foreground = rgb(MUTED).into();
        theme.muted = rgb(SURFACE).into();
        theme.border = rgba(LINE).into();
        theme.input = rgba(0xffffff22).into();
        theme.accent = rgba(SELECT).into();
        theme.link = rgb(ACCENT).into();
        theme.link_hover = rgb(FG).into();
        theme.primary = rgb(ACCENT).into();
        theme.primary_foreground = rgb(INK).into();
        theme.caret = rgb(ACCENT).into();
        theme.ring = rgba(0xc2afff77).into();
        theme.selection = rgba(0xb398ff66).into();
        theme.popover = rgb(0x343344).into();
        theme.popover_foreground = rgb(FG).into();
    });
}
pub fn row() -> Div {
    div().flex().flex_row().items_center().min_w_0()
}
pub fn col() -> Div {
    div().flex().flex_col().min_h_0().min_w_0()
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
        .line_height(px(18.))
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
pub fn mark(size: f32) -> Icon {
    Icon::default()
        .data(include_bytes!("../assets/torque.svg"))
        .size(px(size))
        .text_color(rgb(ACCENT))
}
pub fn glass() -> Div {
    col()
        .bg(rgb(0x2c2b3b))
        .rounded(px(14.))
        .border_1()
        .border_color(rgba(0xffffff22))
        .p(px(6.))
        .gap(px(2.))
}
pub fn inset() -> Div {
    col()
        .rounded(px(10.))
        .bg(rgba(0x09091258))
        .border_1()
        .border_color(rgba(LINE))
        .p(px(11.))
        .gap(px(7.))
}
pub type Control = gpui::base::ObservedElement<Stateful<Div>>;
fn clickable(id: impl Into<SharedString>, name: impl Into<SharedString>) -> Control {
    row()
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
        .h(px(30.))
        .rounded(px(7.))
        .flex_shrink_0()
        .cursor_pointer()
        .focus_visible(|s| s.border_1().border_color(rgb(ACCENT)))
}
pub fn control(id: impl Into<SharedString>, name: impl Into<SharedString>) -> Control {
    clickable(id, name)
        .hover(|s| s.bg(rgba(HOVER)).text_color(rgb(FG)))
        .active(|s| s.bg(rgba(SELECT)))
}
fn accent_control(id: impl Into<SharedString>, name: impl Into<SharedString>) -> Control {
    clickable(id, name)
        .bg(rgb(ACCENT))
        .text_color(rgb(INK))
        .hover(|s| s.bg(rgb(0xd3c4ff)))
        .active(|s| s.bg(rgb(0xaa94ee)))
}
pub fn send_button(id: &'static str, name: &'static str, icon: &'static str) -> Control {
    accent_control(id, name)
        .size(px(33.))
        .rounded_full()
        .justify_center()
        .tooltip(move |w, c| Tooltip::new(name).build(w, c))
        .child(glyph(icon, 17.))
}
pub fn icon_button(
    id: impl Into<SharedString>,
    name: impl Into<SharedString>,
    icon: &'static str,
) -> Control {
    let name = name.into();
    control(id, name.clone())
        .w(px(30.))
        .justify_center()
        .text_color(rgb(MUTED))
        .tooltip(move |w, c| Tooltip::new(name.clone()).build(w, c))
        .child(glyph(icon, 16.))
}
pub fn button(
    id: impl Into<SharedString>,
    name: impl Into<SharedString>,
    icon: &'static str,
) -> Control {
    let name = name.into();
    control(id, name.clone())
        .px(px(10.))
        .bg(rgba(0xffffff0d))
        .border_1()
        .border_color(rgba(LINE))
        .font_weight(FontWeight::MEDIUM)
        .when(!icon.is_empty(), |el| el.child(glyph(icon, 14.)))
        .child(name)
}
pub fn primary(
    id: impl Into<SharedString>,
    name: impl Into<SharedString>,
    icon: &'static str,
) -> Control {
    let name = name.into();
    accent_control(id, name.clone())
        .px(px(10.))
        .font_weight(FontWeight::MEDIUM)
        .when(!icon.is_empty(), |el| el.child(glyph(icon, 14.)))
        .child(name)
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
        .px(px(9.))
        .gap(px(9.))
        .aria_selected(selected)
        .when(selected, |el| el.bg(rgba(SELECT)).text_color(rgb(ACCENT)))
        .when(!icon.is_empty(), |el| el.child(glyph(icon, 15.)))
        .child(div().flex_1().truncate().child(name))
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
pub fn provider_label(name: &str) -> &'static str {
    match name {
        "codex" => "ChatGPT",
        "claude" => "Claude",
        "agy" => "Antigravity",
        _ => "Torque",
    }
}
pub fn provider_icon(name: &str) -> &'static str {
    match name {
        "codex" => "hexagon",
        "claude" => "asterisk",
        "agy" => "orbit",
        _ => "square-terminal",
    }
}
pub fn short(s: &str, max: usize) -> String {
    if let Some((i, _)) = s.char_indices().nth(max) {
        format!("{}…", &s[..i])
    } else {
        s.into()
    }
}
