use super::*;
mod activity;
mod details;

pub(super) fn rich(id: String, source: &str, stream: bool) -> TextView {
    // Provider-controlled Markdown must not trigger remote image fetches. Images
    // arrive over the authenticated attachment channel, not via arbitrary URLs.
    let content = if source.contains("![") {
        source.replace("![", "[")
    } else {
        source.to_owned()
    };
    TextView::markdown(SharedString::from(id), content)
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
        .line_height(px(24.))
}
pub(super) fn code(id: String, source: &str) -> TextView {
    // Keep literal code (including Markdown image syntax) inside the fence.
    let longest = source.split(|c| c != '`').map(str::len).max().unwrap_or(0);
    let fence = "`".repeat((longest + 1).max(3));
    TextView::markdown(
        SharedString::from(id),
        format!("{fence}\n{source}\n{fence}"),
    )
    .selectable(true)
    .scrollable(false)
    .w_full()
    .text_size(px(12.))
    .line_height(px(18.))
}
impl Torque {
    fn empty_chat(&self, compact: bool, cx: &mut Context<Self>) -> Div {
        let project = self.project().unwrap();
        let mut suggestions = col().max_w(px(450.)).w_full().gap(px(3.)).mt(px(15.));
        for (index,(icon,title,prompt)) in [
            ("map","Explore the codebase","Map the structure of this project. Show me the main entry points and how to run it."),
            ("git-pull-request","Review uncommitted changes","Review my staged and unstaged changes. Focus on correctness and regressions."),
            ("flask-conical","Run project checks","Identify and run the relevant checks for this project, then summarize the results."),
        ].into_iter().enumerate(){
            suggestions=suggestions.child(control(format!("suggestion-{index}"),title).group("suggestion").h(px(38.)).px(px(10.)).gap(px(12.))
                .child(glyph(icon,16.).text_color(rgb(MUTED))).child(label(title).text_size(px(14.))).child(space())
                .child(div().child(glyph("arrow-up-right",14.).text_color(rgb(FAINT))).opacity(0.).group_hover("suggestion",|s|s.opacity(1.)))
                .on_click(cx.listener(move|this,_,w,cx|{
                    this.composer.field.update(cx,|field,cx|{field.insert(prompt,w,cx);field.focus(w,cx)});
                })));
        }
        let title = self
            .thread()
            .filter(|t| t.title != "New conversation")
            .map(|t| t.title.clone())
            .unwrap_or_else(|| "New conversation".into());
        let message = if self.readonly() {
            "You have view access. Ask a project owner to enable editing.".into()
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
                "Working in {} on {}.",
                project.name, self.workspace.hardware.name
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
                            .text_size(px(if compact { 22. } else { 26. }))
                            .line_height(px(34.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(short(&title, 95)),
                    )
                    .child(
                        label(message)
                            .text_color(rgb(MUTED))
                            .text_size(px(14.))
                            .line_height(px(21.)),
                    )
                    .when(!self.readonly(), |e| e.child(suggestions)),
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
            .rounded(px(10.))
            .overflow_hidden()
            .child(
                img(image.source.clone())
                    .size_full()
                    .object_fit(ObjectFit::Contain),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                this.zoom = Some(photo.clone());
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
            .size(px(25.))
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
                    field.insert(excerpt, w, cx);
                    field.focus(w, cx);
                });
                cx.notify()
            }))
    }
    fn message(&self, msg: &Message, width: f32, cx: &mut Context<Self>) -> Div {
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
        let mut bar = row()
            .gap(px(8.))
            .w_full()
            .group("message-tools")
            .child(
                glyph(
                    if user {
                        "circle-user"
                    } else {
                        provider_icon(&msg.provider)
                    },
                    16.,
                )
                .text_color(rgb(if user { MUTED } else { ACCENT })),
            )
            .child(
                label(name)
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(FG))
                    .truncate()
                    .max_w(relative(0.35)),
            );
        if !user && width > 370. {
            if width > 620. && msg.model != "default" {
                bar = bar.child(dim(short(&msg.model, 26)).truncate().min_w_0())
            }
            bar = bar.child(
                row()
                    .gap(px(5.))
                    .child(glyph("monitor", 13.).text_color(rgb(FAINT)))
                    .child(dim(short(&msg.device_name, 18)).min_w_0().truncate()),
            );
        }
        if width > 490. {
            bar = bar.child(
                dim(format_time(msg.at, false))
                    .text_color(rgb(FAINT))
                    .text_size(px(11.)),
            )
        }
        bar = bar.child(space());
        if running {
            bar = bar
                .child(dot(MINT))
                .child(dim("Working").text_color(rgb(MINT)))
        } else {
            let mut actions = row()
                .flex_shrink_0()
                .gap(px(2.))
                .child(self.message_action(msg, None, false, cx));
            if !self.readonly() {
                actions = actions
                    .child(self.message_action(msg, None, true, cx))
                    .child(
                        icon_button(format!("fork-{id}"), "Fork from this message", "git-fork")
                            .size(px(25.))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.issue(json!({"op":"fork","id":fork}), cx)
                            })),
                    );
                if self.thread().is_some_and(|t| t.head != msg.id) {
                    actions = actions.child(icon_button(format!("rewind-{id}"),"Rewind to this message","history").size(px(25.)).on_click(cx.listener(move |this, _, _, cx| {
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
            bar = bar.child(actions);
        }
        let content = col().w_full().gap(px(10.)).flex_shrink_0().child(bar);
        let mut content = self.activities(content, msg, width, cx);
        if running && msg.parts.is_empty() {
            content = content.child(dim(format!(
                "Starting {} on {}…",
                provider_label(&msg.provider),
                msg.device_name
            )));
        }
        if user {
            content = content
                .bg(rgba(0xb29aff0d))
                .border_1()
                .border_color(rgba(0xc1abff1b))
                .rounded(px(14.))
                .px(px(16.))
                .pt(px(9.))
                .pb(px(16.))
        } else {
            content = content.px(px(5.)).pt(px(2.))
        }
        content
    }
    pub(super) fn conversation(&self, width: f32, cx: &mut Context<Self>) -> AnyElement {
        if self.messages.is_empty() {
            return self.empty_chat(width < 565., cx).into_any_element();
        }
        let mut messages = col()
            .w_full()
            .max_w(px(795.))
            .gap(px(23.))
            .flex_shrink_0()
            .pb(px(14.))
            .pt(px(24.));
        for msg in &self.messages {
            messages = messages.child(self.message(msg, width, cx))
        }
        col()
            .id("conversation")
            .track_scroll(&self.chat_scroll)
            .overflow_y_scroll()
            .flex_1()
            .w_full()
            .items_center()
            .px(px(if width < 595. { 17. } else { 35. }))
            .child(messages)
            .into_any_element()
    }
}
