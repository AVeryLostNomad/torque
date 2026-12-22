use super::*;
use gpui::{
    base::text::CodeBlock,
    component::{Sizable as _, clipboard::Clipboard, text::TextViewStyle},
};
mod activity;
mod blocks;
mod details;

/// Every fenced block carries its language and a one-click copy that
/// confirms with a check mark.
fn code_tools(block: &CodeBlock) -> Div {
    let source = block.code();
    row()
        .gap(px(6.))
        .pl(px(8.))
        .when_some(block.lang().filter(|lang| !lang.is_empty()), |el, lang| {
            el.child(
                div()
                    .font_family(MONO)
                    .text_size(px(10.5))
                    .text_color(rgb(FAINT))
                    .child(lang),
            )
        })
        .child(
            Clipboard::new("copy")
                .value(source)
                .tooltip("Copy code")
                .xsmall(),
        )
}
fn prose() -> TextViewStyle {
    // The top padding is the strip the language and copy button sit in, so
    // they never cover the first line of code.
    TextViewStyle::default().code_block(
        StyleRefinement::default()
            .rounded(px(12.))
            .pt(px(34.))
            .bg(rgba(0x00000059))
            .border_color(rgba(LINE)),
    )
}

pub(super) fn rich(id: String, source: &str, stream: bool) -> TextView {
    // Provider-controlled Markdown must not trigger remote image fetches. Images
    // arrive over the authenticated attachment channel, not via arbitrary URLs.
    let content = if source.contains("![") {
        source.replace("![", "[")
    } else {
        source.to_owned()
    };
    prose_view(TextView::markdown(SharedString::from(id), content), stream)
}
pub(super) fn prose_view(view: TextView, stream: bool) -> TextView {
    view.style(prose())
        .code_block_actions(|block, _, _| code_tools(block))
        .selectable(true)
        .scrollable(false)
        .stream_fade(stream)
        .on_link_click(|url, _, _, cx| {
            if url.starts_with("https://") || url.starts_with("http://") {
                cx.open_url(url)
            }
        })
        .w_full()
        .text_size(px(15.))
        .line_height(px(23.))
}
impl Torque {
    fn suggestions(&self, plain: bool, cx: &mut Context<Self>) -> Div {
        let mut suggestions = col().max_w(px(460.)).w_full().gap(px(6.)).mt(px(15.));
        let starters = if plain {
            [
                (
                    "lightbulb",
                    "Plan a project",
                    "Ask me a few short questions about what I want to build, then propose a small first version.",
                ),
                (
                    "folder-open",
                    "Set up a starter project",
                    "Check what's already in this folder. Ask me what to build, then create a small runnable starter without overwriting existing work.",
                ),
                (
                    "map",
                    "Explore this folder",
                    "Show me what is in this folder and how to get started.",
                ),
            ]
        } else {
            [
                (
                    "map",
                    "Explore the codebase",
                    "Map the structure of this project. Show me the main entry points and how to run it.",
                ),
                (
                    "git-pull-request",
                    "Review uncommitted changes",
                    "Review my staged and unstaged changes. Focus on correctness and regressions.",
                ),
                (
                    "flask-conical",
                    "Run project checks",
                    "Identify and run the relevant checks for this project, then summarize the results.",
                ),
            ]
        };
        for (index, (icon, title, prompt)) in starters.into_iter().enumerate() {
            suggestions = suggestions.child(
                control(format!("suggestion-{index}"), title)
                    .group("suggestion")
                    .h(px(46.))
                    .px(px(9.))
                    .gap(px(12.))
                    .rounded(px(16.))
                    .bg(rgba(TINT))
                    .border_color(rgba(LINE))
                    .child(tile(28., CYAN).rounded(px(9.)).child(glyph(icon, 15.)))
                    .child(label(title).text_size(px(14.)).text_color(rgb(FG)))
                    .child(space())
                    .child(
                        div()
                            .child(glyph("arrow-up-right", 14.).text_color(rgb(FAINT)))
                            .opacity(0.)
                            .group_hover("suggestion", |s| s.opacity(1.)),
                    )
                    .on_click(cx.listener(move |this, _, w, cx| {
                        this.composer.field.update(cx, |field, cx| {
                            field.insert(prompt, w, cx);
                            field.focus(w, cx)
                        });
                    })),
            );
        }
        suggestions
    }

