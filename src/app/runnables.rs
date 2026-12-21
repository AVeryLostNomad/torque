//! Saved project commands, tasks found in the checkout and suggestions.
//! The top bar's Run button starts them in the dock's temporary Run tab.
use super::*;
use gpui::{
    base::input::{IndentInline, MoveDown, MoveUp},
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
    editor: Option<CommandEditor>,
}

#[derive(Default)]
struct CommandEditor {
    /// Empty for a new project script.
    id: String,
    /// The save ticket and, for Save & run, the exact script submitted.
    saving: Option<(u64, Option<String>)>,
    error: Option<String>,
}

impl Runnables {
    pub(super) fn save_failed(&mut self, message: &str) -> bool {
        if let Some(editor) = &mut self.editor
            && editor.saving.take().is_some()
        {
            editor.error = Some(message.to_owned());
            return true;
        }
        false
    }
}

/// Borrow the two lists in place. A project edit or a late batch of
/// suggestions can replace either one while the menu is open.
struct Entry<'a> {
    title: &'a str,
    command: &'a str,
    source: &'a str,
    detail: &'a str,
    suggested: bool,
    saved: Option<&'a str>,
}

fn entries<'a>(
    actions: &'a [QuickAction],
    found: &'a [Runnable],
) -> impl Iterator<Item = Entry<'a>> {
    let saved = actions.iter().rev().map(|a| Entry {
        title: &a.title,
        command: &a.source,
        source: "Saved",
        detail: &a.author,
        suggested: false,
        saved: Some(&a.id),
    });
    let discovered = found
        .iter()
        .filter(|item| !item.suggested || !actions.iter().any(|a| a.source == item.command))
        .map(|item| Entry {
            title: &item.title,
            command: &item.command,
            source: &item.source,
            detail: &item.detail,
            suggested: item.suggested,
            saved: None,
        });
    saved.chain(discovered)
}

/// One line of the menu's list.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Line {
    /// The source the items under it share, named by the first of them.
    Caption(usize),
    Item(usize),
}

