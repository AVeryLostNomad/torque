use super::*;
use gpui::component::input::{CompletionProvider, RangeDecoration, RangeDecorationStyle};
use lsp_types::{
    CompletionContext, CompletionResponse, InlineCompletionContext, InlineCompletionItem,
    InlineCompletionResponse,
};
use std::ops::Range;

pub(super) struct Ask {
    range: Range<usize>,
    pub(super) waiting: Option<String>,
    pub(super) error: String,
    pub(super) proposal: Option<Proposal>,
}

pub(super) struct Proposal {
    pub(super) preview: Entity<EditorState>,
    pub(super) replacement: String,
}

pub(super) struct Ghost {
    id: String,
    offset: usize,
    reply: async_channel::Sender<String>,
}

fn nearby(text: &Rope, range: &Range<usize>) -> (String, String) {
    let from = text.ceil_char_boundary(range.start.saturating_sub(6000));
    let to = text.floor_char_boundary((range.end + 1500).min(text.len()));
    (
        text.slice(from..range.start).to_string(),
        text.slice(range.end..to).to_string(),
    )
}

// The toolkit schedules this only after typing settles. It owns the ghost's
// layout, Tab acceptance, undo transaction and dismissal on movement or Esc.
struct Suggestions {
    owner: WeakEntity<Torque>,
    editor: EntityId,
    focus: FocusHandle,
}

impl CompletionProvider for Suggestions {
    fn inline_completion_debounce(&self) -> Duration {
        Duration::from_millis(1150)
    }

    fn inline_completion(
        &self,
        text: &Rope,
        offset: usize,
        _: InlineCompletionContext,
        w: &mut Window,
        cx: &mut App,
    ) -> Task<anyhow::Result<InlineCompletionResponse>> {
        let empty = || Task::ready(Ok(InlineCompletionResponse::Array(vec![])));
        if !self.focus.is_focused(w) {
            return empty();
        }
        let (reply, receive) = async_channel::bounded(1);
        let sent = self.owner.update(cx, |this, cx| {
            if !this.prefs().file_completions
                || this
                    .file_tabs
                    .members
                    .as_ref()
                    .is_some_and(members::Session::pending)
                || this.file_tabs.ask.is_some()
                || this.file_tabs.confirm
                || this.readonly()
            {
                return false;
            }
            let Some(tab) = this.file_tabs.current() else {
                return false;
            };
            if tab.guarded || tab.stale || tab.editor().map(Entity::entity_id) != Some(self.editor)
            {
                return false;
            }
            let (before, after) = nearby(text, &(offset..offset));
            let mut command =
                json!({"op":"completeFile","path":tab.path,"before":before,"after":after});
            let id = this.file_tabs.next_id();
            command["id"] = json!(id);
            this.file_tabs.ghost = Some(Ghost { id, offset, reply });
            this.issue(command, cx);
            true
        });
        if !sent.unwrap_or(false) {
            return empty();
        }
        cx.spawn(async move |_| {
            let insert_text = receive.recv().await.unwrap_or_default();
            let items = if insert_text.is_empty() {
                vec![]
            } else {
                vec![InlineCompletionItem {
                    insert_text,
                    filter_text: None,
                    range: None,
                    command: None,
                    insert_text_format: None,
                }]
            };
            Ok(InlineCompletionResponse::Array(items))
        })
    }

    // The local member menu has its own edit lifecycle, independent of AI.
    fn is_completion_trigger(&self, _: usize, _: &str, _: &mut App) -> bool {
        false
    }
    fn completions(
        &self,
        _: &Rope,
        _: usize,
        _: CompletionContext,
        _: &mut Window,
        _: &mut App,
    ) -> Task<anyhow::Result<CompletionResponse>> {
        Task::ready(Ok(CompletionResponse::Array(vec![])))
    }
}

