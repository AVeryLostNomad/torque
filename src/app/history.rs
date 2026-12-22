use super::*;
use inspector::panel_scroll;

impl Torque {
    pub(super) fn editing_history(&self) -> bool {
        self.busy("clearHistory") || self.busy("restoreHistory")
    }

    fn history_blocked(&self) -> bool {
        self.composer.submitted.is_some()
            || self.messages.last().is_some_and(|m| m.state == "running")
    }

    pub(super) fn change_history(&mut self, restore: Option<&str>, cx: &mut Context<Self>) {
        if self.editing_history() {
            return;
        }
        if self.history_blocked() {
            self.notify("Finish or stop the current turn first.", true, cx);
            return;
        }
        if restore.is_none() && self.messages.is_empty() {
            self.notify("This conversation is already empty.", false, cx);
            return;
        }
        let op = if restore.is_some() {
            "restoreHistory"
        } else {
            "clearHistory"
        };
        let expected = self.messages.last().map_or("", |m| m.id.as_str());
        self.issue(
            json!({"op":op, "project":self.workspace.project, "thread":self.workspace.thread,
                   "expected":expected, "id":restore}),
            cx,
        );
    }

    fn restore_button(&self, head: &str, cx: &mut Context<Self>) -> AnyElement {
        if self.messages.last().is_some_and(|m| m.id == head) {
            return dim("Current").text_color(rgb(MINT)).into_any_element();
        }
        let id = head.to_owned();
        primary(format!("restore-{id}"), "Restore", "rotate-ccw")
            .map(|button| {
                if self.history_blocked() || self.editing_history() {
                    return button.still().opacity(0.5);
                }
                button.on_click(cx.listener(move |this, _, _, cx| {
                    this.change_history(Some(&id), cx);
                }))
            })
            .into_any_element()
    }

    pub(super) fn history_panel(&self, cx: &mut Context<Self>) -> AnyElement {
        if let Some((head, messages)) = &self.history_preview {
            return self.backup_preview(head, messages, cx);
        }
        let mut panel = panel_scroll("chat-history");
        if let Some(thread) = self.thread() {
            panel = panel.child(heading(short(&thread.title, 90)));
        }
        if self.backups.is_empty() {
            panel = panel.child(dim("Type /clear in the message box to save this conversation here and start with an empty context."));
        } else {
            panel = panel.child(dim("Agents only see the active conversation. Restoring a backup saves the current messages here first. Files stay as they are."));
        }
        if !self.readonly() {
            if self.history_blocked() {
                panel = panel.child(
                    dim("Finish or stop the current turn to change history.")
                        .text_color(rgb(AMBER)),
                );
            } else if !self.messages.is_empty() {
                panel = panel.child(
                    button("clear-history", "Save and clear conversation", "eraser")
                        .on_click(cx.listener(|this, _, _, cx| this.change_history(None, cx))),
                );
            }
        }
        for saved in &self.backups {
            let head = saved.head.clone();
            let mut actions = row().gap(px(8.)).child(
                button(format!("view-{head}"), "View", "message-square").on_click(cx.listener(
                    move |this, _, _, cx| {
                        let target = &this.workspace;
                        this.issue(json!({"op":"viewHistory", "project":target.project, "thread":target.thread, "id":head}), cx);
                    },
                )),
            );
            if !self.readonly() {
                actions = actions
                    .child(space())
                    .child(self.restore_button(&saved.head, cx));
            }
            let reason = if saved.before_restore {
                "Before restore"
            } else {
                "Before clear"
            };
            panel = panel.child(
                inset()
                    .flex_shrink_0()
                    .child(
                        row()
                            .gap(px(7.))
                            .child(glyph("clock", 14.).text_color(rgb(ACCENT)))
                            .child(heading(format_time(saved.at, true)))
                            .child(space())
                            .child(dim(reason)),
                    )
                    .when(!saved.preview.is_empty(), |card| {
                        card.child(dim(short(&saved.preview, 140)))
                    })
                    .child(actions),
            );
        }
        panel.into_any_element()
    }

    // Do not expose live actions (run, fork, rewind) on an inactive transcript.
    fn backup_preview(
        &self,
        head: &str,
        messages: &[Message],
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut tools = row()
            .flex_shrink_0()
            .p(px(12.))
            .gap(px(8.))
            .child(
                button("history-back", "Back", "arrow-left").on_click(cx.listener(
                    |this, _, _, cx| {
                        this.history_preview = None;
                        cx.notify();
                    },
                )),
            )
            .child(dim(format!("{} messages", messages.len())))
            .child(space());
        if !self.readonly() {
            tools = tools.child(self.restore_button(head, cx));
        }
        let mut body = panel_scroll("history-transcript");
        for msg in messages {
            let who = if msg.role == "user" {
                msg.author.as_str()
            } else {
                provider_label(&msg.provider)
            };
            let mut entry = col().gap(px(7.)).flex_shrink_0().child(
                row()
                    .gap(px(8.))
                    .child(heading(who.to_owned()))
                    .child(dim(format_time(msg.at, true))),
            );
            for (index, part) in msg.parts.iter().enumerate() {
                let key = format!("backup-{}-{index}", msg.id);
                if let Some(photo) = &part.image {
                    entry =
                        entry.child(self.image_tile(key, photo, self.panel_width - 40., 280., cx));
                } else if part.kind == "text" {
                    entry = entry.child(chat::rich(key, &part.text, false));
                } else {
                    if let Some(title) = &part.title {
                        entry = entry.child(eyebrow(title));
                    }
                    if !part.text.is_empty() {
                        entry = entry.child(dim(part.text.clone()));
                    }
                }
            }
            body = body.child(entry).child(rule());
        }
        col()
            .flex_1()
            .min_h_0()
            .child(tools)
            .child(rule())
            .child(body)
            .into_any_element()
    }
}
