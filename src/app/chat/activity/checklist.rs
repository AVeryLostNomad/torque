use super::*;

#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Pending,
    InProgress,
    #[serde(alias = "completed")]
    Done,
    Blocked,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Todo {
    content: String,
    status: State,
    active_form: Option<String>,
}

#[derive(serde::Deserialize)]
struct TodoWrite {
    todos: Vec<Todo>,
}

// Keep the common case borrowed: only the latest snapshot needs rows laid out.
enum Source<'a> {
    Lines(&'a str),
    Claude(TodoWrite),
}

pub(super) struct Checklist<'a> {
    source: Source<'a>,
    copy: usize,
}

fn task(line: &str) -> Option<(State, &str)> {
    let (status, text) = line.strip_prefix('[')?.split_once("] ")?;
    let state = match status {
        "pending" => State::Pending,
        "in_progress" => State::InProgress,
        "done" => State::Done,
        "blocked" => State::Blocked,
        _ => return None,
    };
    (!text.trim().is_empty()).then_some((state, text))
}

impl<'a> Checklist<'a> {
    // Accept only whole successful snapshots. A failed or interrupted write
    // must leave the last good list intact and its own tool card visible.
    pub(super) fn read(parts: &'a [Part], index: usize, call: Option<usize>) -> Option<Self> {
        let part = &parts[index];
        if failed(part) {
            return None;
        }
        let name = parts[call.unwrap_or(index)].title.as_deref()?;
        if name == "TodoWrite" {
            // Claude acknowledges the change in prose; the list is in the request.
            let copy = call?;
            let list: TodoWrite = serde_json::from_str(&parts[copy].text).ok()?;
            if list.todos.iter().any(|t| t.content.trim().is_empty()) {
                return None;
            }
            return Some(Self {
                source: Source::Claude(list),
                copy,
            });
        }
        if !matches!(
            (part.kind.as_str(), name),
            ("result", "todo") | ("status", "Checklist")
        ) {
            return None;
        }
        let lines = match part.text.as_str() {
            "No tasks." => "",
            text if !text.is_empty() && text.lines().all(|line| task(line).is_some()) => text,
            _ => return None,
        };
        Some(Self {
            source: Source::Lines(lines),
            copy: index,
        })
    }

    pub(super) fn is_empty(&self) -> bool {
        match &self.source {
            Source::Lines(text) => text.is_empty(),
            Source::Claude(list) => list.todos.is_empty(),
        }
    }

    fn tasks(&self) -> impl Iterator<Item = (State, &str)> {
        let (lines, todos): (&str, &[Todo]) = match &self.source {
            Source::Lines(text) => (text, &[]),
            Source::Claude(list) => ("", &list.todos),
        };
        lines
            .lines()
            .filter_map(task)
            .chain(todos.iter().map(|todo| {
                let active = todo.active_form.as_deref().filter(|s| !s.trim().is_empty());
                let text = if todo.status == State::InProgress {
                    active.unwrap_or(&todo.content)
                } else {
                    &todo.content
                };
                (todo.status, text)
            }))
    }

    pub(super) fn card(
        &self,
        app: &Torque,
        msg: &Message,
        w: &mut Window,
        cx: &mut Context<Torque>,
    ) -> Div {
        // Key the disclosure by turn, not by the index of a changing result.
        let key = format!("checklist-{}", msg.id);
        let expanded = !app.expanded.contains(&key);
        let mut total = 0;
        let mut done = 0;
        let mut blocked = 0;
        let mut pinned = None;
        let mut rows = col().w_full().gap(px(2.)).flex_shrink_0();
        for (state, text) in self.tasks() {
            total += 1;
            match state {
                State::Done => done += 1,
                State::Blocked => blocked += 1,
                State::InProgress if pinned.is_none() && (!expanded || total > 7) => {
                    pinned = Some(text);
                    continue;
                }
                _ => {}
            }
            if expanded {
                rows = rows.child(task_row(state, text, &app.workspace.roots));
            }
        }
        let tone = if done == total {
            MINT
        } else if blocked > 0 {
            AMBER
        } else {
            ACCENT
        };
        let mut summary = format!("{done} of {total} done");
        if blocked > 0 {
            summary.push_str(&format!(" · {blocked} blocked"));
        }
        let header = control(key.clone(), format!("Checklist · {summary}"))
            .aria_expanded(expanded)
            .flex_1()
            .h(px(36.))
            .px(px(9.))
            .child(glyph("list-checks", 16.).text_color(rgb(tone)))
            .child(
                label("Checklist")
                    .font_weight(FontWeight::SEMIBOLD)
                    .min_w_0()
                    .truncate(),
            )
            .child(space())
            .child(dim(summary).text_color(rgb(tone)).flex_shrink_0())
            .child(
                glyph(
                    if expanded {
                        "chevron-up"
                    } else {
                        "chevron-down"
                    },
                    14.,
                )
                .text_color(rgb(MUTED)),
            )
            .on_click(cx.listener({
                let key = key.clone();
                move |app, _, _, cx| {
                    if !app.expanded.remove(&key) {
                        app.expanded.insert(key.clone());
                    }
                    cx.notify()
                }
            }));
        let mut bar = row().w_full().pr(px(5.)).child(header);
        if expanded {
            bar = bar.child(app.message_action(msg, Some(self.copy), false, cx));
            if !app.readonly() {
                bar = bar.child(app.message_action(msg, Some(self.copy), true, cx));
            }
        }
        let mut card = col()
            .w_full()
            .rounded(px(12.))
            .border_1()
            .border_color(rgba((tone << 8) | 0x38))
            .bg(rgba((tone << 8) | 0x06))
            .pb(px(9.))
            .child(bar)
            .child(
                div()
                    .mx(px(11.))
                    .h(px(3.))
                    .rounded_full()
                    .bg(rgba(LINE))
                    .child(
                        div()
                            .h_full()
                            .w(relative(done as f32 / total as f32))
                            .rounded_full()
                            .bg(rgb(MINT)),
                    ),
            );
        // Keep the current task in view even with the disclosure closed or
        // when it could be below the fold of a long, scrollable list.
        if let Some(text) = pinned {
            card = card.child(div().mx(px(6.)).mt(px(6.)).child(task_row(
                State::InProgress,
                text,
                &app.workspace.roots,
            )));
        }
        if expanded {
            card = card.child(
                nested_scroll(col(), format!("rows-{key}"), w, cx)
                    .w_full()
                    .max_h(px(218.))
                    .mt(px(6.))
                    .px(px(6.))
                    .child(rows),
            );
        }
        card
    }
}