impl Torque {
    pub(super) fn configure_completions(&self, cx: &mut Context<Self>) {
        let owner = cx.weak_entity();
        let enabled = self.prefs().file_completions && !self.readonly();
        for tab in &self.file_tabs.tabs {
            let Some(editor) = tab.editor() else { continue };
            let provide = enabled && !tab.guarded && !tab.version.is_empty();
            if provide == editor.read(cx).lsp().completion_provider.is_some() {
                continue;
            }
            editor.update(cx, |state, cx| {
                if provide {
                    let provider = Suggestions {
                        owner: owner.clone(),
                        editor: editor.entity_id(),
                        focus: state.focus_handle(cx),
                    };
                    state.lsp_mut().completion_provider = Some(Rc::new(provider));
                } else {
                    state.lsp_mut().completion_provider = None;
                    state.set_selected_range_with_direction(
                        state.selected_range(),
                        state.is_selection_reversed(),
                        cx,
                    );
                }
            });
        }
    }

    pub(super) fn file_cursor_moved(
        &mut self,
        editor: &Entity<EditorState>,
        w: &Window,
        cx: &mut Context<Self>,
    ) {
        if self.file_tabs.current().and_then(Tab::editor) != Some(editor) {
            return;
        }
        let state = editor.read(cx);
        let cursor = state.cursor();
        let left_members = self
            .file_tabs
            .members
            .as_ref()
            .is_some_and(|s| s.left(state, w, cx));
        if self.file_tabs.ghost.as_ref().is_some_and(|ghost| {
            ghost.offset != cursor
                || ghost.reply.is_closed()
                || !state.focus_handle(cx).is_focused(w)
        }) {
            self.cancel_ghost(cx);
        }
        if left_members {
            self.dismiss_members(cx);
            cx.notify();
        }
        if self.file_tabs.cursor != cursor {
            self.file_tabs.cursor = cursor;
            cx.notify();
        }
    }

    pub(super) fn cancel_ghost(&mut self, cx: &mut Context<Self>) {
        if let Some(ghost) = self.file_tabs.ghost.take() {
            self.issue(json!({"op":"completeFile","cancel":true,"id":ghost.id}), cx);
        }
    }

    pub(super) fn cancel_file_assist(&mut self, cx: &mut Context<Self>) {
        self.dismiss_members(cx);
        self.cancel_file_ai(cx);
    }

    pub(super) fn cancel_file_ai(&mut self, cx: &mut Context<Self>) {
        self.cancel_ghost(cx);
        if let Some(ask) = self.file_tabs.ask.take()
            && let Some(id) = ask.waiting
        {
            self.issue(json!({"op":"askFile","cancel":true,"id":id}), cx);
        }
    }

    pub(super) fn start_file_ask(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.file_tabs.current() else {
            return;
        };
        if self.readonly() || tab.version.is_empty() || tab.stale || self.file_tabs.ask.is_some() {
            return;
        }
        if tab.guarded {
            self.notify(
                "AI is off for files that may contain credentials.",
                true,
                cx,
            );
            return;
        }
        let Some(editor) = tab.editor() else { return };
        let range = editor.read(cx).selected_range();
        editor.update(cx, |s, cx| {
            s.close_search(cx);
            s.set_selected_range_with_direction(range.clone(), s.is_selection_reversed(), cx);
        });
        self.dismiss_members(cx);
        self.cancel_ghost(cx);
        self.file_tabs.confirm = false;
        self.file_tabs.ask = Some(Ask {
            range,
            waiting: None,
            error: String::new(),
            proposal: None,
        });
        self.fields.set("fileAsk", "", w, cx);
        self.fields.focus("fileAsk", w, cx);
        cx.notify();
    }