/// The items `filter` leaves, in their order, under one caption per source.
fn outline(items: &[Entry], filter: &str) -> Vec<Line> {
    let query = fuzzy::query(filter);
    let mut lines = Vec::new();
    let mut source = None;
    for (index, item) in items.iter().enumerate() {
        if !query.is_empty()
            && query
                .score(&format!("{} {} {}", item.title, item.command, item.source))
                .is_none()
        {
            continue;
        }
        if source != Some(item.source) {
            lines.push(Line::Caption(index));
            source = Some(item.source);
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
    fn run_items(&self) -> Vec<Entry<'_>> {
        entries(&self.workspace.actions, &self.runnables.items).collect()
    }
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
        self.runnables.editor = None;
        self.fields.set("runnable", "", w, cx);
        self.fields.focus("runnable", w, cx);
        self.runnables.pick = 0;
        self.runnables.scroll = ScrollHandle::new();
        self.list_runnables(true, cx);
        self.set_popup(Popup::Runnables, cx)
    }
    fn editing_runnables(&self, w: &Window, cx: &App) -> bool {
        self.fields.focused("runnable", w, cx)
            || self.fields.focused("runName", w, cx)
            || self.fields.run_command.focus_handle(cx).is_focused(w)
    }
    fn leave_runnables(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.dock {
            self.focus_terminal(w, cx)
        } else {
            self.composer
                .field
                .update(cx, |field, cx| field.focus(w, cx))
        }
    }
    /// Shuts the menu and hands the keyboard back.
    pub(super) fn close_runnables(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.leave_runnables(w, cx);
        self.set_popup(Popup::None, cx)
    }
    pub(super) fn escape_runnables(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.runnables.editor.take().is_some() {
            self.fields.focus("runnable", w, cx);
            cx.notify();
        } else {
            self.close_runnables(w, cx)
        }
    }
    /// What a frame found out of step: a list for another conversation, or
    /// the menu's filter still holding the keyboard after Escape shut it.
    fn settle_runnables(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.runnables_current() {
            self.list_runnables(self.popup == Popup::Runnables, cx)
        }
        if self.popup != Popup::Runnables && self.editing_runnables(w, cx) {
            self.leave_runnables(w, cx)
        }
    }
    fn edit_runnable(&mut self, id: &str, w: &mut Window, cx: &mut Context<Self>) {
        let (name, source) = if id.is_empty() {
            (String::new(), self.fields.get("runnable", cx))
        } else if let Some(action) = self.workspace.actions.iter().find(|a| a.id == id) {
            (action.title.clone(), action.source.clone())
        } else {
            return;
        };
        self.runnables.editor = Some(CommandEditor {
            id: id.into(),
            ..Default::default()
        });
        self.fields.set("runName", name, w, cx);
        self.fields.run_command.update(cx, |field, cx| {
            field.set_text(source, w, cx);
            field.focus(w, cx);
        });
        cx.notify()
    }
    pub(super) fn save_runnable(&mut self, run: bool, w: &mut Window, cx: &mut Context<Self>) {
        let Some(editor) = &self.runnables.editor else {
            return;
        };
        if self.popup != Popup::Runnables || self.readonly() || self.busy("action") {
            return;
        }
        let source = self.fields.run_command.read(cx).text().to_owned();
        if source.trim().is_empty() {
            self.fields
                .run_command
                .update(cx, |field, cx| field.focus(w, cx));
            return;
        }
        let name = self.fields.get("runName", cx);
        let title = if name.trim().is_empty() {
            short(source.trim().lines().next().unwrap_or_default(), 40)
        } else {
            name.trim().to_owned()
        };
        self.issue(json!({
            "op":"action", "project":self.workspace.project, "id":editor.id, "title":title, "source":source
        }), cx);
        if let Some(editor) = &mut self.runnables.editor {
            editor.error = None;
            editor.saving = Some((self.sequence, run.then_some(source)));
        }
    }
    pub(super) fn runnable_saved(&mut self, ticket: u64, w: &mut Window, cx: &mut Context<Self>) {
        let Some(editor) = &mut self.runnables.editor else {
            return;
        };
        if self.popup != Popup::Runnables || !matches!(editor.saving, Some((id, _)) if id == ticket)
        {
            return;
        }
        if let Some((_, Some(command))) = editor.saving.take() {
            self.run_runnable(command, w, cx);
        } else {
            self.runnables.pick = self
                .workspace
                .actions
                .iter()
                .rev()
                .position(|a| a.id == editor.id)
                .unwrap_or(0);
            self.runnables
                .scroll
                .scroll_to_item(self.runnables.pick + 1);
            self.fields.set("runnable", "", w, cx);
            self.escape_runnables(w, cx);
        }
    }
    fn run_runnable(&mut self, command: String, w: &mut Window, cx: &mut Context<Self>) {
        self.close_runnables(w, cx);
        self.run_configuration(command, cx);
    }
    /// Enter in the filter runs the row under the cursor.
    pub(super) fn run_picked(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.popup != Popup::Runnables || self.runnables.editor.is_some() {
            return;
        }
        let filter = self.fields.get("runnable", cx);
        let items = self.run_items();
        let lines = outline(&items, &filter);
        if let Some((_, index)) =
            picked_line(&lines, self.runnables.pick).or_else(|| picked_line(&lines, 0))
        {
            self.run_runnable(items[index].command.to_owned(), w, cx)
        } else if !filter.trim().is_empty() {
            self.edit_runnable("", w, cx)
        }
    }
    fn step_runnable(&mut self, down: bool, cx: &mut Context<Self>) {
        let filter = self.fields.get("runnable", cx);
        let lines = outline(&self.run_items(), &filter);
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
        if !self.runnables_current() || !open && self.editing_runnables(w, cx) {
            cx.defer_in(w, |this, w, cx| this.settle_runnables(w, cx));
        }
        let shown = reveal("menu-runnables", open, 200, w, cx);
        let count = entries(&self.workspace.actions, &self.runnables.items).count();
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
    fn runnable_row(
        &self,
        index: usize,
        item: &Entry,
        selected: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let group = SharedString::from(format!("runnable-{index}"));
        let title = item.title.to_owned();
        let command = SharedString::from(item.command.to_owned());
        let prompt = command.clone();
        let mut lines = item.command.trim().lines();
        let first = lines.next().unwrap_or_default();
        let extra = lines.count();
        let named = title != first;
        let hint = if item.saved.is_some() {
            format!("Saved by {}", item.detail)
        } else {
            item.detail.to_owned()
        };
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
                        .update(cx, |field, cx| field.set_text(prompt.to_string(), w, cx));
                    this.set_popup(Popup::None, cx);
                    this.show_terminal(TerminalTab::Terminal, w, cx)
                })),
            )
            .when_some(item.saved, |el, id| {
                let id = id.to_owned();
                el.child(
                    icon_button(format!("runnable-edit-{index}"), "Edit command", "pencil")
                        .size(px(26.))
                        .on_click(cx.listener(move |this, _, w, cx| this.edit_runnable(&id, w, cx))),
                )
            })
            .when(item.suggested, |el| {
                let (title, source) = (title.clone(), item.command.to_owned());
                el.child(
                    icon_button(
                        format!("runnable-save-{index}"),
                        "Save as a script",
                        "bookmark-plus",
                    )
                    .size(px(26.))
                    .on_click(cx.listener(move |this, _, w, cx| {
                        let save = json!({"op":"action","project":this.workspace.project,"id":"","title":title,"source":source});
                        this.issue(save, cx);
                        this.fields.focus("runnable", w, cx)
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
                            .when(named, |el| {
                                el.child(div().truncate().text_color(rgb(FG)).child(title))
                            })
                            .child(
                                div()
                                    .truncate()
                                    .font_family(MONO)
                                    .text_size(px(if named { 11.5 } else { 12.5 }))
                                    .line_height(px(16.))
                                    .text_color(rgb(if named { MUTED } else { FG }))
                                    .child(short(first, 100)),
                            ),
                    )
                    .when(extra > 0, |el| {
                        let unit = if extra == 1 { "line" } else { "lines" };
                        el.child(
                            dim(format!("+{extra} {unit}"))
                                .text_size(px(11.))
                                .flex_shrink_0(),
                        )
                    })
                    .when(selected, |el| el.child(kbd("↵")))
                    .when(!hint.is_empty(), |el| {
                        el.tooltip(move |w, c| Tooltip::new(hint.clone()).build(w, c))
                    })
                    .on_click(cx.listener(move |this, _, w, cx| {
                        this.run_runnable(command.to_string(), w, cx)
                    })),
            )
            .child(actions)
    }
    fn command_editor(&self, editor: &CommandEditor, cx: &mut Context<Self>) -> Div {
        let new = editor.id.is_empty();
        let saving = editor.saving.is_some();
        let enabled =
            !self.busy("action") && !self.fields.run_command.read(cx).text().trim().is_empty();
        let scope = if self.local_project() {
            "Saved in this project on this device."
        } else {
            "Shared with everyone on this project."
        };
        col()
            .p(px(8.))
            .gap(px(9.))
            .child(
                row()
                    .h(px(24.))
                    .gap(px(7.))
                    .child(
                        eyebrow(if new { "Add command" } else { "Edit command" })
                            .text_color(rgb(ACCENT)),
                    )
                    .child(space())
                    .when(!new && !saving, |el| {
                        let id = editor.id.clone();
                        el.child(
                            icon_button("delete-runnable", "Delete command", "trash")
                                .size(px(26.))
                                .on_click(cx.listener(move |this, _, w, cx| {
                                    this.close_runnables(w, cx);
                                    this.delete_script(&id, cx)
                                })),
                        )
                    }),
            )
            .child(
                inset()
                    .px(px(10.))
                    .py(px(8.))
                    .gap(px(5.))
                    .child(
                        row()
                            .child(eyebrow("Command"))
                            .child(space())
                            .child(dim("Shift + Enter for a new line").text_size(px(11.))),
                    )
                    .child(self.fields.run_command.clone())
                    .capture_action(cx.listener(|this, _: &IndentInline, w, cx| {
                        this.fields.focus("runName", w, cx);
                        cx.stop_propagation();
                    }))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, w, cx| {
                            this.fields
                                .run_command
                                .update(cx, |field, cx| field.focus(w, cx))
                        }),
                    ),
            )
            .child(
                inset().px(px(4.)).py(px(1.)).child(
                    self.fields
                        .input("runName")
                        .appearance(false)
                        .bordered(false),
                ),
            )
            .child(dim(scope).px(px(3.)).text_size(px(11.5)))
            .when_some(editor.error.as_deref(), |el, message| {
                el.child(dim(short(message, 180)).px(px(3.)).text_color(rgb(RED)))
            })
            .child(
                row()
                    .gap(px(6.))
                    .child(
                        button("cancel-runnable", "Cancel", "")
                            .px(px(10.))
                            .on_click(cx.listener(|this, _, w, cx| this.escape_runnables(w, cx))),
                    )
                    .child(space())
                    .child(
                        button("save-run-runnable", "Save & run", "play")
                            .px(px(10.))
                            .when(!enabled, |el| el.still().opacity(0.45))
                            .when(enabled, |el| {
                                el.on_click(
                                    cx.listener(|this, _, w, cx| this.save_runnable(true, w, cx)),
                                )
                            }),
                    )
                    .child(
                        if enabled {
                            primary("save-runnable", "Save", "check").on_click(
                                cx.listener(|this, _, w, cx| this.save_runnable(false, w, cx)),
                            )
                        } else {
                            button(
                                "save-runnable",
                                if saving { "Saving…" } else { "Save" },
                                "check",
                            )
                            .still()
                            .opacity(0.5)
                        }
                        .px(px(12.)),
                    ),
            )
    }
    fn runnables_menu(
        &self,
        shown: f32,
        width: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let menu = glass()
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
            }));
        if let Some(editor) = &self.runnables.editor {
            return menu.child(self.command_editor(editor, cx));
        }
        let items = self.run_items();
        let state = &self.runnables;
        let filter = self.fields.get("runnable", cx);
        let lines = outline(&items, &filter);
        let cursor = picked_line(&lines, state.pick).or_else(|| picked_line(&lines, 0));
        // Suggestions end the list, usually below its fold: the header says
        // when they are being asked for, and then how many came.
        let suggested = lines
            .iter()
            .filter(|line| matches!(line, Line::Item(index) if items[*index].suggested))
            .count();
        let first = lines
            .iter()
            .position(|line| matches!(line, Line::Caption(index) if items[*index].suggested));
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
            .flex_1()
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
                    let item = &items[index];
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
                            .child(eyebrow(item.source)),
                    )
                }
                Line::Item(index) => {
                    tall += ROW;
                    let selected = cursor.is_some_and(|(_, at)| at == index);
                    let entry = self.runnable_row(index, &items[index], selected, cx);
                    if !items[index].suggested {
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
                    "No matches. Press Enter to add this command.".to_owned()
                } else {
                    "Add a command to run it from this project.".to_owned()
                })
                .px(px(9.))
                .py(px(10.)),
            );
        }
        // Whatever the window leaves under the bar, less the menu's own frame.
        let room = (w.viewport_size().height.as_f32() - TOP - 4. * GAP).clamp(220., 470.);
        let tall = glide("runnables-height", tall.min(room - 118.), 180, w, cx);
        let hints = [
            ("↑↓", "move"),
            ("↵", if lines.is_empty() { "add" } else { "run" }),
            ("esc", "close"),
        ]
        .into_iter()
        .skip(if !lines.is_empty() {
            0
        } else if filter.trim().is_empty() {
            2
        } else {
            1
        })
        .flat_map(|(key, hint)| [kbd(key), div().mr(px(6.)).child(hint)]);
        menu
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
            .child(
                row().mx(px(3.)).mb(px(4.)).gap(px(6.)).child(search).child(
                    button("add-runnable", "Add command", "plus")
                        .h(px(34.))
                        .px(px(10.))
                        .text_size(px(12.))
                        .text_color(rgb(ACCENT))
                        .on_click(cx.listener(|this, _, w, cx| this.edit_runnable("", w, cx))),
                ),
            )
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
    use super::{Line, QuickAction, Runnable, entries, outline, picked_line};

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
            outline(&entries(&[], &sample()).collect::<Vec<_>>(), ""),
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
        let found = sample();
        let items = entries(&[], &found).collect::<Vec<_>>();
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
        let found = sample();
        let items = entries(&[], &found).collect::<Vec<_>>();
        let all = outline(&items, "");
        assert_eq!(picked_line(&all, 0), Some((1, 0)));
        assert_eq!(picked_line(&all, 2), Some((4, 2)));
        assert_eq!(picked_line(&all, 4), None);
        let some = outline(&items, "build");
        assert_eq!(picked_line(&some, 1), Some((3, 2)));
    }
    #[test]
    fn saved_commands_lead_the_list_and_replace_their_suggestions() {
        use Line::*;
        let saved = [
            QuickAction {
                id: "one".into(),
                title: "Check".into(),
                source: "cargo check".into(),
                author: "me".into(),
            },
            QuickAction {
                id: "two".into(),
                title: "Demo".into(),
                source: "echo start\nbun run dev".into(),
                author: "me".into(),
            },
        ];
        let mut found = sample();
        let mut idea = item("Try checking", "cargo check", "Suggested");
        idea.suggested = true;
        found.push(idea);
        let items = entries(&saved, &found).collect::<Vec<_>>();
        assert_eq!(items.len(), 6);
        assert_eq!(items[0].saved, Some("two"));
        assert_eq!(items[0].command, "echo start\nbun run dev");
        assert_eq!(outline(&items, "saved"), [Caption(0), Item(0), Item(1)]);
        assert_eq!(outline(&items, "cargo"), [Caption(1), Item(1)]);
        assert_eq!(picked_line(&outline(&items, "demo"), 0), Some((1, 0)));
        assert_eq!(entries(&[], &found).count(), 5);
    }
}
