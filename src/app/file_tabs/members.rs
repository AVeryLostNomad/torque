use super::*;
use gpui::component::input::Enter;
use lsp_types::{CompletionItem, CompletionTextEdit, TextEdit};
use std::ops::Range;

// One lookup per dot. Edits inside the member name filter the result locally,
// even when the user has typed ahead of the worker's first response.
pub(super) struct Session {
    id: String,
    editor: EntityId,
    start: usize,
    cursor: usize,
    document_len: usize,
    items: Option<Vec<CompletionItem>>,
}

pub(super) fn family(tab: &Tab) -> Option<&str> {
    match tab.language {
        "typescript" | "tsx" | "javascript" => Some("typescript"),
        "c" | "cpp" => Some("cpp"),
        "python" | "rust" | "go" | "java" | "lua" => Some(tab.language),
        "text" => match tab.path.rsplit_once('.')?.1 {
            ext @ ("cs" | "swift" | "rb" | "zig" | "dart" | "kt" | "php") => Some(ext),
            "ex" | "exs" => Some("elixir"),
            _ => None,
        },
        _ => None,
    }
}

fn identifier(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '$' | '\u{200c}' | '\u{200d}')
}

/// Byte range of the whole member, not just its prefix. Replacing an existing
/// name mid-token must not duplicate the portion to the right of the caret.
fn member_range(text: &Rope, cursor: usize) -> Option<Range<usize>> {
    let mut left = text.chars_at(cursor).reversed().peekable();
    let mut start = cursor;
    while let Some(c) = left.next_if(|c| identifier(*c)) {
        start -= c.len_utf8();
    }
    if left.next()? != '.' || text.char_at(start) == Some('.') {
        return None;
    }
    left.next_if_eq(&'?');
    let receiver = left.next()?;
    if receiver.is_ascii_digit() {
        if !left
            .take_while(|c| identifier(*c))
            .any(|c| !c.is_ascii_digit())
        {
            return None;
        }
    } else if !identifier(receiver) && !matches!(receiver, ')' | ']' | '}' | '\'' | '"' | '`') {
        return None;
    }
    let suffix: usize = text
        .chars_at(cursor)
        .take_while(|c| identifier(*c))
        .map(char::len_utf8)
        .sum();
    Some(start..cursor + suffix)
}

fn item(member: FileMember) -> CompletionItem {
    let mut detail = member.detail.unwrap_or(member.kind);
    let width = 44usize.saturating_sub(member.label.chars().count()).max(12);
    if let Some((cut, _)) = detail.char_indices().nth(width) {
        detail.truncate(cut);
        detail.push('…');
    }
    CompletionItem {
        label: member.label,
        detail: Some(detail),
        ..Default::default()
    }
}

fn filtered(
    items: &[CompletionItem],
    prefix: &str,
    replace: Option<lsp_types::Range>,
) -> Vec<CompletionItem> {
    let mut matches = Vec::new();
    for item in items {
        let rank = if prefix.is_empty() || item.label.starts_with(prefix) {
            0
        } else {
            let hits = highlight_characters(prefix, item);
            let Some(first) = hits.first() else { continue };
            if first.start == 0 && hits.len() == 1 {
                1
            } else if hits.len() == 1 {
                2
            } else {
                3
            }
        };
        matches.push((rank, item));
    }
    matches.sort_unstable_by_key(|&(rank, item)| (rank, item.label.starts_with('_'), &item.label));
    matches
        .into_iter()
        .map(|(_, item)| {
            let mut result = item.clone();
            if let Some(range) = replace {
                result.text_edit = Some(CompletionTextEdit::Edit(TextEdit::new(
                    range,
                    item.label.clone(),
                )));
            }
            result
        })
        .collect()
}

impl Session {
    pub(super) fn pending(&self) -> bool {
        self.items.is_none()
    }

    pub(super) fn left(&self, state: &EditorState, w: &Window, cx: &App) -> bool {
        // Edits notify observers as well as emitting InputEditsEvent. Leave
        // changes to the document to that event; cancel on plain navigation.
        !state.focus_handle(cx).is_focused(w)
            || !state.selected_range().is_empty()
            || (state.text().len() == self.document_len && state.cursor() != self.cursor)
    }

    fn present(&self, editor: &Entity<EditorState>, range: Range<usize>, cx: &mut App) -> bool {
        let Some(items) = &self.items else {
            return true;
        };
        let text = editor.read(cx).text();
        let prefix = text.slice(self.start..self.cursor).to_string();
        if items.is_empty()
            || (self.cursor == range.end && items.iter().any(|item| item.label == prefix))
        {
            return false;
        }
        let replace = (range.end > self.cursor).then(|| {
            lsp_types::Range::new(
                text.offset_to_position(self.start),
                text.offset_to_position(range.end),
            )
        });
        let matches = filtered(items, &prefix, replace);
        editor.update(cx, |s, cx| {
            s.present_completion_items(self.start, prefix, matches, cx)
        });
        true
    }
}

impl Torque {
    pub(super) fn dismiss_members(&mut self, cx: &mut App) {
        if let Some(session) = self.file_tabs.members.take()
            && let Some(editor) = self.file_tabs.current().and_then(Tab::editor)
            && session.editor == editor.entity_id()
            && editor.read(cx).completion_menu_state().open
        {
            editor.update(cx, |s, cx| s.dismiss_completion_overlay(cx));
        }
    }

    pub(super) fn accept_member(&self, w: &mut Window, cx: &mut App) -> bool {
        let Some(editor) = self.file_tabs.current().and_then(Tab::editor) else {
            return false;
        };
        let state = editor.read(cx);
        if !state.completion_menu_state().open || !state.focus_handle(cx).is_focused(w) {
            return false;
        }
        editor.update(cx, |s, cx| {
            s.route_overlay_action(
                Box::new(Enter {
                    secondary: false,
                    shift: false,
                }),
                w,
                cx,
            )
        })
    }