    pub(in crate::app) fn request_file_edit(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let instruction = self.fields.get("fileAsk", cx);
        if instruction.trim().is_empty() {
            self.fields.focus("fileAsk", w, cx);
            return;
        }
        let Some(ask) = self.file_tabs.ask.as_ref() else {
            return;
        };
        if ask.waiting.is_some() || ask.proposal.is_some() {
            return;
        }
        let range = ask.range.clone();
        if range.len() > 12000 {
            self.file_tabs.ask.as_mut().unwrap().error =
                "Select a smaller piece of the file.".into();
            cx.notify();
            return;
        }
        let id = self.file_tabs.next_id();
        let ask = self.file_tabs.ask.as_mut().unwrap();
        ask.waiting = Some(id.clone());
        ask.error.clear();
        cx.notify();
        cx.spawn_in(w, async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(450)).await;
            let _ = this.update(cx, |this, cx| {
                if this.file_tabs.ask.as_ref().and_then(|a| a.waiting.as_ref()) != Some(&id) {return;}
                let Some(tab) = this.file_tabs.current() else {return};
                let Some(editor) = tab.editor() else {return};
                let text = editor.read(cx).text();
                let (before, after) = nearby(text, &range);
                let selection = text.slice(range).to_string();
                let command = json!({"op":"askFile","path":tab.path,"id":id,"instruction":instruction,
                    "before":before,"after":after,"selection":selection});
                this.issue(command, cx);
            });
        }).detach();
    }

    pub(in crate::app) fn file_suggestion(
        &mut self,
        id: &str,
        text: String,
        error: String,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.file_tabs.ghost.as_ref().is_some_and(|g| g.id == id) {
            if let Some(ghost) = self.file_tabs.ghost.take() {
                let _ = ghost.reply.try_send(text);
            }
            return;
        }
        let Some(tab) = self.file_tabs.current() else {
            return;
        };
        let Some(editor) = tab.editor() else { return };
        let language = tab.language;
        let scope = tab.scope.clone();
        let editor = editor.clone();
        let Some(ask) = self.file_tabs.ask.as_mut() else {
            return;
        };
        if ask.waiting.as_deref() != Some(id) {
            return;
        }
        ask.waiting = None;
        if !error.is_empty() {
            ask.error = error;
            return;
        }
        // A separate read-only buffer keeps undo, save and the actual text
        // untouched until Accept. For a deletion tint the original in red.
        let mut contents = editor.read(cx).text().to_string();
        let mut mark = ask.range.clone();
        let color = if text.is_empty() {
            0xff5c7a45
        } else {
            contents.replace_range(mark.clone(), &text);
            mark.end = mark.start + text.len();
            0x8dff3a38
        };
        let preview = cx.new(|cx| buffer(language, contents, w, cx));
        preview.update(cx, |s, cx| {
            s.set_selected_range(mark.start..mark.start, cx);
            let decoration = RangeDecoration::new(mark)
                .with_style(RangeDecorationStyle::Fill)
                .with_color(rgba(color).into());
            s.create_range_decorations_collection(vec![decoration], cx);
            s.set_readonly(true, cx);
        });
        ask.proposal = Some(Proposal {
            preview,
            replacement: text,
        });
        if self.fields.focused("fileAsk", w, cx) {
            w.focus(&scope, cx);
        }
        cx.notify();
    }

    pub(super) fn finish_file_ask(&mut self, accept: bool, w: &mut Window, cx: &mut Context<Self>) {
        if accept
            && let Some(ask) = self.file_tabs.ask.take()
            && let Some(proposal) = ask.proposal
            && let Some(editor) = self.file_tabs.current().and_then(Tab::editor)
        {
            editor.update(cx, |s, cx| {
                s.set_selected_range(ask.range, cx);
                s.replace(proposal.replacement, w, cx);
            });
        }
        self.cancel_file_assist(cx);
        if let Some(editor) = self.file_tabs.current().and_then(Tab::editor) {
            editor.update(cx, |s, cx| s.focus(w, cx));
        }
        cx.notify();
    }

    pub(in crate::app) fn file_escape(&mut self, w: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.popup != Popup::None
            || self.zoom.is_some()
            || self.confirm.is_some()
            || self.changelog.open
        {
            return false;
        }
        let Some(tab) = self.file_tabs.current() else {
            return false;
        };
        if !tab.scope.contains_focused(w, cx) {
            return false;
        }
        if self.file_tabs.ask.is_some() {
            self.finish_file_ask(false, w, cx);
            cx.stop_propagation();
        } else if self.file_tabs.confirm {
            self.file_tabs.confirm = false;
            cx.notify();
            cx.stop_propagation();
        } else if self.file_tabs.members.is_some() {
            self.dismiss_members(cx);
            self.cancel_ghost(cx);
            cx.notify();
            cx.stop_propagation();
        } else {
            self.cancel_ghost(cx);
            // Leave the key to the toolkit's inline completion and Find controls.
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::{Rope, nearby};
    #[test]
    fn file_tabs_context_clips_utf8_without_leaking_the_selection() {
        let text = Rope::from(format!("{}secret{}", "世".repeat(2001), "😀".repeat(400)).as_str());
        let (before, after) = nearby(&text, &(6003..6009));
        assert_eq!(before, "世".repeat(2000));
        assert_eq!(after, "😀".repeat(375));
    }
}
