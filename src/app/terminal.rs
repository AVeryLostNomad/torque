//! The terminal docked under the conversation. Whatever is typed is Torque
//! Script: portable commands are translated for the device they run on, and
//! anything else is handed to that device's own shell.
use super::*;
use gpui::component::{
    input::{MoveEnd, MoveRight},
    tooltip::Tooltip,
};
use syntax::Code;

mod assist;
mod shell;

pub(super) use assist::{Assist, PLACEHOLDER};

// The engine echoes the caller's tag on both local and remote jobs.
const RUN_TAG: &str = "run-menu";
pub(super) fn job_tab(tag: &str) -> TerminalTab {
    if tag == RUN_TAG {
        TerminalTab::Run
    } else {
        TerminalTab::Terminal
    }
}

impl Job {
    fn belongs_to(&self, workspace: &Workspace, tab: TerminalTab) -> bool {
        self.tab == tab && self.project == workspace.project && self.thread == workspace.thread
    }
}

impl Console {
    fn scroll_for(&self, tab: TerminalTab) -> &ScrollHandle {
        match tab {
            TerminalTab::Terminal => &self.scroll,
            TerminalTab::Run => &self.run_scroll,
        }
    }
    pub(super) fn push_job(&mut self, job: Job) {
        // A busy Run tab must never evict ordinary terminal output.
        if self.jobs.iter().filter(|j| j.tab == job.tab).count() >= 24
            && let Some(i) = self
                .jobs
                .iter()
                .position(|j| j.tab == job.tab && j.exit.is_some())
        {
            self.jobs.remove(i);
        }
        self.scroll_for(job.tab).scroll_to_bottom();
        self.jobs.push(job);
    }
    fn jobs_for<'a>(
        &'a self,
        workspace: &'a Workspace,
        tab: TerminalTab,
    ) -> impl DoubleEndedIterator<Item = &'a Job> {
        self.jobs
            .iter()
            .filter(move |job| job.belongs_to(workspace, tab))
    }
    fn clear_finished(&mut self, workspace: &Workspace, tab: TerminalTab) {
        self.jobs
            .retain(|j| j.exit.is_none() || !j.belongs_to(workspace, tab));
    }
}

/// Output kept on screen per command; the rest stays one copy away.
const TAIL: usize = 12_000;
/// Lines of a script echoed above its output; the rest is folded away.
const ECHO: usize = 12;

/// The `›` a command line opens with. It is set in the font, size and line
/// box of the text beside it, so both stand on one baseline.
fn chevron(tone: u32) -> Div {
    div()
        .w(px(8.))
        .flex_shrink_0()
        .font_family(MONO)
        .font_weight(FontWeight::BOLD)
        .text_size(px(12.5))
        .line_height(px(20.))
        .text_color(rgb(tone))
        .child("›")
}

