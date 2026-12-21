use super::*;
use gpui::component::{
    Sizable,
    input::{Editor, GutterStyle, IndentInline},
    tooltip::Tooltip,
};

const SAVE: &str = if cfg!(target_os = "macos") {
    "⌘S"
} else {
    "Ctrl+S"
};
const ASK: &str = if cfg!(target_os = "macos") {
    "⌘K"
} else {
    "Ctrl+K"
};
const FIND: &str = if cfg!(target_os = "macos") {
    "⌘F"
} else {
    "Ctrl+F"
};

fn mode(language: &'static str) -> &'static str {
    match language {
        "javascript" => "JavaScript",
        "typescript" => "TypeScript",
        "tsx" => "TSX",
        "rust" => "Rust",
        "python" => "Python",
        "json" => "JSON",
        "markdown" => "Markdown",
        "yaml" => "YAML",
        "html" => "HTML",
        "css" => "CSS",
        "cpp" => "C++",
        "c" => "C",
        "go" => "Go",
        "toml" => "TOML",
        "bash" => "Shell",
        "java" => "Java",
        "text" => "Plain text",
        other => other,
    }
}

fn action(
    id: &'static str,
    label: &'static str,
    icon: &'static str,
    shortcut: &'static str,
    wide: bool,
) -> Control {
    let hint = format!("{label}  {shortcut}");
    if !wide {
        return icon_button(id, hint, icon).size(px(27.));
    }
    control(id, label)
        .h(px(28.))
        .gap(px(6.))
        .px(px(8.))
        .rounded_full()
        .icon(glyph(icon, 14.))
        .text_size(px(12.))
        .child(label)
        .child(kbd(shortcut))
}

fn band() -> Div {
    row()
        .w_full()
        .flex_shrink_0()
        .px(px(10.))
        .py(px(5.))
        .gap(px(6.))
        .bg(rgba(TINT))
}

impl Torque {
    pub(in crate::app) fn file_caret(
        &self,
        w: &Window,
        cx: &App,
    ) -> Option<(EntityId, caret::Probe)> {
        let editor = self.file_tabs.current()?.editor()?;
        if !editor.read(cx).focus_handle(cx).is_focused(w) {
            return None;
        }
        let editor = editor.clone();
        Some((
            editor.entity_id(),
            Box::new(move |cx| {
                let state = editor.read(cx);
                if !state.selected_range().is_empty() {
                    return None;
                }
                let geometry = state.prepaint_caret_geometry()?;
                let cursor = geometry.cursor_bounds();
                let mut bounds = geometry.input_bounds();
                let gutter = state.line_number_width().min(bounds.size.width);
                bounds.origin.x += gutter;
                bounds.size.width -= gutter;
                bounds.contains(&cursor.center()).then(|| caret::Placement {
                    cursor,
                    origin: bounds.origin + state.scroll_offset(),
                    clip: Some(bounds),
                })
            }),
        ))
    }

    pub(in crate::app) fn conversation_or_file(
        &mut self,
        width: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let shown = reveal("checkout-file", self.file_tabs.active.is_some(), 260, w, cx);
        if shown <= 0.001 {
            self.file_tabs.leaving = None;
        }
        let mut area = col()
            .w_full()
            .flex_1()
            .min_h_0()
            .relative()
            .overflow_hidden();
        if !self.file_tabs.tabs.is_empty() {
            area = area.child(self.file_strip(cx));
        }
        let mut stage = col().relative().flex_1().w_full().overflow_hidden();
        if shown < 0.999 || self.composer.flight.is_some() {
            stage = stage.child(
                col()
                    .size_full()
                    .opacity(1. - shown)
                    .child(self.conversation(width, w, cx)),
            );
        }
        if (shown > 0.001 || self.file_tabs.active.is_some())
            && let Some(tab) = self
                .file_tabs
                .current()
                .or(self.file_tabs.leaving.as_ref())
                .or_else(|| self.file_tabs.tabs.get(self.file_tabs.last_active))
        {
            let file = self.file_surface(tab, width, w, cx);
            stage = stage.child(
                div()
                    .absolute()
                    .left_0()
                    .right_0()
                    .h_full()
                    .top(px((1. - shown) * 20.))
                    .opacity(shown)
                    .occlude()
                    .child(file),
            );
        }
        area.child(stage).into_any_element()
    }

    fn file_strip(&self, cx: &mut Context<Self>) -> Div {
        let mut strip = row()
            .id("file-tabs")
            .flex_1()
            .min_w_0()
            .gap(px(4.))
            .overflow_x_scroll()
            .track_scroll(&self.file_tabs.scroll);
        for (i, tab) in self.file_tabs.tabs.iter().enumerate() {
            let active = self.file_tabs.active == Some(i);
            let name = tab.path.rsplit('/').next().unwrap_or(&tab.path);
            let path = SharedString::from(tab.path.clone());
            let item = control(format!("file-tab-{i}"), path.clone())
                .flex_shrink_0()
                .h(px(28.))
                .pl(px(9.))
                .gap(px(7.))
                .rounded(px(10.))
                .text_size(px(12.))
                .text_color(rgb(if active { FG } else { MUTED }))
                .aria_selected(active)
                .icon(
                    glyph(inspector::file_icon(name), 13.).text_color(rgb(if active {
                        ACCENT
                    } else {
                        FAINT
                    })),
                )
                .child(div().truncate().max_w(px(165.)).child(name.to_owned()))
                .when(tab.dirty() || tab.stale, |el| {
                    el.child(dot(if tab.stale { AMBER } else { ACCENT }))
                })
                .tooltip(move |w, cx| Tooltip::new(path.clone()).build(w, cx))
                .on_click(cx.listener(move |this, _, w, cx| this.select_file(Some(i), w, cx)));
            strip = strip.child(
                row()
                    .flex_shrink_0()
                    .rounded(px(11.))
                    .border_1()
                    .border_color(rgba(0))
                    .pr(px(3.))
                    .when(active, picked)
                    .child(item)
                    .child(
                        icon_button(format!("file-close-{i}"), "Close file", "x")
                            .size(px(22.))
                            .on_click(
                                cx.listener(move |this, _, w, cx| this.close_file(i, false, w, cx)),
                            ),
                    ),
            );
        }
        row()
            .w_full()
            .h(px(38.))
            .gap(px(5.))
            .flex_shrink_0()
            .pb(px(4.))
            .child(
                button("file-chat", "Chat", "message-square")
                    .h(px(29.))
                    .px(px(10.))
                    .text_size(px(12.))
                    .when(self.file_tabs.active.is_none(), picked)
                    .on_click(cx.listener(|this, _, w, cx| this.select_file(None, w, cx))),
            )
            .child(strip)
    }

    fn file_surface(&self, tab: &Tab, width: f32, w: &mut Window, cx: &mut Context<Self>) -> Div {
        let writable = !tab.version.is_empty() && !self.readonly();
        let mut panel = pane()
            .size_full()
            .rounded(px(19.))
            .overflow_hidden()
            .track_focus(&tab.scope)
            .key_context("FileEditor")
            .capture_action(cx.listener(|this, _: &IndentInline, w, cx| {
                if this.accept_member(w, cx) {
                    cx.stop_propagation();
                }
            }))
            .on_action(cx.listener(|this, _: &ShowMembers, w, cx| {
                this.suggest_members(None, w, cx);
            }))
            .on_action(cx.listener(|this, _: &SaveFile, _, cx| this.save_file(false, cx)))
            .on_action(cx.listener(|this, _: &AskFile, w, cx| this.start_file_ask(w, cx)))
            .on_action(cx.listener(|this, _: &CloseFile, w, cx| {
                if let Some(index) = this.file_tabs.active {
                    this.close_file(index, false, w, cx);
                }
            }))
            .child(self.file_header(tab, width, writable, cx))
            .child(rule());
        if self.file_tabs.confirm {
            panel = panel.child(
                band()
                    .child(
                        dim("Discard unsaved changes?")
                            .text_color(rgb(AMBER))
                            .flex_1(),
                    )
                    .child(
                        button("file-keep", "Cancel", "")
                            .h(px(27.))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.file_tabs.confirm = false;
                                cx.notify();
                            })),
                    )
                    .child(
                        button("file-discard", "Discard", "")
                            .h(px(27.))
                            .text_color(rgb(RED))
                            .on_click(cx.listener(|this, _, w, cx| {
                                if let Some(i) = this.file_tabs.active {
                                    this.close_file(i, true, w, cx);
                                }
                            })),
                    ),
            );
        } else if tab.stale || !tab.error.is_empty() {
            let message = if tab.error.is_empty() {
                "Changed on disk"
            } else {
                &tab.error
            };
            panel = panel.child(
                band()
                    .child(dim(message.to_owned()).text_color(rgb(AMBER)).flex_1())
                    .child(
                        button("file-reload", "Reload", "rotate-ccw")
                            .h(px(27.))
                            .on_click(cx.listener(|this, _, _, cx| {
                                if let Some(i) = this.file_tabs.active {
                                    let tab = &mut this.file_tabs.tabs[i];
                                    tab.reload = tab.editor().map(|e| e.read(cx).text().clone());
                                    this.read_tab(i, cx);
                                }
                            })),
                    )
                    .when(tab.stale && writable, |el| {
                        el.child(
                            button("file-overwrite", "Overwrite", "")
                                .h(px(27.))
                                .text_color(rgb(AMBER))
                                .on_click(cx.listener(|this, _, _, cx| this.save_file(true, cx))),
                        )
                    }),
            );
        } else if self.workspace.cwd.is_empty() || self.readonly() {
            let note = if self.workspace.cwd.is_empty() {
                "Read-only · this checkout is not on this device"
            } else {
                "Read-only · viewer access"
            };
            panel = panel.child(band().child(glyph("lock", 12.)).child(dim(note)));
        }
        if let Some(ask) = &self.file_tabs.ask {
            let progress = appear("file-ask-bar", 180, w, cx);
            panel = panel.child(unfold("file-ask-open", progress, self.ask_bar(ask, cx)));
        }
        match &tab.body {
            Body::Code { editor, .. } => {
                let preview = self
                    .file_tabs
                    .ask
                    .as_ref()
                    .and_then(|a| a.proposal.as_ref());
                let visible = preview.map_or(editor, |p| &p.preview);
                let gutter = GutterStyle::default()
                    .with_gap(px(15.))
                    .with_line_number_font_size(px(11.5))
                    .with_line_number_color(rgb(FAINT).into())
                    .with_active_line_number_color(rgb(ACCENT).into());
                let code = Editor::new(visible)
                    .aria_label("File editor")
                    .appearance(false)
                    .bordered(false)
                    .readonly(!writable || preview.is_some())
                    .gutter_style(gutter)
                    .font_family(MONO)
                    .text_size(px(13.))
                    .h(relative(1.));
                panel
                    .child(
                        div()
                            .flex_1()
                            .min_h_0()
                            .w_full()
                            .p(px(7.))
                            .overflow_hidden()
                            .child(code),
                    )
                    .child(rule())
                    .child(self.file_status(tab, visible, width, cx))
            }
            Body::Image { photo, actual } => {
                let image = img(photo.source.clone());
                let viewer = div()
                    .id("file-image")
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .flex()
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _, _, cx| {
                        if let Some(i) = this.file_tabs.active
                            && let Body::Image { actual, .. } = &mut this.file_tabs.tabs[i].body
                        {
                            *actual = !*actual;
                            cx.notify();
                        }
                    }));
                let viewer = if *actual {
                    viewer.overflow_scroll().child(
                        div()
                            .flex()
                            .flex_shrink_0()
                            .min_w_full()
                            .min_h_full()
                            .items_center()
                            .justify_center()
                            .child(
                                image
                                    .flex_shrink_0()
                                    .w(px(photo.width as f32))
                                    .h(px(photo.height as f32)),
                            ),
                    )
                } else {
                    viewer
                        .p(px(14.))
                        .child(image.size_full().object_fit(ObjectFit::Contain))
                };
                let hint = if *actual {
                    "Click to fit"
                } else {
                    "Click for actual size"
                };
                panel
                    .child(viewer.role(Role::Button).aria_label(hint).test_support())
                    .child(
                        band().child(dim(format!("{} × {} · {hint}", photo.width, photo.height))),
                    )
            }
            Body::Note(text) => panel.child(
                col()
                    .flex_1()
                    .items_center()
                    .justify_center()
                    .child(dim(text.clone())),
            ),
        }
    }

    fn file_header(&self, tab: &Tab, width: f32, writable: bool, cx: &mut Context<Self>) -> Div {
        let wide = width >= 590.;
        let path = SharedString::from(tab.path.clone());
        let mention = path.clone();
        let mut header = row()
            .w_full()
            .flex_shrink_0()
            .gap(px(3.))
            .px(px(8.))
            .h(px(41.))
            .child(
                div()
                    .pl(px(6.))
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .font_family(MONO)
                    .text_size(px(11.5))
                    .text_color(rgb(TEXT))
                    .child(path.clone()),
            )
            .child(
                icon_button("copy-path", "Copy path", "copy")
                    .size(px(27.))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        cx.write_to_clipboard(ClipboardItem::new_string(path.to_string()));
                        this.notify("Path copied", false, cx);
                    })),
            )
            .when(!self.readonly(), |el| {
                el.child(
                    icon_button("file-mention", "Mention in chat", "at-sign")
                        .size(px(27.))
                        .on_click(
                            cx.listener(move |this, _, w, cx| this.mention_file(&mention, w, cx)),
                        ),
                )
            });
        let Some(editor) = tab.editor() else {
            return header;
        };
        if tab.language == "Torque Script" && writable {
            let editor = editor.clone();
            header = header.child(
                icon_button("run-file", "Run Torque Script", "play")
                    .size(px(27.))
                    .on_click(cx.listener(move |this, _, w, cx| {
                        let script = editor.read(cx).value();
                        if script.trim().is_empty() {
                            return;
                        }
                        if !this.dock {
                            this.toggle_dock(w, cx);
                        }
                        this.run_script(
                            script.to_string(),
                            this.console.device.clone(),
                            String::new(),
                            cx,
                        );
                    })),
            );
        }
        let editor = editor.clone();
        header = header.child(
            icon_button("file-find", format!("Find · {FIND}"), "search")
                .size(px(27.))
                .on_click(cx.listener(move |_, _, _, cx| {
                    editor.update(cx, |s, cx| s.open_search(false, cx));
                })),
        );
        if !writable {
            return header;
        }
        if tab.guarded {
            header = header.child(
                icon_button("file-guarded", "AI off · possible credentials", "lock")
                    .size(px(27.))
                    .still(),
            );
        } else {
            let on = self.prefs().file_completions;
            let hint = if on {
                "AI completions on · Tab accepts, Esc dismisses"
            } else {
                "Enable AI completions · sends nearby code to the assist model"
            };
            header = header
                .child(
                    icon_button(
                        "file-completions",
                        hint,
                        if on { "lightbulb" } else { "lightbulb-off" },
                    )
                    .size(px(27.))
                    .when(on, |el| picked(el).text_color(rgb(ACCENT)))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.cancel_ghost(cx);
                        this.update_prefs(|p| p.file_completions = !p.file_completions, cx);
                        this.configure_completions(cx);
                    })),
                )
                .child(
                    action("file-ask", "Ask AI", "sparkles", ASK, wide)
                        .text_color(rgb(CYAN))
                        .on_click(cx.listener(|this, _, w, cx| this.start_file_ask(w, cx))),
                );
        }
        header.child(
            action(
                "file-save",
                if tab.saving.is_some() {
                    "Saving…"
                } else {
                    "Save"
                },
                "save",
                SAVE,
                wide,
            )
            .when(tab.dirty(), |el| picked(el).text_color(rgb(ACCENT)))
            .when(!tab.dirty() || tab.saving.is_some(), |el| {
                el.still().text_color(rgb(FAINT))
            })
            .on_click(cx.listener(|this, _, _, cx| this.save_file(false, cx))),
        )
    }

    fn file_status(&self, tab: &Tab, editor: &Entity<EditorState>, width: f32, cx: &App) -> Div {
        let state = editor.read(cx);
        let pos = state.cursor_position();
        let tabs = state.indent_tab_size();
        let name = if tabs.hard_tabs { "Tabs" } else { "Spaces" };
        let eol = if tab.crlf { "CRLF" } else { "LF" };
        row()
            .flex_shrink_0()
            .w_full()
            .px(px(14.))
            .gap(px(12.))
            .h(px(28.))
            .text_size(px(11.))
            .text_color(rgb(MUTED))
            .child(mode(tab.language))
            .child(format!("{}:{}", pos.line + 1, pos.character + 1))
            .when(width > 500., |el| {
                el.child(format!("{name}: {}", tabs.tab_size)).child(eol)
            })
            .child(space())
            .when(
                width > 470. && !tab.version.is_empty() && !self.readonly(),
                |el| {
                    if self
                        .file_tabs
                        .members
                        .as_ref()
                        .is_some_and(members::Session::pending)
                    {
                        el.child("Looking up members…")
                    } else if state.completion_menu_state().open
                        || self.prefs().file_completions && !tab.guarded
                    {
                        el.child("Tab accept · Esc dismiss")
                    } else if members::family(tab).is_some() {
                        el.child("Members  Ctrl+Space")
                    } else {
                        el
                    }
                },
            )
            .when(width > 400., |el| el.child(format!("Find {FIND}")))
    }

    fn ask_bar(&self, ask: &assist::Ask, cx: &mut Context<Self>) -> Div {
        let mut bar = band()
            .bg(rgba(0x00e5ff10))
            .child(glyph("sparkles", 14.).text_color(rgb(CYAN)));
        if let Some(proposal) = &ask.proposal {
            let note = if proposal.replacement.is_empty() {
                "Proposed deletion"
            } else {
                "Proposed change"
            };
            bar = bar
                .child(dim(note).flex_1().text_color(rgb(TEXT)))
                .child(
                    button("file-reject", "Discard", "")
                        .h(px(28.))
                        .on_click(cx.listener(|this, _, w, cx| this.finish_file_ask(false, w, cx))),
                )
                .child(
                    primary("file-accept", "Accept", "check")
                        .h(px(28.))
                        .on_click(cx.listener(|this, _, w, cx| this.finish_file_ask(true, w, cx))),
                );
        } else {
            bar = bar
                .child(
                    div().flex_1().min_w_0().child(
                        self.fields
                            .input("fileAsk")
                            .small()
                            .appearance(false)
                            .bordered(false)
                            .readonly(ask.waiting.is_some()),
                    ),
                )
                .when(ask.waiting.is_some(), |el| {
                    el.child(typing("file-thinking", CYAN))
                })
                .when(ask.waiting.is_none(), |el| {
                    el.child(
                        icon_button("file-submit", "Propose edit · Enter", "corner-down-left")
                            .size(px(27.))
                            .on_click(cx.listener(|this, _, w, cx| this.request_file_edit(w, cx))),
                    )
                })
                .child(
                    icon_button("file-cancel", "Cancel · Esc", "x")
                        .size(px(27.))
                        .on_click(cx.listener(|this, _, w, cx| this.finish_file_ask(false, w, cx))),
                );
        }
        col()
            .w_full()
            .flex_shrink_0()
            .child(bar)
            .when(!ask.error.is_empty(), |el| {
                el.child(band().child(dim(ask.error.clone()).text_color(rgb(AMBER))))
            })
    }
}