fn task_row(state: State, text: &str, roots: &[String]) -> Div {
    let (icon, color, caption) = match state {
        State::Done => ("square-check", MINT, None),
        State::InProgress => ("circle-dot", ACCENT, Some("In progress")),
        State::Blocked => ("circle-alert", AMBER, Some("Blocked")),
        State::Pending => ("square", FAINT, None),
    };
    row()
        .w_full()
        .gap(px(8.))
        .rounded(px(7.))
        .px(px(5.))
        .py(px(4.))
        .when(caption.is_some(), |el| el.bg(rgba((color << 8) | 0x10)))
        .child(glyph(icon, 14.).text_color(rgb(color)).flex_shrink_0())
        .child(
            div()
                .min_w_0()
                .flex_1()
                .text_size(px(13.))
                .line_height(px(19.))
                .text_color(rgb(if state == State::Done { MUTED } else { TEXT }))
                .when(state == State::InProgress, |el| {
                    el.font_weight(FontWeight::MEDIUM).text_color(rgb(FG))
                })
                .child(Code::plain(text, roots).styled()),
        )
        .when_some(caption, |el, caption| {
            el.child(
                dim(caption)
                    .text_size(px(11.))
                    .flex_shrink_0()
                    .text_color(rgb(color)),
            )
        })
}

#[cfg(test)]
mod tests {
    use super::{Part, Row, State, log};

    fn part(kind: &str, id: &str, title: &str, text: &str) -> Part {
        Part {
            kind: kind.into(),
            id: (!id.is_empty()).then(|| id.into()),
            title: Some(title.into()),
            text: text.into(),
            image: None,
        }
    }

    #[test]
    fn only_the_latest_confirmed_snapshot_survives_replay() {
        let parts = [
            part("tool", "1", "todo", "{}"),
            part("result", "1", "todo", "[pending] Read"),
            part("tool", "shell", "Command", "ls"),
            part("tool", "1", "todo", "{}"),
            part("result", "shell", "Command", "[done] unrelated"),
            part(
                "result",
                "1",
                "todo",
                "[done] Read\n[in_progress] Edit\n[blocked] Push\n[pending] Test",
            ),
            part("tool", "1", "todo", "{}"),
            part("result", "1", "Failed · todo", "[done] Wrong"),
            part("tool", "2", "todo", "{}"),
            part("result", "2", "todo", "[done] Wrong\n[truncated]"),
            part("tool", "3", "todo", "{}"),
        ];
        let log = log(&parts);
        let (at, list) = log.checklist.unwrap();
        assert_eq!(at, 5);
        assert_eq!(
            list.tasks().collect::<Vec<_>>(),
            [
                (State::Done, "Read"),
                (State::InProgress, "Edit"),
                (State::Blocked, "Push"),
                (State::Pending, "Test"),
            ]
        );
        for i in [0, 1, 3, 5] {
            assert!(matches!(log.rows.get(&i), Some(Row::Hidden)));
        }
        for (call, result) in [(2, 4), (6, 7), (8, 9)] {
            assert!(matches!(log.rows.get(&call), Some(Row::WithOutput(i)) if *i == result));
        }
        assert!(!log.rows.contains_key(&10));
    }

    #[test]
    fn plan_clear_does_not_resurrect_previous_work_or_swallow_other_notes() {
        let parts = [
            part("status", "", "Checklist", "[in_progress] Edit"),
            part("status", "", "Guidance", "[done] Not a plan"),
            part("status", "", "Checklist", "No tasks."),
        ];
        assert_eq!(log(&parts[..2]).checklist.unwrap().0, 0);
        let log = log(&parts);
        assert!(log.checklist.is_none());
        assert!(!log.rows.contains_key(&1));
        assert!(matches!(log.rows.get(&0), Some(Row::Hidden)));
    }

    #[test]
    fn claude_uses_only_acknowledged_writes_and_current_active_form() {
        let request = r#"{"todos":[
            {"status":"completed","content":"Read","activeForm":"Reading"},
            {"status":"in_progress","content":"Write","activeForm":"Writing"}
        ]}"#;
        let parts = [
            part("tool", "a", "TodoWrite", request),
            part("result", "a", "TodoWrite", "Updated"),
            part("tool", "b", "TodoWrite", r#"{"todos":[]}"#),
            part("result", "b", "Failed", "Denied"),
        ];
        assert!(log(&parts[..1]).checklist.is_none());
        let log = log(&parts);
        let (_, list) = log.checklist.unwrap();
        assert_eq!(list.copy, 0);
        assert_eq!(
            list.tasks().collect::<Vec<_>>(),
            [(State::Done, "Read"), (State::InProgress, "Writing")]
        );
        assert!(matches!(log.rows.get(&2), Some(Row::WithOutput(3))));
    }
}