impl Torque {
    pub(super) fn show_terminal(
        &mut self,
        tab: TerminalTab,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.dock = true;
        self.console.tab = tab;
        self.focus_terminal(w, cx);
        cx.notify();
    }
    pub(super) fn focus_terminal(&self, w: &mut Window, cx: &mut Context<Self>) {
        match self.console.tab {
            TerminalTab::Terminal => self
                .fields
                .script
                .update(cx, |field, cx| field.focus(w, cx)),
            // The Run tab has no prompt. Don't send keys to a hidden editor.
            TerminalTab::Run => w.focus(&self.focus, cx),
        }
    }
    fn clear_terminal(&mut self, cx: &mut Context<Self>) {
        let ids: Vec<_> = self
            .console
            .jobs_for(&self.workspace, self.console.tab)
            .filter(|job| job.exit.is_some())
            .map(|job| &job.id)
            .collect();
        if !ids.is_empty() {
            self.issue(json!({"op":"forgetJobs","ids":ids}), cx);
        }
        self.console
            .clear_finished(&self.workspace, self.console.tab);
        cx.notify();
    }
    pub(super) fn run_configuration(&mut self, source: String, cx: &mut Context<Self>) {
        if !self.readonly() && !source.trim().is_empty() {
            self.run_script(source, self.console.device.clone(), RUN_TAG.into(), cx);
        }
    }
    pub(super) fn toggle_dock(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.dock = !self.dock;
        if self.popup == Popup::Runnables {
            self.popup = Popup::None;
        }
        if self.dock {
            self.focus_terminal(w, cx);
            self.console.scroll_for(self.console.tab).scroll_to_bottom();
        } else {
            self.composer
                .field
                .update(cx, |field, cx| field.focus(w, cx));
        }
        cx.notify();
    }
    pub(super) fn run_prompt(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let source = self.fields.script.read(cx).text().to_owned();
        if source.trim().is_empty() || self.readonly() {
            return;
        }
        // Plain English is drafted into a command, never run.
        if self.console.assist.drafting() {
            return self.draft_command(source, cx);
        }
        if self.console.history.last() != Some(&source) {
            self.console.history.push(source.clone());
        }
        self.console.recall = None;
        self.console.script_id.clear();
        self.fields
            .script
            .update(cx, |field, cx| field.set_text("", w, cx));
        // As in any terminal, `clear` is for the screen, not for a shell.
        if matches!(source.trim(), "clear" | "cls") {
            return self.clear_terminal(cx);
        }
        // Enter always shows what it started, wherever the view was.
        self.console.scroll.scroll_to_bottom();
        self.run_script(source, self.console.device.clone(), String::new(), cx);
    }
    /// Runs Torque Script on `device` (empty: here). `tag` ties the job to the
    /// Executable Block or Run tab that asked for it.
    pub(super) fn run_script(
        &mut self,
        source: String,
        device: String,
        tag: String,
        cx: &mut Context<Self>,
    ) {
        self.issue(
            json!({"op":"run","source":source,"device":device,"tag":tag,"project":self.workspace.project}),
            cx,
        );
    }
    pub(super) fn recall(&mut self, older: bool, w: &mut Window, cx: &mut Context<Self>) -> bool {
        let count = self.console.history.len();
        if count == 0 || self.fields.script.read(cx).text().contains('\n') {
            return false;
        }
        let next = match (self.console.recall, older) {
            (None, true) => Some(count - 1),
            (None, false) => return false,
            (Some(index), true) => Some(index.saturating_sub(1)),
            (Some(index), false) if index + 1 < count => Some(index + 1),
            (Some(_), false) => None,
        };
        let text = next.map_or(String::new(), |index| self.console.history[index].clone());
        self.console.recalled = true;
        self.console.recall = next;
        self.fields
            .script
            .update(cx, |field, cx| field.set_text(text, w, cx));
        true
    }
    pub(super) fn save_action(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let title = self.fields.get("action", cx);
        let source = self.fields.script.read(cx).text().to_owned();
        if source.trim().is_empty() {
            self.notify("Type the script to save first.", true, cx);
            return;
        }
        self.issue(
            json!({"op":"action","id":self.console.script_id,"title":title,"source":source}),
            cx,
        );
        self.console.script_id.clear();
        self.fields.set("action", "", w, cx);
    }
    /// The name a device goes by in "Runs on".
    pub(super) fn runner_name(&self, device: &str) -> String {
        if device.is_empty() || device == self.workspace.hardware.id {
            return self.workspace.hardware.name.clone();
        }
        self.workspace
            .devices
            .iter()
            .find(|d| d.id == device)
            .map_or_else(|| "Unknown device".into(), |d| d.name.clone())
    }
    /// The devices a script can be sent to, this one first. `target` names
    /// what is choosing: a block's key, or empty for the terminal.
    pub(super) fn runner_menu(
        &self,
        target: &str,
        current: &str,
        source: Option<&str>,
        cx: &mut Context<Self>,
    ) -> Div {
        let here = &self.workspace.hardware.id;
        let mut list = col().gap(px(2.));
        let mut devices = self.workspace.devices.iter().collect::<Vec<_>>();
        devices.sort_by_key(|d| &d.id != here);
        if devices.is_empty() {
            devices.push(&self.workspace.hardware);
        }
        for device in devices {
            let local = &device.id == here;
            let usable = self.usable(device);
            let chosen = if current.is_empty() {
                local
            } else {
                current == device.id
            };
            let detail = if local {
                "This device".to_owned()
            } else if !device.online {
                "Offline".into()
            } else if !device.accepting {
                "Execution off".into()
            } else if self.local_project() {
                self.remote_hint().into()
            } else {
                device.os.clone()
            };
            let (id, target) = (device.id.clone(), target.to_owned());
            list = list.child(
                option(
                    format!("runner-{target}-{}", device.id),
                    device.name.clone(),
                    if local { "laptop" } else { "monitor" },
                    chosen,
                )
                .h(px(32.))
                .child(dim(detail).text_color(rgb(FAINT)))
                .when(chosen, |el| {
                    el.child(glyph("check", 13.).text_color(rgb(MINT)))
                })
                .map(|el| {
                    if !usable {
                        return el.still().opacity(0.5);
                    }
                    if !local && self.local_project() {
                        let source = source.map(str::to_owned);
                        return el.on_click(cx.listener(move |this, _, w, cx| {
                            this.begin_sync(
                                &this.workspace.project.clone(),
                                projects::Target::Terminal(id.clone(), source.clone()),
                                w,
                                cx,
                            )
                        }));
                    }
                    el.on_click(cx.listener(move |this, _, _, cx| {
                        let device = if id == this.workspace.hardware.id {
                            String::new()
                        } else {
                            id.clone()
                        };
                        if target.is_empty() {
                            this.console.device = device;
                            this.prompt_retargeted(cx);
                        } else {
                            this.blocks.entry(target.clone()).or_default().device = device;
                        }
                        this.set_popup(Popup::None, cx)
                    }))
                }),
            );
        }
        list
    }
    /// One command and what it printed.
    fn job_entry(&self, job: &Job, latest: bool, cx: &mut Context<Self>) -> Div {
        let id = job.id.clone();
        let roots = &self.workspace.roots;
        let remote = !job.device.is_empty() && job.device != self.workspace.hardware.id;
        let key = SharedString::from(format!("job-{id}"));
        let source = job.source.trim_end();
        let folded = source.lines().count().saturating_sub(ECHO);
        let echoed = match source.match_indices('\n').nth(ECHO - 1) {
            Some((end, _)) if folded > 0 => &source[..end],
            _ => source,
        };
        // The reference is filed under a title, not a command.
        let echo = if id == "reference" {
            Code::plain(echoed, roots)
        } else {
            Code::shell(echoed, roots)
        };
        let mut head = row()
            .w_full()
            .items_start()
            .gap(px(9.))
            .child(chevron(match job.exit {
                None => ACCENT,
                Some(0) => MINT,
                _ => RED,
            }))
            .child(
                col()
                    .min_w_0()
                    .font_family(MONO)
                    .text_size(px(12.5))
                    .line_height(px(20.))
                    .text_color(rgb(FG))
                    .child(echo.element(format!("job-echo-{id}")))
                    .when(folded > 0, |el| {
                        el.child(
                            div()
                                .text_color(rgb(FAINT))
                                .child(format!("+{folded} more lines")),
                        )
                    }),
            )
            .when(remote, |el| {
                el.child(
                    row()
                        .h(px(20.))
                        .gap(px(4.))
                        .flex_shrink_0()
                        .text_color(rgb(CYAN))
                        .child(glyph("monitor", 11.))
                        .child(
                            dim(self.runner_name(&job.device))
                                .text_size(px(11.))
                                .text_color(rgb(CYAN)),
                        ),
                )
            });
        head = match job.exit {
            None => head.child(row().h(px(20.)).flex_shrink_0().child(pulse(
                SharedString::from(format!("job-live-{id}")),
                row().child(dot(ACCENT)),
            ))),
            Some(0) => head,
            Some(code) => head.child(
                div()
                    .flex_shrink_0()
                    .font_family(MONO)
                    .text_size(px(11.))
                    .line_height(px(20.))
                    .text_color(rgb(RED))
                    .child(format!("exit {code}")),
            ),
        };
        let (copy, again, stop) = (job.text.clone(), job.source.clone(), id.clone());
        let actions = hover_actions(key.clone())
            .top(px(-1.))
            .right(px(0.))
            .child(
                icon_button(format!("job-copy-{id}"), "Copy output", "copy")
                    .size(px(22.))
                    .on_click(move |_, _, cx| {
                        cx.write_to_clipboard(ClipboardItem::new_string(copy.clone()))
                    }),
            )
            .map(|el| match job.tab {
                TerminalTab::Terminal => el.child(
                    icon_button(
                        format!("job-again-{id}"),
                        "Put back in the prompt",
                        "corner-down-left",
                    )
                    .size(px(22.))
                    .on_click(
                        cx.listener(move |this, _, w, cx| this.fill_prompt(again.clone(), w, cx)),
                    ),
                ),
                TerminalTab::Run if job.exit.is_some() && !self.readonly() => el.child(
                    icon_button(format!("job-again-{id}"), "Run again", "rotate-ccw")
                        .size(px(22.))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.run_configuration(again.clone(), cx)
                        })),
                ),
                _ => el,
            })
            .when(job.exit.is_none(), |el| {
                el.child(
                    icon_button(format!("job-stop-{id}"), "Stop", "square")
                        .size(px(22.))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.issue(json!({"op":"stopJob","id":stop}), cx)
                        })),
                )
            });
        let text = job.text.trim_end();
        let cut = text
            .len()
            .saturating_sub(if latest { TAIL * 2 } else { TAIL });
        let shown = &text[text.ceil_char_boundary(cut)..];
        col()
            .group(key)
            .relative()
            .w_full()
            .flex_shrink_0()
            .child(head)
            .when(job.exit == Some(0) && shown.is_empty(), |el| {
                el.child(
                    row()
                        .pl(px(17.))
                        .gap(px(7.))
                        .text_size(px(11.))
                        .text_color(rgb(FAINT))
                        .child("No output · exit 0")
                        .when(!job.cwd.is_empty(), |el| {
                            el.child(glyph("folder", 11.))
                                .child(div().min_w_0().truncate().child(job.cwd.clone()))
                        }),
                )
            })
            .when(cut > 0, |el| {
                el.child(
                    dim("Earlier output is hidden. Copy the output to read all of it.")
                        .pl(px(17.))
                        .text_color(rgb(FAINT)),
                )
            })
            .when(!shown.is_empty(), |el| {
                el.child(
                    div()
                        .pl(px(17.))
                        .w_full()
                        .font_family(MONO)
                        .text_size(px(12.))
                        .line_height(px(18.))
                        .text_color(rgb(TEXT))
                        .child(self.job_output(format!("job-out-{id}"), job, shown, cx)),
                )
            })
            .child(actions)
    }
    pub(super) fn delete_script(&mut self, id: &str, cx: &mut Context<Self>) {
        self.prompt(
            "Delete this script?",
            "This removes it for everyone on the project.",
            "Delete",
            json!({"op":"action","project":self.workspace.project,"id":id,"deleted":true}),
            cx,
        )
    }
    /// Scripts saved for the project: click one to load it into the prompt.
    fn saved_scripts(&self, cx: &mut Context<Self>) -> Div {
        let mut chips = row().gap(px(5.)).flex_wrap().flex_1();
        for (index, action) in self.workspace.actions.iter().enumerate() {
            let (key, remove) = (action.id.clone(), action.id.clone());
            let (title, source) = (action.title.clone(), action.source.clone());
            let author = action.author.clone();
            let group = SharedString::from(format!("saved-{index}"));
            chips = chips.child(
                row()
                    .group(group.clone())
                    .relative()
                    .child(
                        control(format!("quick-{index}"), action.title.clone())
                            .h(px(26.))
                            .pl(px(9.))
                            .pr(px(11.))
                            .gap(px(6.))
                            .rounded_full()
                            .bg(rgba(TINT))
                            .text_size(px(12.))
                            .when(action.id == self.console.script_id, |el| {
                                picked(el).text_color(rgb(ACCENT))
                            })
                            .child(glyph("terminal", 12.).text_color(rgb(MUTED)))
                            .child(short(&action.title, 28))
                            .tooltip(move |w, c| {
                                Tooltip::new(format!("Saved by {author}")).build(w, c)
                            })
                            .on_click(cx.listener(move |this, _, w, cx| {
                                this.console.script_id = key.clone();
                                this.fields.set("action", title.clone(), w, cx);
                                this.fill_prompt(source.clone(), w, cx);
                                cx.notify()
                            })),
                    )
                    .child(
                        hover_actions(group).right(px(-4.)).child(
                            icon_button(format!("delete-action-{index}"), "Delete script", "trash")
                                .size(px(22.))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.delete_script(&remove, cx)
                                })),
                        ),
                    ),
            );
        }
        row()
            .w_full()
            .items_start()
            .gap(px(8.))
            .px(px(14.))
            .py(px(8.))
            .child(chips.when(self.workspace.actions.is_empty(), |el| {
                el.child(dim("Nothing saved yet. Type a script, name it, save it."))
            }))
            .child(
                row()
                    .w(px(170.))
                    .h(px(28.))
                    .pl(px(4.))
                    .flex_shrink_0()
                    .rounded_full()
                    .bg(rgba(WELL))
                    .border_1()
                    .border_color(rgba(LINE))
                    .child(
                        self.fields
                            .input("action")
                            .appearance(false)
                            .bordered(false)
                            .text_size(px(12.)),
                    ),
            )
            .child(
                button(
                    "save-action",
                    if self.console.script_id.is_empty() {
                        "Save"
                    } else {
                        "Update"
                    },
                    "save",
                )
                .h(px(28.))
                .on_click(cx.listener(|this, _, w, cx| this.save_action(w, cx))),
            )
    }
    fn terminal_prompt(&self, width: f32, running: Option<String>, cx: &mut Context<Self>) -> Div {
        let typed = !self.fields.script.read(cx).text().trim().is_empty();
        let drafting = self.console.assist.drafting();
        let lead = if let Some(lead) = self.prompt_lead() {
            lead
        } else if running.is_some() {
            row()
                .w(px(8.))
                .h(px(20.))
                .flex_shrink_0()
                .child(pulse("prompt-live", row().child(dot(ACCENT))))
                .into_any_element()
        } else {
            chevron(ACCENT).into_any_element()
        };
        // Keys that mean something only in the prompt.
        let field = div()
            .flex_1()
            .min_w_0()
            .key_context("Prompt")
            .on_action(cx.listener(|this, _: &crate::ClearTerminal, _, cx| this.clear_terminal(cx)))
            .on_action(cx.listener(|this, _: &crate::DraftCommand, w, cx| this.toggle_draft(w, cx)))
            // → and End move the caret unless they take a suggestion.
            .capture_action(cx.listener(|this, _: &MoveRight, w, cx| {
                if this.accept_at_end(w, cx) {
                    cx.stop_propagation()
                }
            }))
            .capture_action(cx.listener(|this, _: &MoveEnd, w, cx| {
                if this.accept_at_end(w, cx) {
                    cx.stop_propagation()
                }
            }))
            .child(self.fields.script.clone());
        // An empty prompt says how to have a command written for it.
        let inviting = !typed && !drafting && !self.readonly() && width > 520.;
        let runnable = typed && !self.readonly() && !self.console.assist.asking();
        let (run, mark) = if drafting {
            ("Draft · Enter", "sparkles")
        } else {
            ("Run · Enter", "corner-down-left")
        };
        row()
            .w_full()
            .flex_shrink_0()
            .items_start()
            .gap(px(9.))
            .child(lead)
            .child(field)
            .when(inviting, |el| {
                el.child(
                    row()
                        .h(px(20.))
                        .gap(px(5.))
                        .flex_shrink_0()
                        .child(kbd(assist::draft_keys()))
                        .child(
                            dim("draft a command")
                                .text_size(px(11.))
                                .text_color(rgb(FAINT)),
                        ),
                )
            })
            .when(runnable, |el| {
                el.child(
                    icon_button("run-action", run, mark)
                        .size(px(20.))
                        .text_color(rgb(ACCENT))
                        .on_click(cx.listener(|this, _, w, cx| this.run_prompt(w, cx))),
                )
            })
            .when_some(running, |el, id| {
                el.child(
                    button("stop-running", "Stop", "square")
                        .h(px(20.))
                        .px(px(8.))
                        .text_size(px(11.))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.issue(json!({"op":"stopJob","id":id}), cx)
                        })),
                )
            })
    }
    fn terminal_tabs(&self, compact: bool, live: bool, cx: &mut Context<Self>) -> Div {
        let run = self.console.tab == TerminalTab::Run;
        row()
            .gap(px(4.))
            .flex_shrink_0()
            .child(
                control("terminal-tab", "Terminal")
                    .h(px(28.))
                    .px(px(8.))
                    .rounded_full()
                    .aria_selected(!run)
                    .when(!run, picked)
                    .child(glyph("square-terminal", 14.).text_color(rgb(if run {
                        MUTED
                    } else {
                        ACCENT
                    })))
                    .when(!compact, |el| el.child("Terminal"))
                    .on_click(cx.listener(|this, _, w, cx| {
                        this.show_terminal(TerminalTab::Terminal, w, cx)
                    })),
            )
            .child(
                row()
                    .h(px(28.))
                    .rounded_full()
                    .border_1()
                    .border_color(rgba(0))
                    .when(run, picked)
                    .child(
                        control("run-tab", "Run")
                            .h(px(26.))
                            .px(px(8.))
                            .rounded_full()
                            .aria_selected(run)
                            .child(glyph("play", 12.).text_color(rgb(if run {
                                ACCENT
                            } else {
                                MUTED
                            })))
                            .child("Run")
                            .when(live, |el| el.child(dot(MINT)))
                            .on_click(cx.listener(|this, _, w, cx| {
                                this.show_terminal(TerminalTab::Run, w, cx)
                            })),
                    )
                    // Keep live jobs reachable. Once finished the output stays
                    // available until this tab is explicitly dismissed.
                    .when(!live, |el| {
                        el.child(
                            icon_button("close-run-tab", "Close Run tab", "x")
                                .size(px(22.))
                                .mr(px(2.))
                                .on_click(cx.listener(|this, _, w, cx| {
                                    this.console
                                        .clear_finished(&this.workspace, TerminalTab::Run);
                                    this.show_terminal(TerminalTab::Terminal, w, cx);
                                })),
                        )
                    }),
            )
    }
    pub(super) fn terminal_dock(
        &self,
        width: f32,
        height: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let pinned = self.prefs().dock_pinned;
        let tab = self.console.tab;
        let run = tab == TerminalTab::Run;
        let has_runs = self
            .console
            .jobs_for(&self.workspace, TerminalTab::Run)
            .next()
            .is_some();
        let live = self
            .console
            .jobs_for(&self.workspace, TerminalTab::Run)
            .any(|job| job.exit.is_none());
        let jobs = self
            .console
            .jobs_for(&self.workspace, tab)
            .collect::<Vec<_>>();
        let running = jobs
            .iter()
            .rev()
            .find(|j| j.exit.is_none())
            .map(|j| j.id.clone());
        let finished = jobs.iter().any(|j| j.exit.is_some());
        let compact = width < 600.;
        let icon_size = px(if width < 420. { 24. } else { 28. });
        let choosing = self.popup == Popup::Runner && self.menu.is_empty();
        let menu = reveal("menu-runner", choosing, 200, w, cx);
        let saving = reveal("saved-scripts", self.console.saving, 260, w, cx);
        let head = row()
            .h(px(40.))
            .flex_shrink_0()
            .pl(px(if has_runs { 7. } else { 14. }))
            .pr(px(8.))
            .gap(px(if compact { 3. } else { 8. }))
            .map(|el| {
                if has_runs {
                    el.child(self.terminal_tabs(compact, live, cx))
                } else {
                    el.child(glyph("square-terminal", 15.).text_color(rgb(ACCENT)))
                        .child(heading("Terminal").text_size(px(13.)))
                }
            })
            .child(
                control("terminal-runner", "Choose where commands run")
                    .h(px(26.))
                    .pl(px(8.))
                    .pr(px(7.))
                    .gap(px(6.))
                    .rounded_full()
                    .bg(rgba(TINT))
                    .text_size(px(12.))
                    .text_color(rgb(MUTED))
                    .aria_expanded(choosing)
                    .when(choosing, picked)
                    .map(|el| {
                        if width < 480. {
                            el.child(glyph("monitor", 13.))
                        } else {
                            el.when(!compact, |el| el.child("Runs on")).child(
                                div().text_color(rgb(FG)).child(short(
                                    &self.runner_name(&self.console.device),
                                    if compact { 10 } else { 18 },
                                )),
                            )
                        }
                    })
                    .child(glyph("chevron-down", 11.).text_color(rgb(FAINT)))
                    .on_click(cx.listener(|this, _, w, cx| {
                        this.toggle_menu(Popup::Runner, String::new(), w, cx)
                    })),
            )
            .when(!run && width > 520., |el| {
                el.child(
                    dim("Torque Script · any command works")
                        .text_size(px(11.))
                        .text_color(rgb(FAINT))
                        .truncate()
                        .min_w_0(),
                )
            })
            .child(space())
            .when(!run, |el| {
                el.child(
                    icon_button("saved-scripts", "Saved scripts", "bookmark")
                        .size(icon_size)
                        .when(self.console.saving, |el| el.text_color(rgb(ACCENT)))
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.console.saving = !this.console.saving;
                            cx.notify()
                        })),
                )
                .child(
                    icon_button("script-help", "Torque Script reference", "book-open")
                        .size(icon_size)
                        .on_click(
                            cx.listener(|this, _, _, cx| this.issue(json!({"op":"guide"}), cx)),
                        ),
                )
            })
            .when_some(running.clone().filter(|_| run), |el, id| {
                el.child(
                    button("stop-run", "Stop", "square")
                        .h(px(26.))
                        .px(px(9.))
                        .text_size(px(12.))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.issue(json!({"op":"stopJob","id":id}), cx)
                        })),
                )
            })
            .when(!jobs.is_empty(), |el| {
                el.child(
                    icon_button("copy-terminal", "Copy all", "clipboard-copy")
                        .size(icon_size)
                        .on_click(cx.listener(|this, _, _, cx| {
                            let mut all = String::new();
                            for job in this.console.jobs_for(&this.workspace, this.console.tab) {
                                if !all.is_empty() {
                                    all.push_str("\n\n");
                                }
                                all.push_str("$ ");
                                all.push_str(job.source.trim_end());
                                let text = job.text.trim_end();
                                if !text.is_empty() {
                                    all.push('\n');
                                    all.push_str(text);
                                }
                            }
                            cx.write_to_clipboard(ClipboardItem::new_string(all))
                        })),
                )
            })
            .when(finished && (!run || live), |el| {
                el.child(
                    icon_button("clear-terminal", "Clear finished commands", "eraser")
                        .size(icon_size)
                        .on_click(cx.listener(|this, _, _, cx| this.clear_terminal(cx))),
                )
            })
            .child(
                icon_button(
                    "pin-terminal",
                    if pinned {
                        "Unpin: the terminal slides over the conversation"
                    } else {
                        "Pin: keep the terminal open under the conversation"
                    },
                    if pinned { "pin-off" } else { "pin" },
                )
                .size(icon_size)
                .when(pinned, |el| picked(el).text_color(rgb(ACCENT)))
                .on_click(cx.listener(|this, _, _, cx| {
                    this.update_prefs(|prefs| prefs.dock_pinned = !prefs.dock_pinned, cx)
                })),
            )
            .child(
                icon_button("close-terminal", "Hide terminal · Ctrl `", "x")
                    .size(icon_size)
                    .on_click(cx.listener(|this, _, w, cx| this.toggle_dock(w, cx))),
            );
        // The view follows new output while it rests at the bottom; scrolled
        // up, it stays where the user left it.
        let scroll = self.console.scroll_for(tab);
        if scroll.offset().y <= -scroll.max_offset().y + px(0.5) {
            scroll.scroll_to_bottom();
        }
        let mut log = col()
            .id(if run { "run-log" } else { "terminal-log" })
            .flex_1()
            .w_full()
            .overflow_y_scroll()
            .track_scroll(scroll)
            .px(px(14.))
            .pt(px(10.))
            .pb(px(12.))
            .gap(px(8.))
            // As in any terminal, a click anywhere in it is a click on the prompt.
            .when(!run, |el| {
                el.on_click(cx.listener(|this, _, w, cx| this.focus_terminal(w, cx)))
            });
        let last = jobs.len().saturating_sub(1);
        for (index, job) in jobs.iter().enumerate() {
            log = log.child(self.job_entry(job, index == last, cx));
        }
        // The prompt is the last line of the ordinary terminal's scrollback.
        if !run {
            log = log
                .child(self.terminal_prompt(width, running, cx))
                .children(self.prompt_note(w, cx));
        }
        // Nearly opaque: the dock may be laid over the conversation.
        let mut card = col()
            .bg(linear_gradient(
                160.,
                linear_color_stop(rgba(0x1f222bf5), 0.),
                linear_color_stop(rgba(0x11141bf5), 0.42),
            ))
            .border_1()
            .border_color(rgba(LINE))
            .shadow(lift())
            .w_full()
            .h(px(height))
            .relative()
            .rounded(px(24.))
            .child(
                // The top edge is the resize handle.
                div()
                    .id("terminal-resize")
                    .absolute()
                    .top(px(-3.))
                    .left(px(24.))
                    .right(px(24.))
                    .h(px(9.))
                    .cursor_row_resize()
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, _, cx| {
                            this.console.resizing = true;
                            cx.stop_propagation()
                        }),
                    ),
            )
            .child(head)
            .child(rule());
        if !run && saving > 0.001 {
            card = card.child(unfold(
                "saved-scripts-fold",
                saving,
                col().child(self.saved_scripts(cx)).child(rule()),
            ));
        }
        card = card
            .child(log)
            .when(!run, |el| el.children(self.prompt_popover(w, cx)));
        if menu > 0.001 {
            card = card.child(
                glass()
                    .id("runner-menu")
                    .occlude()
                    .absolute()
                    .left(px((width - 296.)
                        .min(if has_runs && !compact { 206. } else { 96. })
                        .max(4.)))
                    .top(px(38. - (1. - menu) * 8.))
                    .opacity(menu)
                    .w(px(280.))
                    .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                        if this.popup == Popup::Runner && this.menu.is_empty() {
                            this.set_popup(Popup::None, cx)
                        }
                    }))
                    .child(eyebrow("Runs on").px(px(9.)).py(px(6.)))
                    .child(self.runner_menu("", &self.console.device, None, cx)),
            );
        }
        div().w_full().pt(px(GAP)).child(card)
    }
}

