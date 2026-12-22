use super::*;
use syntax::{Code, unroot};

mod checklist;
use checklist::Checklist;

enum Row {
    WithOutput(usize),
    Hidden,
}

struct Log<'a> {
    rows: HashMap<usize, Row>,
    checklist: Option<(usize, Checklist<'a>)>,
}

fn failed(part: &Part) -> bool {
    part.title
        .as_deref()
        .is_some_and(|t| t == "Failed" || t.starts_with("Failed · "))
}

// Rebuild from the turn's parts, in completion order. IDs are local to a
// call batch: consume each match immediately, and never guess a pairing.
fn log(parts: &[Part]) -> Log<'_> {
    let mut pending = HashMap::new();
    let mut rows = HashMap::new();
    let mut checklist = None;
    for (i, part) in parts.iter().enumerate() {
        let id = part.id.as_deref().filter(|id| !id.is_empty());
        let call = match part.kind.as_str() {
            "tool" => {
                if let Some(id) = id {
                    pending.insert(id, i);
                }
                continue;
            }
            "result" if part.image.is_none() => id.and_then(|id| pending.remove(id)),
            "status" if part.title.as_deref() == Some("Checklist") && part.image.is_none() => None,
            _ => continue,
        };
        if let Some(list) = Checklist::read(parts, i, call) {
            rows.insert(i, Row::Hidden);
            if let Some(c) = call {
                rows.insert(c, Row::Hidden);
            }
            checklist = (!list.is_empty()).then_some((i, list));
        } else if let Some(c) = call {
            rows.insert(c, Row::WithOutput(i));
            rows.insert(i, Row::Hidden);
        }
    }
    Log { rows, checklist }
}

fn note(icon: &'static str, color: u32, title: &'static str, text: Option<AnyElement>) -> Div {
    row()
        .w_full()
        .items_start()
        .gap(px(8.))
        .rounded(px(9.))
        .px(px(11.))
        .py(px(9.))
        .bg(rgba((color << 8) | 0x10))
        .child(glyph(icon, 15.).text_color(rgb(color)))
        .child(
            col()
                .flex_1()
                .gap(px(3.))
                .child(
                    label(title)
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(color)),
                )
                .children(text),
        )
}

fn status(part: &Part, mut body: impl FnMut(&str) -> Option<AnyElement>) -> Div {
    let text = part.text.as_str();
    let (icon, color) = match part.title.as_deref() {
        Some("Advisor") => return note("lightbulb", ACCENT, "Advisor", body(text)),
        Some("Guidance") => {
            return note(
                "corner-down-right",
                MINT,
                "Guidance",
                body(text.strip_prefix("User guidance: ").unwrap_or(text)),
            );
        }
        Some("Usage") => ("chart-no-axes-column", FAINT),
        Some("Context") => ("gauge", MUTED),
        _ if text.starts_with("Committed ") => ("git-commit-horizontal", MINT),
        _ if text.starts_with("Changes were not committed")
            || text.ends_with("were not carried over.") =>
        {
            ("triangle-alert", AMBER)
        }
        Some("Torque compact") => ("fold-vertical", MINT),
        _ if text.starts_with("Condensed ") || text.starts_with("Provider context limit") => {
            ("fold-vertical", ACCENT)
        }
        _ if text.starts_with("Task ") && text.ends_with(" failed.")
            || text.starts_with("Tool shutdown failed:") =>
        {
            ("circle-alert", RED)
        }
        _ if text.starts_with("Task ") && text.ends_with(" returned.") => ("circle-check", MINT),
        _ if text.starts_with("Task ") || text.starts_with("Delegated to ") => ("git-fork", ACCENT),
        _ if text.starts_with("Rule triggered:")
            || text.starts_with("Action budget reached")
            || text.starts_with("Denied:") =>
        {
            ("triangle-alert", AMBER)
        }
        _ => ("route", MUTED),
    };
    row()
        .w_full()
        .items_start()
        .gap(px(7.))
        .child(glyph(icon, 14.).text_color(rgb(color)))
        .child(
            div()
                .text_size(px(12.))
                .text_color(rgb(MUTED))
                .children(body(text))
                .flex_1()
                .min_w_0()
                .when(matches!(color, RED | AMBER), |el| el.text_color(rgb(color))),
        )
}

