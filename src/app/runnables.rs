//! What the open checkout can run. The engine reads it from the folder's
//! manifests and scripts and asks the small model what else there is; the
//! top bar's Run button lists both and starts one in the terminal.
use super::*;
use gpui::{
    base::input::{MoveDown, MoveUp},
    component::tooltip::Tooltip,
};

const WIDTH: f32 = 430.;
// Heights of the list's lines, which is how the menu knows its own.
const CAPTION: f32 = 28.;
const ROW: f32 = 46.;
const SPACING: f32 = 2.;

#[derive(Default)]
pub(super) struct Runnables {
    items: Vec<Runnable>,
    /// The project, conversation and folder the list was last asked for.
    asked: (String, String, String),
    /// The engine has answered for that folder.
    loaded: bool,
    /// The model is still being asked what else could run.
    suggesting: bool,
    /// The row under the keyboard cursor, among those the filter leaves.
    pick: usize,
    /// Where the Run button sits: a press on it is not a press outside its menu.
    spot: Rc<Cell<Bounds<Pixels>>>,
    scroll: ScrollHandle,
}

/// One line of the menu's list.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Line {
    /// The source the items under it share, named by the first of them.
    Caption(usize),
    Item(usize),
}

/// The items `filter` leaves, in their order, under one caption per source.
fn outline(items: &[Runnable], filter: &str) -> Vec<Line> {
    let query = fuzzy::query(filter);
    let mut lines = Vec::new();
    let mut source = None;
    for (index, item) in items.iter().enumerate() {
        let text = format!("{} {} {}", item.title, item.command, item.source);
        if !query.is_empty() && query.score(&text).is_none() {
            continue;
        }
        if source != Some(&item.source) {
            lines.push(Line::Caption(index));
            source = Some(&item.source);
        }
        lines.push(Line::Item(index));
    }
    lines
}
/// The item under the cursor and its place among the list's lines.
fn picked_line(lines: &[Line], pick: usize) -> Option<(usize, usize)> {
    lines
        .iter()
        .enumerate()
        .filter_map(|(at, line)| match line {
            Line::Item(index) => Some((at, *index)),
            _ => None,
        })
        .nth(pick)
}