    fn empty_chat(&self, compact: bool, cx: &mut Context<Self>) -> Div {
        let project = self.project().unwrap();
        let plain = self.plain_folder();
        let title = if !self.backups.is_empty() {
            "Conversation cleared"
        } else if let Some(t) = self.thread().filter(|t| t.title != "New conversation") {
            &t.title
        } else if plain {
            "What do you want to build?"
        } else {
            "New conversation"
        };
        let message = if !self.backups.is_empty() {
            "Earlier messages are saved in History. New requests start here without them.".into()
        } else if self.readonly() {
            "You have view access. Ask a project owner to enable editing.".into()
        } else if plain {
            format!(
                "Saving directly in {} on {}. Choose Sync when you’re ready to work on another device.",
                project.title(),
                self.workspace.hardware.name
            )
        } else if self.workspace.cwd.is_empty() {
            "Browse files now. Torque will clone this repository when a task needs a checkout."
                .into()
        } else if let Some(desc) = project
            .repo
            .as_ref()
            .map(|r| &r.description)
            .filter(|s| !s.is_empty())
        {
            short(desc, 150)
        } else {
            format!(
                "Working in {} on {}. The first change gets its own branch.",
                project.title(),
                self.workspace.hardware.name
            )
        };
        col()
            .flex_1()
            .w_full()
            .items_center()
            .justify_center()
            .px(px(if compact { 24. } else { 40. }))
            .child(
                col()
                    .w_full()
                    .max_w(px(440.))
                    .gap(px(9.))
                    .child(mark(44.))
                    .child(
                        div()
                            .text_size(px(if compact { 22. } else { 27. }))
                            .line_height(px(34.))
                            .font_weight(FontWeight::BOLD)
                            .child(short(title, 95)),
                    )
                    .child(
                        label(message)
                            .text_color(rgb(MUTED))
                            .text_size(px(14.))
                            .line_height(px(21.)),
                    )
                    .when(!self.backups.is_empty(), |e| {
                        e.child(button("open-history", "View History", "clock").on_click(
                            cx.listener(|this, _, w, cx| this.open_panel(Panel::History, w, cx)),
                        ))
                    })
                    .when(!self.readonly() && self.backups.is_empty(), |e| {
                        e.child(self.suggestions(plain, cx))
                    }),
            )
    }
    pub(super) fn image_tile(
        &self,
        id: String,
        image: &Photo,
        max_w: f32,
        max_h: f32,
        cx: &mut Context<Self>,
    ) -> Control {
        let ratio = (max_w / image.width as f32)
            .min(max_h / image.height as f32)
            .min(1.);
        let photo = image.clone();
        control(id, "Enlarge image")
            .h(px((ratio * image.height as f32).max(26.)))
            .w(px((ratio * image.width as f32).max(26.)))
            .max_w_full()
            .rounded(px(16.))
            .p_0()
            .overflow_hidden()
            .child(
                img(image.source.clone())
                    .size_full()
                    .object_fit(ObjectFit::Contain),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                this.zoom = Some(image_viewer::Viewer::new(photo.clone()));
                cx.notify()
            }))
    }
    fn message_action(
        &self,
        msg: &Message,
        index: Option<usize>,
        quote: bool,
        cx: &mut Context<Self>,
    ) -> Control {
        let subject = match index {
            Some(i) if msg.parts[i].kind == "tool" => "input",
            Some(_) => "output",
            None => "message",
        };
        let id = msg.id.clone();
        let key = match index {
            Some(i) => format!("part-{id}-{i}"),
            None => id.clone(),
        };
        let button = if quote {
            icon_button(
                format!("quote-{key}"),
                format!("Quote {subject} in composer"),
                "message-square-quote",
            )
        } else {
            icon_button(format!("copy-{key}"), format!("Copy {subject}"), "copy")
        };
        button
            .size(px(26.))
            .on_click(cx.listener(move |this, _, w, cx| {
                // Resolve the content at click time, not on each streaming render.
                let Some(msg) = this.messages.iter().find(|m| m.id == id) else {
                    return;
                };
                let mut text = String::new();
                if let Some(i) = index {
                    let Some(part) = msg.parts.get(i) else { return };
                    text.push_str(&part.text);
                } else {
                    for part in &msg.parts {
                        if matches!(part.kind.as_str(), "text" | "error") && !part.text.is_empty() {
                            if !text.is_empty() {
                                text.push('\n');
                            }
                            text.push_str(&part.text);
                        }
                    }
                    if text.is_empty() {
                        if let Some(part) = msg
                            .parts
                            .iter()
                            .rev()
                            .find(|p| p.kind == "result" && !p.text.is_empty())
                            .or_else(|| msg.parts.iter().rev().find(|p| !p.text.is_empty()))
                        {
                            text.push_str(&part.text);
                        } else if let Some(image) = msg.parts.iter().find_map(|p| p.image.as_ref())
                        {
                            text = format!("Image: {}", image.name);
                        } else {
                            text.push_str(&msg.state);
                        }
                    }
                }
                if !quote {
                    cx.write_to_clipboard(ClipboardItem::new_string(text));
                    this.notify(
                        if index.is_some() {
                            "Copied."
                        } else {
                            "Message copied."
                        },
                        false,
                        cx,
                    );
                    return;
                }
                let author = if msg.role == "user" {
                    &msg.author
                } else {
                    provider_label(&msg.provider)
                };
                let mut excerpt = format!("> {author}");
                if let Some(title) = index.and_then(|i| msg.parts[i].title.as_deref()) {
                    excerpt.push_str(" · ");
                    excerpt.push_str(title);
                }
                excerpt.push_str(":\n");
                for line in text.lines() {
                    excerpt.push_str("> ");
                    excerpt.push_str(line);
                    excerpt.push('\n');
                }
                excerpt.push('\n');
                this.popup = Popup::None;
                this.composer.field.update(cx, |field, cx| {
                    if field.cursor() != 0 {
                        excerpt.insert(0, '\n');
                    }
                    field.insert(&excerpt, w, cx);
                    field.focus(w, cx);
                });
                cx.notify()
            }))
    }
    /// A flat row: identity tile, a name line, then whatever was said or done.
    fn entry(
        &self,
        key: &str,
        user: bool,
        name: String,
        provider: &str,
        meta: Div,
        body: Div,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let tone = if user { CYAN } else { provider_tone(provider) };
        let avatar = if user {
            tile(36., tone).child(
                div()
                    .font_weight(FontWeight::BOLD)
                    .text_size(px(13.))
                    .child(name.chars().take(2).collect::<String>().to_uppercase()),
            )
        } else {
            tile(36., tone).child(provider_glyph(provider, 18.))
        };
        let enter = appear(SharedString::from(format!("enter-{key}")), 300, w, cx);
        rise(row(), enter, 8.)
            .group("message-tools")
            .w_full()
            .flex_shrink_0()
            .items_start()
            .gap(px(14.))
            .px(px(12.))
            .py(px(7.))
            .rounded(px(14.))
            .hover(|s| s.bg(rgba(0xffffff09)))
            .child(avatar)
            .child(
                col()
                    .flex_1()
                    .gap(px(7.))
                    .child(
                        row()
                            .w_full()
                            .h(px(22.))
                            .gap(px(8.))
                            .child(
                                div()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(FG))
                                    .truncate()
                                    .max_w(relative(0.4))
                                    .child(name),
                            )
                            .child(meta),
                    )
                    .child(body),
            )
    }
    fn message(
        &self,
        msg: &Message,
        optimistic: bool,
        width: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let key = self.message_key(msg);
        let user = msg.role == "user";
        let running = msg.state == "running";
        let id = msg.id.clone();
        let fork = id.clone();
        let rewind = id.clone();
        let name = if user {
            msg.author.clone()
        } else {
            provider_label(&msg.provider).to_owned()
        };
        let mut meta = row().flex_1().gap(px(8.));
        if !user && width > 370. {
            if width > 620. && msg.model != "default" {
                meta = meta.child(
                    div()
                        .font_family(MONO)
                        .text_size(px(11.))
                        .text_color(rgb(FAINT))
                        .truncate()
                        .min_w_0()
                        .child(short(&msg.model, 30)),
                )
            }
            // Only a turn that asked for a level other than the default says so.
            if width > 620. && !msg.effort.is_empty() {
                meta = meta.child(
                    row()
                        .flex_shrink_0()
                        .gap(px(4.))
                        .text_color(rgb(FAINT))
                        .child(glyph("gauge", 12.))
                        .child(
                            dim(composer::effort_label(&msg.effort).to_owned())
                                .text_size(px(11.))
                                .text_color(rgb(FAINT)),
                        ),
                )
            }
            // So does one that ran on the model's faster tier.
            if width > 620. && msg.fast {
                meta = meta.child(glyph("zap", 12.).flex_shrink_0().text_color(rgb(FAINT)))
            }
        }
        // An answer names the machine that ran it, a prompt the one it was typed on.
        let machine = if user {
            &msg.sender_name
        } else {
            &msg.device_name
        };
        if width > 370. && !machine.is_empty() {
            meta = meta.child(
                row()
                    .gap(px(5.))
                    .text_color(rgb(FAINT))
                    .child(glyph("monitor", 12.))
                    .child(
                        dim(short(machine, 18))
                            .text_size(px(11.))
                            .text_color(rgb(FAINT))
                            .min_w_0()
                            .truncate(),
                    ),
            );
        }
        if width > 490. {
            meta = meta.child(
                dim(format_time(msg.at, false))
                    .text_color(rgb(FAINT))
                    .text_size(px(11.)),
            )
        }
        meta = meta.child(space());
        if running {
            meta = meta.child(pulse(
                SharedString::from(format!("working-{key}")),
                row()
                    .gap(px(6.))
                    .child(dot(MINT))
                    .child(dim("Working").text_color(rgb(MINT))),
            ))
        } else if !optimistic {
            let mut actions = row()
                .flex_shrink_0()
                .gap(px(1.))
                .opacity(0.)
                .group_hover("message-tools", |s| s.opacity(1.))
                .child(self.message_action(msg, None, false, cx));
            if !self.readonly() {
                actions = actions
                    .child(self.message_action(msg, None, true, cx))
                    .child(
                        icon_button(format!("fork-{id}"), "Fork from this message", "git-fork")
                            .size(px(26.))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.issue(json!({"op":"fork","id":fork}), cx)
                            })),
                    );
                if self.thread().is_some_and(|t| t.head != msg.id) {
                    actions = actions.child(icon_button(format!("rewind-{id}"),"Rewind to this message","rotate-ccw").size(px(26.)).on_click(cx.listener(move |this, _, _, cx| {
                        this.prompt(
                            "Rewind this conversation?",
                            "Later messages will be preserved in a separate branch. Files and Git history won’t change.",
                            "Rewind",
                            json!({"op":"rewind","id":rewind,"project":this.workspace.project}),
                            cx,
                        )
                    })))
                }
            }
            meta = meta.child(actions);
        }
        let mut body = self.activities(
            col().w_full().gap(px(10.)).flex_shrink_0(),
            msg,
            width - 62.,
            w,
            cx,
        );
        if running && msg.parts.is_empty() {
            // The harness is booting; say so without words.
            body = body.child(typing(key, provider_tone(&msg.provider)));
        }
        if let Some(flight) = &self.composer.flight {
            body = flight.land(key, body);
        }
        self.entry(key, user, name, &msg.provider, meta, body, w, cx)
    }
    pub(super) fn conversation(
        &self,
        width: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let pending = self.pending_pair();
        let waiting = self.waiting();
        if self.messages.is_empty() && pending.is_none() && waiting.is_none() {
            return self.empty_chat(width < 565., cx).into_any_element();
        }
        let mut messages = col()
            .w_full()
            .max_w(px(920.))
            .gap(px(8.))
            .flex_shrink_0()
            .pb(px(12.))
            .pt(px(8.));
        for msg in &self.messages {
            messages = messages.child(self.message(msg, false, width, w, cx))
        }
        if let Some(turn) = pending {
            for msg in turn {
                messages = messages.child(self.message(msg, true, width, w, cx))
            }
        }
        if let Some(request) = waiting {
            messages = messages.child(self.request_card(request, w, cx))
        }
        col()
            .id("conversation")
            .track_scroll(&self.chat_scroll)
            .overflow_y_scroll()
            .restrict_scroll_to_axis()
            .flex_1()
            .w_full()
            .items_center()
            .px(px(if width < 595. { 0. } else { 12. }))
            .child(messages)
            .into_any_element()
    }
}
