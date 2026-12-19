use super::*;

pub(super) struct Checklist<'a> {
    text: &'a str,
    done: usize,
    total: usize,
    blocked: usize,
    current: Option<&'a str>,
}

fn task(line: &str) -> Option<(&str, &str)> {
    let (status, text) = line.strip_prefix('[')?.split_once("] ")?;
    matches!(status, "pending" | "in_progress" | "done" | "blocked").then_some((status, text))
}

pub(super) fn checklist(text: &str) -> Option<Checklist<'_>> {
    let mut list = Checklist {
        text,
        done: 0,
        total: 0,
        blocked: 0,
        current: None,
    };
    for (status, item) in text.lines().filter_map(task) {
        list.total += 1;
        match status {
            "done" => list.done += 1,
            "blocked" => list.blocked += 1,
            "in_progress" if list.current.is_none() => list.current = Some(item),
            _ => {}
        }
    }
    (list.total != 0).then_some(list)
}

impl Checklist<'_> {
    pub(super) fn summary(&self) -> String {
        let mut summary = format!("{} of {} done", self.done, self.total);
        if self.blocked > 0 {
            summary.push_str(&format!(" · {} blocked", self.blocked));
        }
        if let Some(item) = self.current {
            summary.push_str(" · ");
            summary.push_str(item);
        }
        summary
    }

    pub(super) fn progress(&self) -> Div {
        div()
            .mx(px(11.))
            .mb(px(9.))
            .h(px(3.))
            .rounded_full()
            .bg(rgba(LINE))
            .child(
                div()
                    .h_full()
                    .w(relative(self.done as f32 / self.total as f32))
                    .rounded_full()
                    .bg(rgb(MINT)),
            )
    }

    pub(super) fn rows(&self) -> Div {
        let mut rows = col().gap(px(6.)).px(px(2.));
        for line in self.text.lines() {
            let Some((state, text)) = task(line) else {
                rows = rows.child(label(line.to_owned()).pl(px(22.)));
                continue;
            };
            let (icon, color) = match state {
                "done" => ("square-check", MINT),
                "in_progress" => ("circle-dot", ACCENT),
                "blocked" => ("circle-alert", AMBER),
                _ => ("square", FAINT),
            };
            rows = rows.child(
                row()
                    .items_start()
                    .gap(px(8.))
                    .child(glyph(icon, 14.).text_color(rgb(color)))
                    .child(
                        label(text.to_owned())
                            .flex_1()
                            .min_w_0()
                            .when(state == "done", |el| el.text_color(rgb(MUTED)))
                            .when(state == "blocked" || state == "in_progress", |el| {
                                el.text_color(rgb(color))
                            }),
                    ),
            );
        }
        rows
    }
}

fn json_code(id: String, value: Option<&Value>, raw: &str) -> AnyElement {
    let pretty = value.and_then(|v| serde_json::to_string_pretty(v).ok());
    code(id, pretty.as_deref().unwrap_or(raw)).into_any_element()
}

pub(super) fn request(name: &str, key: &str, value: Option<&Value>, raw: &str) -> AnyElement {
    if let Some(args) = value
        && let Some(body) = edit(name, args)
    {
        return scroll_code(format!("edit-{key}"), body);
    }
    json_code(format!("input-{key}"), value, raw)
}

pub(super) fn output(name: &str, key: &str, text: &str) -> AnyElement {
    if text.is_empty() {
        return dim("No output").into_any_element();
    }
    if name == "git_diff"
        || text.starts_with("diff --git ")
        || (text.starts_with("--- ") && text.contains("\n+++ "))
    {
        return scroll_code(format!("diff-{key}"), diff(text));
    }
    let value = if text.trim_start().starts_with(['{', '[']) {
        serde_json::from_str::<Value>(text).ok()
    } else {
        None
    };
    // ACP can return the before/after blocks as a single structured result.
    if let Some(args) = &value
        && let Some(path) = args.get("path").and_then(Value::as_str)
        && let Some(before) = args.get("before").and_then(Value::as_str)
        && let Some(after) = args.get("after").and_then(Value::as_str)
    {
        return scroll_code(
            format!("diff-{key}"),
            replacement(col().child(lines(path, ACCENT)), before, after),
        );
    }
    json_code(format!("code-{key}"), value.as_ref(), text)
}