    pub(super) fn suggest_members(
        &mut self,
        change: Option<&InputEditsEvent>,
        w: &Window,
        cx: &mut Context<Self>,
    ) {
        let old = self.file_tabs.members.take();
        let Some(tab) = self.file_tabs.current() else {
            return;
        };
        let Some(editor) = tab.editor() else { return };
        let state = editor.read(cx);
        let text = state.text();
        let cursor = state.cursor();
        let edit = match change.map(InputEditsEvent::edits) {
            Some([(edit, updated)])
                if edit.new_end_byte == cursor || updated.len() != text.len() =>
            {
                // Multiple keystrokes can arrive before the first notification.
                // Keep the dot trigger, but filter just once at the live cursor.
                if (old.is_none() || edit.new_end_byte != cursor)
                    && !updated
                        .slice(edit.start_byte..edit.new_end_byte)
                        .chars()
                        .any(|c| c == '.')
                {
                    self.file_tabs.members = old;
                    return;
                }
                Some(edit)
            }
            Some(_) => return,
            None => None, // Ctrl-Space
        };
        let Some(language) = family(tab) else { return };
        if tab.version.is_empty()
            || self.readonly()
            || self.file_tabs.ask.is_some()
            || self.file_tabs.confirm
            || state.is_composing()
            || !state.selected_range().is_empty()
            || !state.focus_handle(cx).is_focused(w)
            || text.len() > 1 << 20
        {
            return;
        }
        let Some(range) = member_range(text, cursor) else {
            return;
        };
        if edit.is_some_and(|edit| edit.new_end_byte < range.start) {
            return; // A queued dot belongs to an earlier segment in the chain.
        }
        if let Some(edit) = edit
            && edit.start_byte >= range.start
        {
            if let Some(mut session) = old
                && session.editor == editor.entity_id()
                && session.start == range.start
            {
                session.cursor = cursor;
                session.document_len = text.len();
                if session.present(editor, range, cx) {
                    self.file_tabs.members = Some(session);
                }
            }
            return;
        }
        let mut budget = 2 << 20;
        let mut others = Vec::new();
        for other in &self.file_tabs.tabs {
            if others.len() == 32 {
                break;
            }
            if other.path == tab.path || family(other) != Some(language) || other.guarded {
                continue;
            }
            let Some(buffer) = other.editor() else {
                continue;
            };
            let source = buffer.read(cx).text();
            if source.len() > budget || source.len() > 1 << 20 {
                continue;
            }
            budget -= source.len();
            let mut file = json!({"path":other.path});
            file["text"] = Value::String(source.to_string());
            others.push(file);
        }
        let mut command = json!({"op":"fileMembers", "project":self.workspace.project,"cwd":self.workspace.cwd,
            "path":tab.path, "offset":text.offset_to_offset_utf16(range.start)});
        command["text"] = Value::String(text.to_string());
        command["others"] = Value::Array(others);
        let editor = editor.entity_id();
        let document_len = text.len();
        let id = self.file_tabs.next_id();
        command["id"] = json!(id);
        self.file_tabs.members = Some(Session {
            id,
            editor,
            start: range.start,
            cursor,
            document_len,
            items: None,
        });
        self.cancel_ghost(cx);
        self.issue(command, cx);
        cx.notify();
    }

    pub(in crate::app) fn file_members(
        &mut self,
        id: &str,
        items: Vec<FileMember>,
        w: &Window,
        cx: &mut Context<Self>,
    ) {
        let Some(mut session) = self.file_tabs.members.take_if(|s| s.id == id) else {
            return;
        };
        cx.notify();
        let Some(editor) = self.file_tabs.current().and_then(Tab::editor) else {
            return;
        };
        let state = editor.read(cx);
        if session.editor != editor.entity_id()
            || session.cursor != state.cursor()
            || session.left(state, w, cx)
            || session.document_len != state.text().len()
            || self.readonly()
            || self.popup != Popup::None
        {
            return;
        }
        let Some(range) = member_range(state.text(), session.cursor) else {
            return;
        };
        if range.start != session.start {
            return;
        }
        session.items = Some(items.into_iter().map(item).collect());
        if session.present(editor, range, cx) {
            self.file_tabs.members = Some(session);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{CompletionItem, Rope, filtered, member_range};

    #[test]
    fn dots_in_chains_replace_only_the_current_member() {
        for before in [
            "camera.",
            "camera?.",
            "camera2.",
            "scene.camera.position.",
            "cameras[0].",
            "getCamera().",
            "東京.レンズ.",
        ] {
            let code = Rope::from(format!("{before}zoom()").as_str());
            assert_eq!(
                member_range(&code, before.len() + 2),
                Some(before.len()..before.len() + 4)
            );
        }
        for invalid in [".", "1.", "camera..", "a + .", "camera. ", "camera"] {
            assert_eq!(member_range(&Rope::from(invalid), invalid.len()), None);
        }
    }

    #[test]
    fn completion_prefers_the_prefix_but_accepts_abbreviations() {
        let list: Vec<_> = ["dispose", "position", "focus", "updateProjectionMatrix"]
            .into_iter()
            .map(|name| CompletionItem {
                label: name.into(),
                ..Default::default()
            })
            .collect();
        let names = |prefix| {
            filtered(&list, prefix, None)
                .into_iter()
                .map(|i| i.label)
                .collect::<Vec<_>>()
        };
        assert_eq!(names("pos"), ["position", "dispose"]);
        assert_eq!(names("uPM"), ["updateProjectionMatrix"]);
    }
}