/// The one line a collapsed tool row says about its input, with the working
/// root already replaced, and whether that line is a shell command.
fn summary(name: &str, input: Option<&Value>, fallback: &str, roots: &[String]) -> (String, bool) {
    let call = details::shell(name, input, fallback);
    let field = input.and_then(|args| {
        [
            "command",
            "source",
            "question",
            "pattern",
            "query",
            "path",
            "file",
            "file_path",
            "url",
            "device",
            "action",
            "id",
            "code",
            "value",
        ]
        .into_iter()
        .find_map(|k| args.get(k)?.as_str())
    });
    let line = call
        .as_ref()
        .map(|call| call.command.as_str())
        .or(field)
        .unwrap_or(fallback)
        .trim_start()
        .lines()
        .next()
        .unwrap_or_default();
    if matches!(line, "{}" | "{" | "[") {
        (String::new(), false)
    } else {
        // Shortened after the root is, or a long path would use the line up.
        (short(&unroot(line, roots).text, 110), call.is_some())
    }
}

impl Torque {
    pub(super) fn activities(
        &self,
        mut content: Div,
        msg: &Message,
        width: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let Log { rows, checklist } = log(&msg.parts);
        let running = msg.state == "running";
        let mut cancelled = msg.state == "cancelled";
        let mut failed = msg.state == "failed";
        for (index, part) in msg.parts.iter().enumerate() {
            // Follow the live tail, then leave the checklist at its last
            // update in history, before the answer or a later error.
            if !running
                && let Some((at, list)) = &checklist
                && *at == index
            {
                content = content.child(list.card(self, msg, w, cx));
            }
            let pair = match rows.get(&index) {
                Some(Row::Hidden) => continue,
                Some(Row::WithOutput(i)) => Some(*i),
                None => None,
            };
            let key = format!("part-{}-{index}", msg.id);
            if let Some(photo) = &part.image {
                content = content.child(self.image_tile(
                    key,
                    photo,
                    (width - 108.).clamp(120., 610.),
                    370.,
                    cx,
                ));
                continue;
            }
            let mut note_text = |text: &str| {
                (!text.is_empty()).then(|| {
                    let code = Code::plain(text, &self.workspace.roots);
                    div()
                        .line_height(px(20.))
                        .child(self.linked_code(format!("note-{key}"), code, false, cx))
                        .into_any_element()
                })
            };
            content = match part.kind.as_str() {
                "text" => {
                    // Prose renders as Markdown; Torque Script becomes a block to run.
                    for (n, segment) in blocks::segments(&part.text).into_iter().enumerate() {
                        content = match segment {
                            blocks::Segment::Prose(text) => {
                                // A new checkout may resolve the very same message differently.
                                let id = format!(
                                    "part-{}-{index}-{n}:{}",
                                    self.message_key(msg),
                                    self.workspace.cwd
                                );
                                let writing = running && index + 1 == msg.parts.len();
                                content.child(self.linked_message(id, text, writing, w, cx))
                            }
                            blocks::Segment::Script { source, closed } => {
                                let id = format!("{key}-{n}");
                                content.child(self.exec_block(id, source, closed, w, cx))
                            }
                        };
                    }
                    content
                }
                "status" if cancelled && index + 1 == msg.parts.len() && part.title.is_none() => {
                    cancelled = false;
                    let reason = match part.text.as_str() {
                        "Stopped." | "Cancelled." => "",
                        reason => reason,
                    };
                    content.child(note("circle-stop", AMBER, "Cancelled", note_text(reason)))
                }
                "status" if part.title.as_deref() == Some("Handoff") => {
                    content.child(self.handoff_status(key, part, cx))
                }
                "status" => content.child(status(part, note_text)),
                "image" => content.child(note("circle-alert", AMBER, "Image unavailable", None)),
                "error" => {
                    failed = false;
                    content.child(note("circle-alert", RED, "Error", note_text(&part.text)))
                }
                _ => content.child(self.tool_card(key, msg, index, pair, w, cx)),
            };
        }
        if running && let Some((_, list)) = checklist {
            content = content.child(list.card(self, msg, w, cx));
        }
        if cancelled {
            content = content.child(note("circle-stop", AMBER, "Cancelled", None));
        }
        if failed {
            content = content.child(note("circle-alert", RED, "Turn failed", None));
        }
        content
    }

