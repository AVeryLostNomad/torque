//! The terminal docked under the conversation. Whatever is typed is Torque
//! Script: portable commands are translated for the device they run on, and
//! anything else is handed to that device's own shell.
use super::*;
use gpui::component::tooltip::Tooltip;

/// Output kept on screen per command; the rest stays one copy away.
const TAIL: usize = 12_000;

impl Torque {
    pub(super) fn toggle_dock(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.dock = !self.dock;
        if self.dock {
            self.fields
                .script
                .update(cx, |field, cx| field.focus(w, cx));
            self.console.scroll.scroll_to_bottom();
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
        if self.console.history.last() != Some(&source) {
            self.console.history.push(source.clone());
        }
        self.console.recall = None;
        self.console.script_id.clear();
        self.fields
            .script
            .update(cx, |field, cx| field.set_text("", w, cx));
        self.run_script(source, self.console.device.clone(), String::new(), cx);
    }
    /// Runs Torque Script on `device` (empty: here). `tag` ties the job to the
    /// Executable Block that asked for it.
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
    pub(super) fn runner_menu(&self, target: &str, current: &str, cx: &mut Context<Self>) -> Div {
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
            } else if !usable {
                "Shared projects only".into()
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
                    el.on_click(cx.listener(move |this, _, _, cx| {
                        let device = if id == this.workspace.hardware.id {
                            String::new()
                        } else {
                            id.clone()
                        };
                        if target.is_empty() {
                            this.console.device = device;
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
        let mut lines = job.source.lines();
        let first = lines.next().unwrap_or_default().to_owned();
        let more = lines.count();
        let remote = !job.device.is_empty() && job.device != self.workspace.hardware.id;
        let key = SharedString::from(format!("job-{id}"));
        let mut head = row()
            .group(key.clone())
            .w_full()
            .gap(px(8.))
            .h(px(24.))
            .child(
                div()
                    .font_family(MONO)
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(match job.exit {
                        None => ACCENT,
                        Some(0) => MINT,
                        _ => RED,
                    }))
                    .child("›"),
            )
            .child(
                div()
                    .font_family(MONO)
                    .text_size(px(12.5))
                    .text_color(rgb(FG))
                    .truncate()
                    .min_w_0()
                    .child(first),
            )
            .when(more > 0, |el| {
                el.child(dim(format!("+{more} lines")).text_color(rgb(FAINT)))
            })
            .when(remote, |el| {
                el.child(
                    row()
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
            })
            .child(space());
        let copy = job.text.clone();
        let again = job.source.clone();
        head = head.child(
            row()
                .gap(px(1.))
                .flex_shrink_0()
                .opacity(0.)
                .group_hover(key, |s| s.opacity(1.))
                .child(
                    icon_button(format!("job-copy-{id}"), "Copy output", "copy")
                        .size(px(22.))
                        .on_click(move |_, _, cx| {
                            cx.write_to_clipboard(ClipboardItem::new_string(copy.clone()))
                        }),
                )
                .child(
                    icon_button(
                        format!("job-again-{id}"),
                        "Put back in the prompt",
                        "corner-down-left",
                    )
                    .size(px(22.))
                    .on_click(cx.listener(move |this, _, w, cx| {
                        this.fields.script.update(cx, |field, cx| {
                            field.set_text(again.clone(), w, cx);
                            field.focus(w, cx)
                        })
                    })),
                ),
        );
        head = match job.exit {
            None => {
                let stop = id.clone();
                head.child(pulse(
                    SharedString::from(format!("job-live-{id}")),
                    row().child(dot(ACCENT)),
                ))
                .child(
                    button(format!("job-stop-{id}"), "Stop", "square")
                        .h(px(22.))
                        .px(px(9.))
                        .text_size(px(11.5))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.issue(json!({"op":"stopJob","id":stop}), cx)
                        })),
                )
            }
            Some(0) => head,
            Some(code) => head.child(
                div()
                    .font_family(MONO)
                    .text_size(px(11.))
                    .text_color(rgb(RED))
                    .child(format!("exit {code}")),
            ),
        };
        let text = job.text.trim_end();
        let cut = text
            .len()
            .saturating_sub(if latest { TAIL * 2 } else { TAIL });
        let shown = &text[text.ceil_char_boundary(cut)..];
        col()
            .w_full()
            .flex_shrink_0()
            .gap(px(2.))
            .child(head)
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
                        .child(SharedString::from(shown.to_owned())),
                )
            })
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
                                this.fields.script.update(cx, |field, cx| {
                                    field.set_text(source.clone(), w, cx);
                                    field.focus(w, cx)
                                });
                                cx.notify()
                            })),
                    )
                    .child(
                        hover_actions(group).right(px(-4.)).child(
                            icon_button(format!("delete-action-{index}"), "Delete script", "trash")
                                .size(px(22.))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.prompt(
                                        "Delete this script?",
                                        "This removes it for everyone on the project.",
                                        "Delete",
                                        json!({"op":"action","id":remove,"deleted":true}),
                                        cx,
                                    )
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
    pub(super) fn terminal_dock(
        &self,
        width: f32,
        height: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let jobs = self
            .console
            .jobs
            .iter()
            .filter(|j| j.project == self.workspace.project && j.thread == self.workspace.thread)
            .collect::<Vec<_>>();
        let finished = jobs.iter().any(|j| j.exit.is_some());
        let choosing = self.popup == Popup::Runner && self.menu.is_empty();
        let menu = reveal("menu-runner", choosing, 200, w, cx);
        let saving = reveal("saved-scripts", self.console.saving, 260, w, cx);
        let head = row()
            .h(px(40.))
            .flex_shrink_0()
            .pl(px(14.))
            .pr(px(8.))
            .gap(px(8.))
            .child(glyph("square-terminal", 15.).text_color(rgb(ACCENT)))
            .child(heading("Terminal").text_size(px(13.)))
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
                    .child("Runs on")
                    .child(
                        div()
                            .text_color(rgb(FG))
                            .child(short(&self.runner_name(&self.console.device), 18)),
                    )
                    .child(glyph("chevron-down", 11.).text_color(rgb(FAINT)))
                    .on_click(cx.listener(|this, _, w, cx| {
                        this.toggle_menu(Popup::Runner, String::new(), w, cx)
                    })),
            )
            .when(width > 520., |el| {
                el.child(
                    dim("Torque Script · any command works")
                        .text_size(px(11.))
                        .text_color(rgb(FAINT))
                        .truncate()
                        .min_w_0(),
                )
            })
            .child(space())
            .child(
                icon_button("saved-scripts", "Saved scripts", "bookmark")
                    .size(px(28.))
                    .when(self.console.saving, |el| el.text_color(rgb(ACCENT)))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.console.saving = !this.console.saving;
                        cx.notify()
                    })),
            )
            .child(
                icon_button("script-help", "Torque Script reference", "book-open")
                    .size(px(28.))
                    .on_click(cx.listener(|this, _, _, cx| this.issue(json!({"op":"guide"}), cx))),
            )
            .when(finished, |el| {
                el.child(
                    icon_button("clear-terminal", "Clear finished commands", "eraser")
                        .size(px(28.))
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.console.jobs.retain(|j| j.exit.is_none());
                            cx.notify()
                        })),
                )
            })
            .child(
                icon_button("close-terminal", "Hide terminal · Ctrl `", "x")
                    .size(px(28.))
                    .on_click(cx.listener(|this, _, w, cx| this.toggle_dock(w, cx))),
            );
        let mut log = col()
            .id("terminal-log")
            .flex_1()
            .w_full()
            .overflow_y_scroll()
            .track_scroll(&self.console.scroll)
            .px(px(14.))
            .py(px(6.))
            .gap(px(10.));
        if jobs.is_empty() {
            log = log.child(
                dim("Type a command below. npm run test, ls src and .\\scripts\\build.cmd all run the same way on any device.")
                    .text_color(rgb(FAINT))
                    .py(px(4.)),
            );
        }
        let last = jobs.len().saturating_sub(1);
        for (index, job) in jobs.iter().enumerate() {
            log = log.child(self.job_entry(job, index == last, cx));
        }
        let empty = self.fields.script.read(cx).text().trim().is_empty();
        let prompt = row()
            .w_full()
            .flex_shrink_0()
            .items_start()
            .pl(px(14.))
            .pr(px(8.))
            .py(px(5.))
            .gap(px(8.))
            .child(
                div()
                    .h(px(28.))
                    .pt(px(6.))
                    .font_family(MONO)
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(ACCENT))
                    .child("›"),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .py(px(4.))
                    .child(self.fields.script.clone()),
            )
            .child(
                send_button(
                    "run-action",
                    "Run · Enter",
                    "play",
                    if empty || self.readonly() {
                        SendState::Off
                    } else {
                        SendState::Ready
                    },
                )
                .size(px(28.))
                .when(!empty, |el| {
                    el.on_click(cx.listener(|this, _, w, cx| this.run_prompt(w, cx)))
                }),
            );
        let mut card = pane()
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
        if saving > 0.001 {
            card = card.child(unfold(
                "saved-scripts-fold",
                saving,
                col().child(self.saved_scripts(cx)).child(rule()),
            ));
        }
        card = card.child(log).child(rule()).child(prompt);
        if menu > 0.001 {
            card = card.child(
                glass()
                    .id("runner-menu")
                    .occlude()
                    .absolute()
                    .left(px(96.))
                    .top(px(38. - (1. - menu) * 8.))
                    .opacity(menu)
                    .w(px(280.))
                    .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                        if this.popup == Popup::Runner && this.menu.is_empty() {
                            this.set_popup(Popup::None, cx)
                        }
                    }))
                    .child(eyebrow("Runs on").px(px(9.)).py(px(6.)))
                    .child(self.runner_menu("", &self.console.device, cx)),
            );
        }
        div().w_full().pt(px(GAP)).child(card)
    }
}