fn scroll_code(id: String, content: Div) -> AnyElement {
    row()
        .id(SharedString::from(id))
        .w_full()
        .overflow_x_scroll()
        .items_start()
        .child(content.flex_shrink_0().min_w_full())
        .into_any_element()
}

fn lines(text: &str, color: u32) -> Div {
    let bg = match color {
        MINT => 0x68dda514,
        RED => 0xff839314,
        ACCENT => 0xad90ff18,
        _ => 0,
    };
    label(text.to_owned())
        .font_family(MONO)
        .text_size(px(12.))
        .line_height(px(18.))
        .whitespace_nowrap()
        .flex_shrink_0()
        .px(px(6.))
        .text_color(rgb(color))
        .bg(rgba(bg))
}

fn block(mut body: Div, text: &str, color: u32) -> Div {
    if !text.is_empty() {
        let sign = if color == RED { "- " } else { "+ " };
        let mut content = String::with_capacity(text.len() + sign.len());
        for line in text.lines() {
            if !content.is_empty() {
                content.push('\n');
            }
            content.push_str(sign);
            content.push_str(line);
        }
        body = body.child(lines(&content, color));
    }
    body
}

fn replacement(body: Div, before: &str, after: &str) -> Div {
    block(block(body, before, RED), after, MINT)
}

// Only show removed text when it was actually supplied. An anchored edit
// describes a line range, not the previous contents of the file.
fn edit(name: &str, args: &Value) -> Option<Div> {
    if !matches!(name, "write" | "edit") {
        return None;
    }
    let path = args.get("path")?.as_str()?;
    let mut body = col().child(lines(path, ACCENT));
    if let Some(revision) = args.get("ifMatch").and_then(Value::as_str) {
        body = body.child(lines(&format!("Revision {revision}"), MUTED));
    }
    if name == "write" {
        return Some(body.child(lines(args.get("content")?.as_str()?, TEXT)));
    }
    for change in args.get("edits")?.as_array()? {
        if let Some(old) = change.get("oldText").and_then(Value::as_str) {
            body = replacement(body, old, change.get("newText")?.as_str()?);
        } else {
            let start = change.get("start")?.as_str()?;
            let op = change
                .get("op")
                .and_then(Value::as_str)
                .unwrap_or("replace");
            let range = if let Some(end) = change.get("end").and_then(Value::as_str) {
                format!("{op} {start} → {end}")
            } else {
                format!("{op} {start}")
            };
            body = body.child(lines(&range, if op == "delete" { RED } else { ACCENT }));
            if op != "delete" {
                body = block(body, change.get("text")?.as_str()?, MINT);
            }
        }
    }
    Some(body)
}

// Reuse a single text element for adjacent lines with the same treatment.
fn diff(text: &str) -> Div {
    let mut body = col();
    let mut start = 0;
    let mut end = 0;
    let mut color = TEXT;
    let mut hunk = false;
    for line in text.split_inclusive('\n') {
        let next = if line.starts_with("@@") {
            hunk = true;
            ACCENT
        } else if line.starts_with("diff --git ")
            || line.starts_with("staged:")
            || line.starts_with("unstaged:")
        {
            hunk = false;
            ACCENT
        } else if hunk && line.starts_with('+') {
            MINT
        } else if hunk && line.starts_with('-') {
            RED
        } else if hunk {
            TEXT
        } else {
            MUTED
        };
        if color != next {
            if start != end {
                body = body.child(lines(&text[start..end - 1], color));
            }
            start = end;
            color = next;
        }
        end += line.len();
    }
    body.child(lines(
        text[start..].strip_suffix('\n').unwrap_or(&text[start..]),
        color,
    ))
}