    fn handoff_status(&self, key: String, part: &Part, cx: &mut Context<Self>) -> Div {
        let line = row()
            .w_full()
            .gap(px(6.))
            .text_size(px(12.))
            .text_color(rgb(MUTED))
            .child(glyph("route", 14.));
        // Resolve both names in this viewer's catalog. The shared log carries
        // no private title, and a rename is reflected here too.
        let Some((project, thread)) = part.id.as_deref().and_then(|id| id.split_once(':')) else {
            return line.child(part.text.clone());
        };
        let Some(p) = self.projects.iter().find(|p| p.id == project) else {
            return line.child(part.text.clone());
        };
        let title = if thread.is_empty() {
            "New conversation"
        } else {
            self.chats(project)
                .iter()
                .find(|t| t.id == thread)
                .map_or("Source conversation", |t| t.title.as_str())
        };
        let name = format!("{} · {title}", p.title());
        let (project, thread) = (project.to_owned(), thread.to_owned());
        line.child(div().flex_shrink_0().child("Changes inserted by"))
            .child(
                control(format!("handoff-{key}"), format!("Open {name}"))
                    .min_w_0()
                    .h(px(23.))
                    .px(px(4.))
                    .gap(px(4.))
                    .text_size(px(12.))
                    .text_color(rgb(CYAN))
                    .child(div().truncate().min_w_0().child(name))
                    .child(glyph("arrow-up-right", 12.).flex_shrink_0())
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.issue(json!({"op":"open","project":project,"id":thread}), cx)
                    })),
            )
    }

    fn tool_card(
        &self,
        key: String,
        msg: &Message,
        index: usize,
        pair: Option<usize>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let part = &msg.parts[index];
        let result = if part.kind == "result" {
            Some(index)
        } else {
            pair
        };
        let output = result.map(|i| &msg.parts[i]);
        let failed = output.is_some_and(failed);
        let name =
            part.title
                .as_deref()
                .filter(|t| !t.is_empty())
                .unwrap_or(if part.kind == "result" {
                    "Output"
                } else {
                    "Tool"
                });
        let name = name.strip_prefix("Failed · ").unwrap_or(name);
        let expanded = self.expanded.contains(&key);
        let input = (part.kind == "tool" && part.text.trim_start().starts_with('{'))
            .then(|| serde_json::from_str::<Value>(&part.text).ok())
            .flatten();
        let title = match name {
            "todo" => "Checklist",
            "git_diff" => "Git diff",
            "torque_preview" => "Preview",
            "torque_inspect" => "Inspect preview",
            "torque_delegate" => "Delegate",
            _ => name,
        };
        let (icon, color, state) = if failed {
            ("circle-alert", RED, "Failed")
        } else if output.is_some() {
            ("circle-check", MINT, "")
        } else {
            match msg.state.as_str() {
                "running" => ("circle-dashed", ACCENT, "Running"),
                "cancelled" => ("circle-stop", AMBER, "Stopped"),
                "failed" => ("circle-alert", RED, "Interrupted"),
                _ => ("square-terminal", MUTED, ""),
            }
        };
        let roots = &self.workspace.roots;
        let (preview, command) = summary(name, input.as_ref(), &part.text, roots);
        // `%ROOT%` is in the line by now, so no roots are needed to colour it.
        let line = if command {
            Code::shell(&preview, &[])
        } else {
            Code::plain(&preview, &[])
        };
        let click = key.clone();
        let header = control(key.clone(), format!("{title} {preview} {state}"))
            .w_full()
            .h(px(36.))
            .px(px(10.))
            .gap(px(8.))
            .aria_expanded(expanded)
            .child(glyph(icon, 14.).text_color(rgb(color)))
            .child(
                label(short(title, 48))
                    .font_weight(FontWeight::MEDIUM)
                    .truncate()
                    .min_w_0()
                    .max_w(relative(0.5)),
            )
            .child(
                div()
                    .font_family(MONO)
                    .text_size(px(11.))
                    .line_height(px(19.))
                    .text_color(rgb(MUTED))
                    .truncate()
                    .min_w_0()
                    .flex_1()
                    .child(self.linked_code(format!("summary-{key}"), line, true, cx)),
            )
            .when(!state.is_empty() && state != title, |el| {
                el.child(dim(state).text_color(rgb(color)).flex_shrink_0())
            })
            .child(
                glyph(
                    if expanded {
                        "chevron-up"
                    } else {
                        "chevron-down"
                    },
                    14.,
                )
                .text_color(rgb(FAINT)),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                if !this.expanded.remove(&click) {
                    this.expanded.insert(click.clone());
                }
                cx.notify()
            }));
        let mut card = col()
            .w_full()
            .rounded(px(10.))
            .border_1()
            .border_color(rgba(LINE))
            .bg(rgba(0xffffff04))
            .child(header);
        if expanded {
            if part.kind == "tool" && !part.text.is_empty() {
                card = card.child(self.tool_section(
                    msg,
                    index,
                    "Input",
                    details::request(self, name, &key, input.as_ref(), &part.text, cx),
                    w,
                    cx,
                ));
            }
            if let Some(i) = result {
                let text = &msg.parts[i].text;
                let body = details::output(self, name, &key, text, cx);
                card = card.child(self.tool_section(
                    msg,
                    i,
                    if failed { "Error" } else { "Output" },
                    body,
                    w,
                    cx,
                ));
            }
        } else if failed && let Some(p) = output {
            card = card.child(
                div()
                    .text_size(px(12.))
                    .line_height(px(19.))
                    .px(px(11.))
                    .pb(px(9.))
                    .text_color(rgb(RED))
                    .child(self.linked_code(
                        format!("failed-{key}"),
                        Code::plain(&short(&unroot(&p.text, roots).text, 165), &[]),
                        true,
                        cx,
                    )),
            );
        }
        card
    }

    fn tool_section(
        &self,
        msg: &Message,
        index: usize,
        heading: &'static str,
        body: AnyElement,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let mut bar = row()
            .w_full()
            .pl(px(10.))
            .pr(px(5.))
            .py(px(3.))
            .gap(px(2.))
            .child(
                dim(heading)
                    .font_weight(FontWeight::MEDIUM)
                    .when(heading == "Error", |el| el.text_color(rgb(RED))),
            )
            .child(space());
        if !msg.parts[index].text.is_empty() {
            bar = bar.child(self.message_action(msg, Some(index), false, cx));
            if !self.readonly() {
                bar = bar.child(self.message_action(msg, Some(index), true, cx));
            }
        }
        col().w_full().child(rule()).child(bar).child(
            nested_scroll(col(), format!("out-part-{}-{index}", msg.id), w, cx)
                .w_full()
                .max_h(px(330.))
                .px(px(9.))
                .pb(px(9.))
                .child(col().w_full().flex_shrink_0().child(body)),
        )
    }
}