impl Torque {
    /// Whether the list is the one for the conversation on screen.
    fn runnables_current(&self) -> bool {
        let (project, thread, cwd) = &self.runnables.asked;
        let open = &self.workspace;
        *project == open.project && *thread == open.thread && *cwd == open.cwd
    }
    /// Asks the engine what the open folder can run. With `suggest` the small
    /// model is asked as well, unless it already was for these files.
    fn list_runnables(&mut self, suggest: bool, cx: &mut Context<Self>) {
        let open = &self.workspace;
        if self.runnables.asked.2 != open.cwd {
            // Another folder's commands are not offered while this one is read.
            self.runnables.items.clear();
            self.runnables.loaded = false;
            self.runnables.suggesting = false;
        }
        self.runnables.asked = (open.project.clone(), open.thread.clone(), open.cwd.clone());
        self.issue(json!({"op":"runnables","suggest":suggest}), cx)
    }
    pub(super) fn on_runnables(&mut self, cwd: String, items: Vec<Runnable>, suggesting: bool) {
        if cwd != self.workspace.cwd {
            return;
        }
        self.runnables.items = items;
        self.runnables.loaded = true;
        self.runnables.suggesting = suggesting;
    }
    fn toggle_runnables(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.popup == Popup::Runnables {
            return self.close_runnables(w, cx);
        }
        self.fields.set("runnable", "", w, cx);
        self.fields.focus("runnable", w, cx);
        self.runnables.pick = 0;
        self.runnables.scroll = ScrollHandle::new();
        self.list_runnables(true, cx);
        self.set_popup(Popup::Runnables, cx)
    }
    /// The keyboard goes back to the terminal's prompt, or to the message box
    /// while the terminal is shut.
    fn leave_runnables(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let field = if self.dock {
            &self.fields.script
        } else {
            &self.composer.field
        };
        field.update(cx, |field, cx| field.focus(w, cx))
    }
    /// Shuts the menu and hands the keyboard back.
    fn close_runnables(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.leave_runnables(w, cx);
        self.set_popup(Popup::None, cx)
    }
    /// What a frame found out of step: a list for another conversation, or
    /// the menu's filter still holding the keyboard after Escape shut it.
    fn settle_runnables(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.runnables_current() {
            self.list_runnables(self.popup == Popup::Runnables, cx)
        }
        if self.popup != Popup::Runnables && self.fields.focused("runnable", w, cx) {
            self.leave_runnables(w, cx)
        }
    }
    /// Runs it in the terminal, opened if it was shut, on the device the
    /// terminal runs on.
    fn run_runnable(&mut self, index: usize, w: &mut Window, cx: &mut Context<Self>) {
        let Some(item) = self.runnables.items.get(index) else {
            return;
        };
        let command = item.command.clone();
        if self.console.history.last() != Some(&command) {
            self.console.history.push(command.clone());
        }
        self.console.recall = None;
        self.console.scroll.scroll_to_bottom();
        self.dock = true;
        self.close_runnables(w, cx);
        self.run_script(command, self.console.device.clone(), String::new(), cx);
    }
    /// Enter in the filter runs the row under the cursor.
    pub(super) fn run_picked(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let filter = self.fields.get("runnable", cx);
        let lines = outline(&self.runnables.items, &filter);
        if let Some((_, index)) = picked_line(&lines, self.runnables.pick) {
            self.run_runnable(index, w, cx)
        }
    }
    fn step_runnable(&mut self, down: bool, cx: &mut Context<Self>) {
        let filter = self.fields.get("runnable", cx);
        let lines = outline(&self.runnables.items, &filter);
        let count = lines
            .iter()
            .filter(|line| matches!(line, Line::Item(_)))
            .count();
        if count == 0 {
            return;
        }
        let pick = self.runnables.pick.min(count - 1);
        self.runnables.pick = (pick + if down { 1 } else { count - 1 }) % count;
        if let Some((at, _)) = picked_line(&lines, self.runnables.pick) {
            // Going up onto a group's first row brings its caption along.
            let caption = (!down || at == 1) && matches!(lines[at - 1], Line::Caption(_));
            self.runnables
                .scroll
                .scroll_to_item(if caption { at - 1 } else { at });
        }
        cx.notify()
    }
    /// The Run button of the top bar, with its menu hung under it. In a
    /// narrow window it is the mark alone.
    pub(super) fn run_button(
        &self,
        width: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let open = self.popup == Popup::Runnables;
        if !self.runnables_current() || !open && self.fields.focused("runnable", w, cx) {
            cx.defer_in(w, |this, w, cx| this.settle_runnables(w, cx));
        }
        let shown = reveal("menu-runnables", open, 200, w, cx);
        let count = self.runnables.items.len();
        let spot = self.runnables.spot.clone();
        let bare = width < 640.;
        div()
            .relative()
            .flex_shrink_0()
            .ml(px(4.))
            .child(
                canvas(move |bounds, _, _| spot.set(bounds), |_, _, _, _| {})
                    .absolute()
                    .size_full(),
            )
            .child(
                control("run-menu", "Run something from this folder")
                    .h(px(28.))
                    .map(|el| {
                        if bare {
                            el.w(px(28.)).justify_center()
                        } else {
                            el.pl(px(9.)).pr(px(10.))
                        }
                    })
                    .gap(px(6.))
                    .rounded_full()
                    .bg(rgba(TINT))
                    .text_size(px(12.))
                    .text_color(rgb(FG))
                    .aria_expanded(open)
                    .when(open, picked)
                    .icon(glyph("play", 12.).text_color(rgb(ACCENT)))
                    .when(!bare, |el| el.child("Run"))
                    .when(count > 0 && !bare, |el| {
                        el.child(
                            div()
                                .font_family(MONO)
                                .text_size(px(10.5))
                                .text_color(rgb(MUTED))
                                .child(count.to_string()),
                        )
                    })
                    // The menu hangs where the tooltip would.
                    .when(!open, |el| {
                        el.tooltip(|w, c| Tooltip::new("What this folder can run").build(w, c))
                    })
                    .on_click(cx.listener(|this, _, w, cx| this.toggle_runnables(w, cx))),
            )
            .when(shown > 0.001, |el| {
                // Drawn after everything else: the menu hangs over the
                // conversation, which is painted after the bar.
                el.child(deferred(self.runnables_menu(shown, width, w, cx)))
            })
            .into_any_element()
    }
    fn runnable_row(&self, index: usize, selected: bool, cx: &mut Context<Self>) -> Div {
        let item = &self.runnables.items[index];
        let group = SharedString::from(format!("runnable-{index}"));
        let (title, command) = (item.title.clone(), item.command.clone());
        let hint = item.detail.clone();
        let tone = if item.suggested { CYAN } else { MUTED };
        let actions = hover_actions(group.clone())
            .right(px(6.))
            .child(
                icon_button(
                    format!("runnable-prompt-{index}"),
                    "Put in the prompt",
                    "corner-down-left",
                )
                .size(px(26.))
                .on_click(cx.listener(move |this, _, w, cx| {
                    this.fields
                        .script
                        .update(cx, |field, cx| field.set_text(command.clone(), w, cx));
                    this.dock = true;
                    this.close_runnables(w, cx)
                })),
            )
            .when(item.suggested, |el| {
                let (title, source) = (item.title.clone(), item.command.clone());
                el.child(
                    icon_button(
                        format!("runnable-save-{index}"),
                        "Save as a script",
                        "bookmark-plus",
                    )
                    .size(px(26.))
                    .on_click(cx.listener(move |this, _, w, cx| {
                        let save = json!({"op":"action","id":"","title":title,"source":source});
                        this.issue(save, cx);
                        this.console.saving = true;
                        this.fields.focus("runnable", w, cx);
                        this.notify(
                            format!("Saved “{title}” with this project's scripts."),
                            false,
                            cx,
                        )
                    })),
                )
            });
        row()
            .group(group)
            .relative()
            .w_full()
            .flex_shrink_0()
            .child(
                control(format!("runnable-{index}"), title.clone())
                    .w_full()
                    .h(px(ROW))
                    .px(px(7.))
                    .gap(px(11.))
                    .rounded(px(14.))
                    .aria_selected(selected)
                    .when(selected, picked)
                    .child(
                        row()
                            .size(px(28.))
                            .flex_shrink_0()
                            .justify_center()
                            .rounded(px(9.))
                            .bg(rgba(TINT))
                            .border_1()
                            .border_color(rgba(if selected { 0xffe60066 } else { 0 }))
                            .child(
                                glyph(if item.suggested { "sparkles" } else { "play" }, 14.)
                                    .text_color(rgb(if selected { ACCENT } else { tone })),
                            ),
                    )
                    .child(
                        col()
                            .flex_1()
                            .child(div().truncate().text_color(rgb(FG)).child(title))
                            .child(
                                div()
                                    .truncate()
                                    .font_family(MONO)
                                    .text_size(px(11.5))
                                    .line_height(px(16.))
                                    .text_color(rgb(MUTED))
                                    .child(item.command.clone()),
                            ),
                    )
                    .when(selected, |el| el.child(kbd("↵")))
                    .when(!hint.is_empty(), |el| {
                        el.tooltip(move |w, c| Tooltip::new(hint.clone()).build(w, c))
                    })
                    .on_click(cx.listener(move |this, _, w, cx| this.run_runnable(index, w, cx))),
            )
            .child(actions)
    }
    fn runnables_menu(
        &self,
        shown: f32,
        width: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let state = &self.runnables;
        let filter = self.fields.get("runnable", cx);
        let lines = outline(&state.items, &filter);
        let cursor = picked_line(&lines, state.pick).or_else(|| picked_line(&lines, 0));
        // Suggestions end the list, usually below its fold: the header says
        // when they are being asked for, and then how many came.
        let suggested = lines
            .iter()
            .filter(|line| matches!(line, Line::Item(index) if state.items[*index].suggested))
            .count();
        let first = lines
            .iter()
            .position(|line| matches!(line, Line::Caption(index) if state.items[*index].suggested));
        let folder = self
            .workspace
            .cwd
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or_default()
            .to_owned();
        let head = row()
            .h(px(28.))
            .px(px(9.))
            .gap(px(8.))
            .flex_shrink_0()
            .child(eyebrow("Run").text_color(rgb(ACCENT)))
            .child(
                dim(short(&folder, 28))
                    .font_family(MONO)
                    .text_size(px(10.5))
                    .text_color(rgb(FAINT)),
            )
            .child(space())
            .map(|el| {
                let note = |text: &str| {
                    row()
                        .gap(px(5.))
                        .text_size(px(11.))
                        .text_color(rgb(MUTED))
                        .child(glyph("sparkles", 11.).text_color(rgb(CYAN)))
                        .child(text.to_owned())
                };
                if !state.loaded || self.busy("runnables") {
                    el.child(dim("Reading the folder…").text_size(px(11.)))
                } else if state.suggesting {
                    el.child(pulse("runnables-asking", note("Finding more…")))
                } else if let Some(at) = first {
                    let rows = at
                        - lines[..at]
                            .iter()
                            .filter(|line| matches!(line, Line::Caption(_)))
                            .count();
                    el.child(
                        control("runnables-suggested", "Show the suggestions")
                            .h(px(20.))
                            .px(px(7.))
                            .rounded_full()
                            .child(note(&format!("{suggested} suggested")))
                            .on_click(cx.listener(move |this, _, w, cx| {
                                this.runnables.pick = rows;
                                this.runnables.scroll.scroll_to_top_of_item(at);
                                this.fields.focus("runnable", w, cx);
                                cx.notify()
                            })),
                    )
                } else {
                    el
                }
            });
        let search = row()
            .mx(px(3.))
            .mb(px(4.))
            .pl(px(11.))
            .pr(px(6.))
            .h(px(36.))
            .flex_shrink_0()
            .rounded_full()
            .bg(rgba(WELL))
            .border_1()
            .border_color(rgba(LINE))
            .gap(px(6.))
            .child(glyph("search", 14.).text_color(rgb(MUTED)))
            .child(
                div().flex_1().child(
                    self.fields
                        .input("runnable")
                        .appearance(false)
                        .bordered(false)
                        .cleanable(true),
                ),
            );
        let mut list = col()
            .id("runnables-list")
            .w_full()
            .gap(px(SPACING))
            .overflow_y_scroll()
            .track_scroll(&state.scroll);
        let mut tall = SPACING * lines.len().saturating_sub(1) as f32;
        for line in &lines {
            list = match *line {
                Line::Caption(index) => {
                    let item = &state.items[index];
                    tall += CAPTION;
                    list.child(
                        row()
                            .h(px(CAPTION))
                            .flex_shrink_0()
                            .px(px(9.))
                            .pt(px(8.))
                            .gap(px(6.))
                            .when(item.suggested, |el| {
                                el.child(glyph("sparkles", 11.).text_color(rgb(CYAN)))
                            })
                            .child(eyebrow(&item.source)),
                    )
                }
                Line::Item(index) => {
                    tall += ROW;
                    let selected = cursor.is_some_and(|(_, at)| at == index);
                    let entry = self.runnable_row(index, selected, cx);
                    if !state.items[index].suggested {
                        list.child(entry)
                    } else {
                        // A suggestion arrives after the list is on screen.
                        let id = SharedString::from(format!("runnable-in-{index}"));
                        let arrived = appear(id, 260, w, cx);
                        list.child(entry.opacity(arrived))
                    }
                }
            };
        }
        if lines.is_empty() {
            tall = 64.;
            list = list.child(
                dim(if !state.loaded {
                    "Reading the folder…".to_owned()
                } else if !filter.trim().is_empty() {
                    format!("Nothing here matches “{}”.", filter.trim())
                } else {
                    "Nothing to run was found here. Add a script to package.json, a Makefile \
                     target or a file in scripts/ and it shows up."
                        .to_owned()
                })
                .px(px(9.))
                .py(px(10.)),
            );
        }
        // Whatever the window leaves under the bar, less the menu's own frame.
        let room = (w.viewport_size().height.as_f32() - TOP - 4. * GAP).clamp(220., 470.);
        let tall = glide("runnables-height", tall.min(room - 118.), 180, w, cx);
        let hints = [("↑↓", "move"), ("↵", "run"), ("esc", "close")]
            .into_iter()
            .skip(if lines.is_empty() { 2 } else { 0 })
            .flat_map(|(key, hint)| [kbd(key), div().mr(px(6.)).child(hint)]);
        glass()
            .id("runnables-menu")
            .occlude()
            .absolute()
            .right(px(0.))
            .top(relative(1.))
            .mt(px(8. - (1. - shown) * 10.))
            .opacity(shown)
            .w(px(WIDTH.min(width - 24.)))
            .rounded(px(24.))
            .on_mouse_down_out(cx.listener(|this, press: &MouseDownEvent, w, cx| {
                let button = this.runnables.spot.get();
                if this.popup == Popup::Runnables && !button.contains(&press.position) {
                    this.close_runnables(w, cx)
                }
            }))
            // The filter binds ↑ and ↓ itself; the menu takes them first.
            .capture_action(cx.listener(|this, _: &MoveUp, _, cx| this.step_runnable(false, cx)))
            .capture_action(cx.listener(|this, _: &MoveDown, _, cx| this.step_runnable(true, cx)))
            // Typing narrows the list: the cursor goes back to its first row.
            .capture_key_down(cx.listener(|this, press: &KeyDownEvent, _, _| {
                if !matches!(press.keystroke.key.as_str(), "up" | "down" | "enter") {
                    this.runnables.pick = 0
                }
            }))
            .child(head)
            .child(search)
            .child(list.h(px(tall)))
            .child(
                row()
                    .h(px(26.))
                    .px(px(9.))
                    .gap(px(5.))
                    .flex_shrink_0()
                    .text_size(px(11.))
                    .text_color(rgb(FAINT))
                    .children(hints),
            )
    }
}