#[cfg(test)]
mod tests {
    use super::{Console, Job, RUN_TAG, TerminalTab, Workspace, job_tab};
    use TerminalTab::{Run, Terminal};

    fn job(id: &str, tab: TerminalTab, exit: Option<i32>) -> Job {
        Job {
            id: id.into(),
            tab,
            project: "project".into(),
            thread: "thread".into(),
            source: id.into(),
            text: String::new(),
            cwd: String::new(),
            device: String::new(),
            exit,
        }
    }

    #[test]
    fn only_menu_jobs_open_in_run() {
        assert_eq!(job_tab(RUN_TAG), Run);
        assert_eq!(job_tab(""), Terminal);
        assert_eq!(job_tab("message-3-2"), Terminal);
    }

    #[test]
    fn tabs_keep_independent_output_and_never_clear_live_or_unrelated_jobs() {
        let mut console = Console::default();
        let workspace = Workspace {
            project: "project".into(),
            thread: "thread".into(),
            ..Default::default()
        };
        console.push_job(job("ordinary", Terminal, Some(0)));
        console.push_job(job("done", Run, Some(1)));
        console.push_job(job("busy", Run, None));
        console.push_job(Job {
            project: "other".into(),
            ..job("other", Run, Some(0))
        });
        console.push_job(Job {
            thread: "another".into(),
            ..job("another", Run, Some(0))
        });
        let ids = |console: &Console, tab| {
            console
                .jobs_for(&workspace, tab)
                .map(|j| j.id.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(&console, Run), ["done", "busy"]);
        assert_eq!(ids(&console, Terminal), ["ordinary"]);
        console.clear_finished(&workspace, Run);
        assert_eq!(ids(&console, Run), ["busy"]);
        assert_eq!(ids(&console, Terminal), ["ordinary"]);
        assert_eq!(console.jobs.len(), 4);
        console.clear_finished(&workspace, Terminal);
        assert!(ids(&console, Terminal).is_empty());
        assert_eq!(console.jobs.len(), 3);
    }

    #[test]
    fn a_busy_run_tab_does_not_evict_normal_scrollback() {
        let mut console = Console::default();
        console.push_job(job("keep", Terminal, Some(0)));
        console.push_job(job("live", Run, None));
        for n in 0..30 {
            console.push_job(job(&n.to_string(), Run, Some(0)));
        }
        assert_eq!(console.jobs.len(), 25);
        assert_eq!(console.jobs[0].id, "keep");
        assert_eq!(console.jobs[1].id, "live");
    }
}
