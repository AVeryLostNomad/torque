use super::*;

const MASK: &str = "••••••••";
const KEY_SHARE: f32 = 0.42;

fn key_cell(key: &str) -> Div {
    div()
        .w(relative(KEY_SHARE))
        .flex_shrink_0()
        .truncate()
        .pr(px(8.))
        .font_family(MONO)
        .text_size(px(12.))
        .text_color(rgb(FG))
        .child(key.to_owned())
}

impl Torque {
    fn stop_env_edit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.vault.editing = None;
        self.vault.adding = false;
        self.fields.set("envKey", "", window, cx);
        self.fields.set("envValue", "", window, cx);
        cx.notify();
    }
    pub(super) fn env_panel(&self, w: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let data = &self.vault.data;
        let local = !self.workspace.cwd.is_empty();
        let mut panel = panel_scroll("env-panel");
        if !local {
            panel = panel.child(self.checkout_prompt(cx)).child(rule());
        }
        if data.file.is_empty() {
            let enter = appear("env-wait", 200, w, cx);
            return panel
                .child(dim("Reading environment…").opacity(enter))
                .into_any_element();
        }
        let enter = appear("env-body", 240, w, cx);
        let mut body = col().w_full().flex_shrink_0().gap(px(12.));
        let mut files = row().gap(px(4.)).flex_wrap().flex_shrink_0();
        for (index, file) in data.files.iter().enumerate() {
            let target = file.clone();
            files = files.child(
                pill(
                    format!("env-file-{index}"),
                    file.clone(),
                    *file == data.file,
                )
                .font_family(MONO)
                .text_size(px(12.))
                .child(file.clone())
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.issue(json!({"op":"environment","file":target}), cx)
                })),
            );
        }
        body = body.child(files);
        body = if local {
            body.child(self.env_table(w, cx))
        } else {
            body.child(self.env_keys())
        };
        if local {
            body = body.child(self.env_sharing(w, cx));
        }
        if !data.history.is_empty() {
            body = body.child(self.env_history(w, cx));
        }
        panel.child(rise(body, enter, 6.)).into_any_element()
    }
    /// Without a checkout there are no local values: only the shared key names.
    fn env_keys(&self) -> Div {
        let data = &self.vault.data;
        let mut list = inset().p(px(4.)).gap(px(0.));
        if data.keys.is_empty() {
            list = list.child(
                dim(format!("{} has no shared keys yet.", data.file))
                    .px(px(8.))
                    .py(px(6.)),
            );
        }
        for key in &data.keys {
            list = list.child(
                row()
                    .h(px(30.))
                    .px(px(8.))
                    .gap(px(8.))
                    .child(key_cell(key).w_auto().flex_1())
                    .child(
                        div()
                            .flex_shrink_0()
                            .text_size(px(11.))
                            .text_color(rgb(FAINT))
                            .child(if data.private_keys.contains(key) {
                                "This machine"
                            } else {
                                "Shared"
                            }),
                    ),
            );
        }
        col()
            .gap(px(7.))
            .flex_shrink_0()
            .child(eyebrow("Keys"))
            .child(list)
    }
    fn env_table(&self, w: &mut Window, cx: &mut Context<Self>) -> Div {
        let data = &self.vault.data;
        let readonly = self.readonly();
        let revealed = self.vault.revealed;
        let mut table = inset().p(px(4.)).gap(px(0.));
        if data.rows.is_empty() {
            table = table.child(
                dim(if data.exists {
                    format!("{} has no variables yet.", data.file)
                } else {
                    format!(
                        "{} does not exist yet. Adding a variable creates it.",
                        data.file
                    )
                })
                .px(px(8.))
                .py(px(7.)),
            );
        }
        for (index, item) in data.rows.iter().enumerate() {
            table = table.child(self.env_row(item, index, w, cx));
        }
        if !readonly {
            let adding = self.vault.adding;
            let open = reveal("env-adding", adding, 240, w, cx);
            if open > 0.001 {
                // The value field is shared with row editing; only one of them may hold it.
                let value = well().flex_1().min_w_0().h(px(28.));
                let value = if self.vault.editing.is_none() {
                    value.child(plain(self.fields.input("envValue").font_family(MONO)))
                } else {
                    value
                };
                table = table.child(unfold(
                    "env-add-form",
                    open,
                    row()
                        .w_full()
                        .h(px(36.))
                        .px(px(4.))
                        .gap(px(4.))
                        .child(
                            well()
                                .w(relative(KEY_SHARE))
                                .flex_shrink_0()
                                .h(px(28.))
                                .child(plain(self.fields.input("envKey").font_family(MONO))),
                        )
                        .child(value)
                        .child(
                            mini("save-new-env", "Save", "check")
                                .text_color(rgb(ACCENT))
                                .on_click(cx.listener(|this, _, w, cx| this.save_env_row(w, cx))),
                        ),
                ));
            }
            table = table.child(
                control("add-env", "Add variable")
                    .w_full()
                    .h(px(30.))
                    .px(px(8.))
                    .rounded(px(10.))
                    .text_size(px(12.))
                    .text_color(rgb(MUTED))
                    .child(glyph(if adding { "x" } else { "plus" }, 13.))
                    .child(if adding { "Cancel" } else { "Add variable" })
                    .on_click(cx.listener(|this, _, w, cx| {
                        let adding = !this.vault.adding;
                        this.stop_env_edit(w, cx);
                        this.vault.adding = adding;
                        if adding {
                            this.fields.focus("envKey", w, cx)
                        }
                    })),
            );
        }
        col()
            .gap(px(5.))
            .flex_shrink_0()
            .child(
                row()
                    .gap(px(7.))
                    .child(eyebrow("Variables"))
                    .child(
                        div()
                            .font_family(MONO)
                            .text_size(px(10.))
                            .text_color(rgb(FAINT))
                            .child(data.rows.len().to_string()),
                    )
                    .child(space())
                    .child(
                        mini(
                            "reveal-env",
                            if revealed {
                                "Hide values"
                            } else {
                                "Show values"
                            },
                            if revealed { "eye-off" } else { "eye" },
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.vault.revealed = !this.vault.revealed;
                            cx.notify()
                        })),
                    ),
            )
            .child(table)
    }
    fn env_row(
        &self,
        item: &EnvRow,
        index: usize,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let data = &self.vault.data;
        // A key assigned twice is edited once: saving rewrites every occurrence.
        let editing = self.vault.editing.as_deref() == Some(item.key.as_str())
            && data.rows.iter().position(|row| row.key == item.key) == Some(index);
        if editing {
            let enter = appear(SharedString::from(format!("env-edit-{index}")), 180, w, cx);
            return row()
                .w_full()
                .h(px(34.))
                .flex_shrink_0()
                .px(px(8.))
                .gap(px(4.))
                .opacity(enter)
                .child(key_cell(&item.key))
                .child(
                    well()
                        .flex_1()
                        .min_w_0()
                        .h(px(28.))
                        .child(plain(self.fields.input("envValue").font_family(MONO))),
                )
                .child(
                    mini("save-env", "Save", "check")
                        .text_color(rgb(ACCENT))
                        .on_click(cx.listener(|this, _, w, cx| this.save_env_row(w, cx))),
                )
                .child(
                    mini("cancel-env", "Cancel", "x")
                        .on_click(cx.listener(|this, _, w, cx| this.stop_env_edit(w, cx))),
                )
                .into_any_element();
        }
        let group = SharedString::from(format!("env-row-{index}"));
        // Replays when the row comes back from editing, so the swap fades both ways.
        let enter = appear(SharedString::from(format!("env-shown-{index}")), 180, w, cx);
        let copied = item.value.clone();
        let name = item.key.clone();
        let mut actions = hover_actions(group.clone()).child(
            mini(format!("copy-env-{index}"), "Copy value", "copy").on_click(cx.listener(
                move |this, _, _, cx| {
                    cx.write_to_clipboard(ClipboardItem::new_string(copied.clone()));
                    this.notify(format!("{name} copied"), false, cx)
                },
            )),
        );
        if !self.readonly() {
            let key = item.key.clone();
            let value = item.value.clone();
            let remove = item.key.clone();
            actions = actions
                .child(
                    mini(format!("edit-env-{index}"), "Edit value", "pencil").on_click(
                        cx.listener(move |this, _, w, cx| {
                            this.vault.editing = Some(key.clone());
                            this.vault.adding = false;
                            this.fields.set("envValue", value.clone(), w, cx);
                            this.fields.focus("envValue", w, cx);
                            cx.notify()
                        }),
                    ),
                )
                .child(
                    mini(format!("delete-env-{index}"), "Delete variable", "trash").on_click(
                        cx.listener(move |this, _, _, cx| {
                            let file = this.vault.data.file.clone();
                            this.prompt(
                                format!("Delete {remove}?"),
                                format!("Every assignment of {remove} is removed from {file} on this machine."),
                                "Delete",
                                json!({"op":"removeEnv","file":file,"key":remove}),
                                cx,
                            )
                        }),
                    ),
                );
        }
        row()
            .group(group)
            .w_full()
            .h(px(34.))
            .flex_shrink_0()
            .px(px(8.))
            .rounded(px(10.))
            .opacity(enter)
            .hover(|s| s.bg(rgba(HOVER)))
            .child(key_cell(&item.key))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .font_family(MONO)
                    .text_size(px(12.))
                    .text_color(rgb(MUTED))
                    .child(if self.vault.revealed {
                        item.value.clone()
                    } else {
                        MASK.to_owned()
                    }),
            )
            .child(actions)
            .into_any_element()
    }
    fn env_sharing(&self, w: &mut Window, cx: &mut Context<Self>) -> Div {
        let data = &self.vault.data;
        let readonly = self.readonly();
        let mut section = col().gap(px(7.)).flex_shrink_0().child(eyebrow("Sharing"));
        let stale = reveal("env-stale", self.vault.stale, 240, w, cx);
        if stale > 0.001 {
            section = section.child(unfold(
                "env-stale-note",
                stale,
                row()
                    .gap(px(7.))
                    .items_start()
                    .child(glyph("triangle-alert", 13.).text_color(rgb(AMBER)))
                    .child(
                        dim("A newer shared version is available. Reload before publishing.")
                            .flex_1()
                            .text_color(rgb(AMBER)),
                    ),
            ));
        }
        if !self.workspace.connected || self.project().is_none_or(|p| p.local) {
            return if self.local_project() {
                section
                    .child(dim("Local variables stay on this device."))
                    .child(self.sync_button("env-sync", cx))
            } else {
                section.child(dim("Connect a hub to share"))
            };
        }
        if data.keys.is_empty() {
            return section.child(dim("Add a variable to share this file with the project."));
        }
        section = section.child(dim(
            "Shared values sync to everyone with project access. Values kept on this machine never leave it.",
        ));
        let mut list = inset().p(px(4.)).gap(px(0.));
        for (index, key) in data.keys.iter().enumerate() {
            let private = self.vault.selected.contains(key);
            let name = key.clone();
            list = list.child(
                row()
                    .h(px(32.))
                    .flex_shrink_0()
                    .pl(px(8.))
                    .pr(px(4.))
                    .gap(px(8.))
                    .child(key_cell(key).w_auto().flex_1())
                    .child(
                        chip(
                            format!("share-{index}"),
                            if private { "This machine" } else { "Shared" },
                            !private,
                        )
                        .h(px(22.))
                        .px(px(9.))
                        .text_size(px(11.))
                        .when(readonly, |el| el.cursor_default())
                        .when(!readonly, |el| {
                            el.on_click(cx.listener(move |this, _, _, cx| {
                                if !this.vault.selected.remove(&name) {
                                    this.vault.selected.insert(name.clone());
                                }
                                cx.notify()
                            }))
                        }),
                    ),
            );
        }
        section = section.child(list);
        if readonly {
            return section;
        }
        let publishing = self.busy("publishEnv");
        section.child(
            row().child(
                primary(
                    "publish-env",
                    if publishing {
                        "Publishing…"
                    } else if data.history.is_empty() {
                        "Start sharing"
                    } else {
                        "Publish changes"
                    },
                    "lock-keyhole",
                )
                .when(publishing, disabled)
                .when(!publishing, |el| {
                    el.on_click(cx.listener(|this, _, _, cx| {
                        let data = &this.vault.data;
                        let previous = data.history.first().map_or("", |h| h.id.as_str());
                        let command = json!({"op":"publishEnv","file":data.file,"privateKeys":this.vault.selected,"previous":previous});
                        this.prompt(
                            format!("Share {}?", data.file),
                            "Shared values and file comments become visible to all project members. Changes stay in encrypted version history, even if you keep a key on this machine later.",
                            "Publish",
                            command,
                            cx,
                        )
                    }))
                }),
            ),
        )
    }
    fn env_history(&self, w: &mut Window, cx: &mut Context<Self>) -> Div {
        let data = &self.vault.data;
        let shown = self.vault.history;
        let mut section =
            col()
                .w_full()
                .flex_shrink_0()
                .child(
                    row().w_full().flex_shrink_0().child(
                        fold_header("env-history", "Version history", data.history.len(), !shown)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.vault.history = !this.vault.history;
                                cx.notify()
                            })),
                    ),
                );
        let open = reveal("env-history-open", shown, 260, w, cx);
        if open <= 0.001 {
            return section;
        }
        let mut rows = col().w_full().flex_shrink_0().gap(px(1.));
        for (index, version) in data.history.iter().enumerate() {
            let loaded = self.vault.diff.as_ref().filter(|(id, _)| *id == version.id);
            let comparing = self.vault.comparing && loaded.is_some();
            let id = version.id.clone();
            let changed = version.changed.len();
            rows = rows.child(
                control(
                    format!("version-{index}"),
                    format!("Version by {}", version.author),
                )
                .w_full()
                .h(px(30.))
                .px(px(8.))
                .gap(px(8.))
                .text_size(px(12.))
                .aria_selected(comparing)
                .when(comparing, |el| picked(el).text_color(rgb(FG)))
                .child(
                    glyph(if comparing { "eye-off" } else { "eye" }, 13.)
                        .text_color(rgb(if comparing { ACCENT } else { FAINT })),
                )
                .child(div().flex_1().truncate().child(format!(
                    "{} · {}",
                    version.author,
                    format_time(version.at, true)
                )))
                .child(
                    div()
                        .flex_shrink_0()
                        .text_size(px(11.))
                        .text_color(rgb(FAINT))
                        .child(format!(
                            "{changed} {}",
                            if changed == 1 { "key" } else { "keys" }
                        )),
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    if this
                        .vault
                        .diff
                        .as_ref()
                        .is_some_and(|(open, _)| *open == id)
                    {
                        this.vault.comparing = !this.vault.comparing;
                        cx.notify()
                    } else {
                        this.vault.comparing = false;
                        this.issue(json!({"op":"compare","id":id}), cx)
                    }
                })),
            );
            let unfolded = reveal(
                SharedString::from(format!("env-version-{}", version.id)),
                comparing,
                220,
                w,
                cx,
            );
            if unfolded > 0.001
                && let Some((_, changes)) = loaded
            {
                let mut detail = inset().p(px(10.)).mt(px(4.)).mb(px(6.));
                if changes.is_empty() {
                    detail = detail.child(dim("No differences from the local file."));
                }
                for change in changes {
                    let line = |sign: &str, value: &str, color: u32| {
                        div()
                            .font_family(MONO)
                            .text_size(px(11.5))
                            .line_height(px(17.))
                            .text_color(rgb(color))
                            .child(format!("{sign} {value}"))
                    };
                    detail = detail.child(
                        col()
                            .gap(px(2.))
                            .flex_shrink_0()
                            .child(
                                div()
                                    .font_family(MONO)
                                    .text_size(px(12.))
                                    .text_color(rgb(FG))
                                    .child(change.key.clone()),
                            )
                            .when_some(change.before.as_deref(), |el, value| {
                                el.child(line("−", value, RED))
                            })
                            .when_some(change.after.as_deref(), |el, value| {
                                el.child(line("+", value, MINT))
                            }),
                    );
                }
                rows = rows.child(unfold(
                    SharedString::from(format!("env-compare-{}", version.id)),
                    unfolded,
                    detail,
                ));
            }
        }
        if !self.workspace.cwd.is_empty() && !self.readonly() {
            rows = rows.child(
                row().pt(px(8.)).child(
                    button("accept-env", "Use shared version", "download").on_click(cx.listener(
                        |this, _, _, cx| {
                            let command = json!({"op":"acceptEnv","file":this.vault.data.file});
                            this.prompt(
                                "Replace conflicting local edits?",
                                "The newest shared version replaces local changes to shared rows. Values kept on this machine are preserved.",
                                "Use shared",
                                command,
                                cx,
                            )
                        },
                    )),
                ),
            );
        }
        section = section.child(unfold("env-history-rows", open, rows));
        section
    }
}