#[cfg(test)]
mod tests {
    // Named one by one: a glob would bring in the toolkit's own `test`
    // attribute in place of the standard one.
    use super::{Line, Runnable, outline, picked_line};

    fn item(title: &str, command: &str, source: &str) -> Runnable {
        Runnable {
            title: title.into(),
            command: command.into(),
            source: source.into(),
            ..Default::default()
        }
    }
    fn sample() -> Vec<Runnable> {
        vec![
            item("dev", "bun run dev", "package.json"),
            item("build", "bun run build", "package.json"),
            item("build", "make build", "Makefile"),
            item("seed.sh", "bash scripts/seed.sh", "scripts/"),
        ]
    }

    #[test]
    fn items_are_grouped_under_their_source() {
        use Line::*;
        assert_eq!(
            outline(&sample(), ""),
            [
                Caption(0),
                Item(0),
                Item(1),
                Caption(2),
                Item(2),
                Caption(3),
                Item(3)
            ]
        );
    }
    #[test]
    fn a_filter_keeps_matches_by_title_command_or_source_with_their_captions() {
        use Line::*;
        let items = sample();
        assert_eq!(
            outline(&items, "build"),
            [Caption(1), Item(1), Caption(2), Item(2)]
        );
        assert_eq!(outline(&items, "make"), [Caption(2), Item(2)]);
        assert_eq!(outline(&items, "scripts"), [Caption(3), Item(3)]);
        assert_eq!(outline(&items, "deploy"), []);
    }
    #[test]
    fn the_cursor_counts_rows_not_captions() {
        let items = sample();
        let all = outline(&items, "");
        assert_eq!(picked_line(&all, 0), Some((1, 0)));
        assert_eq!(picked_line(&all, 2), Some((4, 2)));
        assert_eq!(picked_line(&all, 4), None);
        let some = outline(&items, "build");
        assert_eq!(picked_line(&some, 1), Some((3, 2)));
    }
}
