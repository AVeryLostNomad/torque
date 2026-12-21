//! Open checkout files live above the conversation, independently of the tree.
//! The editable buffer and its undo history never contain an unaccepted AI edit.
use super::*;
use gpui::component::input::{
    EditorState, InputEditsEvent, Position, Rope, RopeExt, TabSize, highlight_characters,
};

mod assist;
mod members;
mod surface;

actions!(file_tabs, [SaveFile, AskFile, CloseFile, ShowMembers]);

pub(super) fn install(cx: &mut App) {
    let (save, ask, close) = if cfg!(target_os = "macos") {
        ("cmd-s", "cmd-k", "cmd-w")
    } else {
        ("ctrl-s", "ctrl-k", "ctrl-w")
    };
    let context = Some("FileEditor");
    cx.bind_keys([
        KeyBinding::new(save, SaveFile, context),
        KeyBinding::new(ask, AskFile, context),
        KeyBinding::new(close, CloseFile, context),
        KeyBinding::new("ctrl-space", ShowMembers, context),
    ]);
}

#[derive(Default)]
pub(super) struct FileTabs {
    tabs: Vec<Tab>,
    active: Option<usize>,
    // Keep dirty buffers across project and worktree switches, but never show
    // them or use their base versions in another checkout.
    parked: HashMap<(String, String), Vec<Tab>>,
    leaving: Option<Tab>,
    last_active: usize,
    scroll: ScrollHandle,
    serial: u64,
    cursor: usize,
    confirm: bool,
    ask: Option<assist::Ask>,
    ghost: Option<assist::Ghost>,
    members: Option<members::Session>,
    pub(super) reconnect: bool,
}

struct Tab {
    scope: FocusHandle,
    path: String,
    language: &'static str,
    body: Body,
    version: String,
    crlf: bool,
    guarded: bool,
    stale: bool,
    error: String,
    // Requests are identified independently of the active tab. Opening two
    // files in quick succession can deliver their contents in either order.
    reading: String,
    line: Option<u32>,
    reload: Option<Rope>,
    saving: Option<(String, Rope)>,
}

enum Body {
    Code {
        editor: Entity<EditorState>,
        saved: Rope,
        dirty: bool,
    },
    Image {
        photo: Photo,
        actual: bool,
    },
    Note(String),
}

impl FileTabs {
    fn current(&self) -> Option<&Tab> {
        self.tabs.get(self.active?)
    }

    fn next_id(&mut self) -> String {
        self.serial += 1;
        self.serial.to_string()
    }
}

impl Tab {
    fn editor(&self) -> Option<&Entity<EditorState>> {
        match &self.body {
            Body::Code { editor, .. } => Some(editor),
            _ => None,
        }
    }

    fn dirty(&self) -> bool {
        matches!(self.body, Body::Code { dirty: true, .. })
    }

    fn focus(&mut self, w: &mut Window, cx: &mut App) {
        let Body::Code { editor, .. } = &self.body else {
            return;
        };
        editor.update(cx, |state, cx| {
            if let Some(line) = self.line.take() {
                Self::jump_to_line(state, line, cx);
            }
            state.focus(w, cx);
        });
    }

    fn jump_to_line(state: &mut EditorState, line: u32, cx: &mut Context<EditorState>) {
        let last = state.text().lines_len().saturating_sub(1) as u32;
        let pos = Position::new(line.saturating_sub(1).min(last), 0);
        let offset = state.text().position_to_offset(&pos);
        state.set_selected_range(offset..offset, cx);
    }
}

fn language(path: &str) -> &'static str {
    let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
    match name.as_str() {
        "makefile" | "gnumakefile" => return "make",
        "cmakelists.txt" => return "cmake",
        "cargo.lock" => return "toml",
        _ => {}
    }
    match name.rsplit_once('.').map_or("", |(_, ext)| ext) {
        "ts" | "mts" | "cts" => "typescript",
        "tsx" => "tsx",
        "js" | "jsx" | "mjs" | "cjs" => "javascript",
        "rs" => "rust",
        "py" | "pyi" | "pyw" => "python",
        "md" | "markdown" | "mdx" => "markdown",
        "html" | "htm" | "svg" => "html",
        "css" => "css",
        "json" | "jsonc" | "jsonl" => "json",
        "yaml" | "yml" => "yaml",
        "toml" => "toml",
        "sh" | "bash" | "zsh" | "bashrc" | "zshrc" => "bash",
        "trs" => "Torque Script",
        "diff" | "patch" => "diff",
        "go" => "go",
        "java" => "java",
        "c" | "h" => "c",
        "cc" | "cpp" | "hpp" | "cxx" | "hxx" => "cpp",
        "cmake" => "cmake",
        "mk" => "make",
        "lua" => "lua",
        "gql" | "graphql" => "graphql",
        "proto" => "proto",
        _ => "text",
    }
}

fn indent(language: &str, text: &str) -> TabSize {
    let mut tabs = 0;
    let mut spaces = 0;
    let mut width = usize::MAX;
    for line in text
        .lines()
        .take(500)
        .filter(|line| !line.trim().is_empty())
    {
        if line.starts_with('\t') {
            tabs += 1;
        } else if line.starts_with("  ") {
            spaces += 1;
            width = width.min(line.len() - line.trim_start_matches(' ').len());
        }
    }
    let hard_tabs = tabs > spaces || (tabs + spaces == 0 && matches!(language, "make" | "go"));
    let tab_size = if !hard_tabs && width <= 8 {
        width
    } else if hard_tabs || matches!(language, "rust" | "python" | "java" | "c" | "cpp") {
        4
    } else {
        2
    };
    TabSize {
        tab_size,
        hard_tabs,
    }
}

fn buffer(
    language: &'static str,
    text: String,
    w: &mut Window,
    cx: &mut Context<EditorState>,
) -> EditorState {
    let tabs = indent(language, &text);
    let mut state = EditorState::new(w, cx)
        .language(language)
        .tab_size(tabs)
        .indent_with_tab(true)
        .line_number(true)
        .soft_wrap(matches!(language, "markdown" | "text"))
        .searchable(true)
        .smart_indent(true)
        .auto_close(true)
        .default_value(text);
    state
        .lsp_mut()
        .set_completion_highlighter(Rc::new(highlight_characters));
    state.lsp_mut().completion_menu.max_width = px(420.);
    if language == "Torque Script" {
        let styles = state.create_decorations_collection(script_styles(&state), cx);
        cx.subscribe(&cx.entity(), move |state, _, ev: &InputEvent, cx| {
            if matches!(ev, InputEvent::Change) {
                let styles = styles.clone();
                let updated = script_styles(state);
                App::defer(cx, move |cx| styles.set(updated, cx));
            }
        })
        .detach();
    }
    state
}

fn script_styles(state: &EditorState) -> Vec<gpui::component::input::TextDecoration> {
    syntax::prompt(&state.value())
        .into_iter()
        .map(|(range, style)| gpui::component::input::TextDecoration::new(range, style))
        .collect()
}

impl Torque {
    pub(super) fn file_visible(&self) -> bool {
        self.file_tabs.active.is_some()
    }

    /// `path` is relative to the open checkout. Line numbers from links are one-based.
    pub(super) fn open_file_at(
        &mut self,
        path: String,
        line: Option<u32>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.panel != Panel::Closed && !self.prefs().pinned {
            self.open_panel(Panel::Closed, w, cx);
        }
        if self.dock && !self.prefs().dock_pinned {
            self.toggle_dock(w, cx);
        }
        let index = self.file_tabs.tabs.iter().position(|tab| tab.path == path);
        if let Some(index) = index {
            self.file_tabs.tabs[index].line = line;
            self.select_file(Some(index), w, cx);
            return;
        }
        let index = self.file_tabs.tabs.len();
        self.file_tabs.tabs.push(Tab {
            scope: cx.focus_handle(),
            language: language(&path),
            path,
            line,
            body: Body::Note("Opening…".into()),
            version: String::new(),
            crlf: false,
            guarded: false,
            stale: false,
            reading: String::new(),
            error: String::new(),
            reload: None,
            saving: None,
        });
        self.select_file(Some(index), w, cx);
        self.watch_tabs(cx);
        self.read_tab(index, cx);
    }

    pub(super) fn select_file(
        &mut self,
        index: Option<usize>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.cancel_file_assist(cx);
        self.file_tabs.confirm = false;
        self.file_tabs.active = index;
        if let Some(index) = index {
            self.file_tabs.leaving = None;
            self.file_tabs.last_active = index;
            let tab = &mut self.file_tabs.tabs[index];
            self.files.selected.clone_from(&tab.path);
            self.file_tabs.scroll.scroll_to_item(index);
            if tab.editor().is_some() {
                tab.focus(w, cx);
            } else {
                w.focus(&tab.scope, cx);
            }
        } else {
            self.files.selected.clear();
            self.composer.field.update(cx, |s, cx| s.focus(w, cx));
        }
        cx.notify();
    }

    fn close_file(&mut self, index: usize, discard: bool, w: &mut Window, cx: &mut Context<Self>) {
        if self.file_tabs.tabs[index].saving.is_some() {
            return;
        }
        if self.file_tabs.tabs[index].dirty() && !discard {
            self.select_file(Some(index), w, cx);
            self.file_tabs.confirm = true;
            return;
        }
        let removed = self.file_tabs.tabs.remove(index);
        if self.file_tabs.active == Some(index) {
            let next = self
                .file_tabs
                .tabs
                .len()
                .checked_sub(1)
                .map(|last| index.min(last));
            if next.is_none() {
                self.file_tabs.leaving = Some(removed);
            }
            self.select_file(next, w, cx);
        } else if let Some(active) = &mut self.file_tabs.active
            && *active > index
        {
            *active -= 1;
        }
        self.watch_tabs(cx);
        cx.notify();
    }

    pub(super) fn dirty_checkout(&self) -> bool {
        self.file_tabs
            .tabs
            .iter()
            .any(|tab| tab.dirty() || tab.saving.is_some())
    }

    pub(super) fn dirty_files(&self, project: &str) -> bool {
        let dirty = |tab: &Tab| tab.dirty() || tab.saving.is_some();
        self.workspace.project == project && self.dirty_checkout()
            || self
                .file_tabs
                .parked
                .iter()
                .any(|((id, _), tabs)| id == project && tabs.iter().any(dirty))
    }

    pub(super) fn switch_files(
        &mut self,
        state: &Workspace,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.cancel_file_assist(cx);
        let files = &mut self.file_tabs;
        files.confirm = false;
        files.active = None;
        files.leaving = None;
        if !files.tabs.is_empty() {
            let key = (self.workspace.project.clone(), self.workspace.cwd.clone());
            files.parked.insert(key, std::mem::take(&mut files.tabs));
        }
        files.tabs = files
            .parked
            .remove(&(state.project.clone(), state.cwd.clone()))
            .unwrap_or_default();
    }

    pub(super) fn file_engine_restarted(&mut self, cx: &mut Context<Self>) {
        self.cancel_file_assist(cx);
        self.file_tabs.reconnect = true;
        for tab in self
            .file_tabs
            .tabs
            .iter_mut()
            .chain(self.file_tabs.parked.values_mut().flatten())
        {
            tab.saving = None;
            tab.reload = None;
        }
    }

    pub(super) fn refresh_file_tabs(&mut self, cx: &mut Context<Self>) {
        self.file_tabs.reconnect = false;
        self.watch_tabs(cx);
        if self.workspace.project.is_empty() {
            return;
        }
        self.configure_completions(cx);
        for index in 0..self.file_tabs.tabs.len() {
            if self.file_tabs.tabs[index].saving.is_none() {
                self.read_tab(index, cx);
            }
        }
    }

    fn watch_tabs(&mut self, cx: &mut Context<Self>) {
        let paths: Vec<_> = self.file_tabs.tabs.iter().map(|tab| &tab.path).collect();
        self.issue(json!({"op":"watchFiles","paths":paths}), cx);
    }

    fn read_tab(&mut self, index: usize, cx: &mut Context<Self>) {
        let id = self.file_tabs.next_id();
        let tab = &mut self.file_tabs.tabs[index];
        tab.reading = id;
        let cmd = json!({"op":"file", "path":tab.path, "id":tab.reading});
        self.issue(cmd, cx);
    }

    pub(super) fn file_changed(&mut self, path: &str, version: &str, cx: &mut Context<Self>) {
        let Some(index) = self.file_tabs.tabs.iter().position(|tab| tab.path == path) else {
            return;
        };
        let tab = &mut self.file_tabs.tabs[index];
        if !version.is_empty() && version == tab.version {
            tab.stale = false;
        } else if tab.dirty() || tab.saving.is_some() || version.is_empty() {
            tab.stale = true;
        } else {
            self.read_tab(index, cx);
        }
    }

    pub(super) fn on_file(
        &mut self,
        id: String,
        mut content: Content,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(index) = self
            .file_tabs
            .tabs
            .iter()
            .position(|tab| tab.reading == id && tab.path == content.path)
        else {
            return;
        };
        let active = self.file_tabs.active == Some(index);
        let tab = &mut self.file_tabs.tabs[index];
        tab.reading.clear();
        let explicit = tab.reload.take();
        if !content.error.is_empty() {
            if tab.editor().is_none() {
                tab.body = Body::Note("Cannot open this file".into());
            }
            tab.error = content.error;
            return;
        }
        if !tab.version.is_empty() && content.version == tab.version && explicit.is_none() {
            tab.stale = false;
            return;
        }
        if tab.dirty()
            && !explicit
                .as_ref()
                .is_some_and(|snapshot| tab.editor().unwrap().read(cx).text() == snapshot)
        {
            tab.stale = true;
            return;
        }
        if active {
            self.cancel_file_assist(cx);
        }
        let tab = &mut self.file_tabs.tabs[index];
        tab.error.clear();
        tab.stale = false;
        tab.version = content.version;
        tab.crlf = content.eol == "crlf";
        tab.guarded = content.guarded;
        if content.truncated {
            tab.body = Body::Note(if content.size == 0 {
                "File too large to open".into()
            } else {
                format!(
                    "File too large to open · {:.1} MiB",
                    content.size as f64 / 1048576.
                )
            });
        } else if let Some(photo) = content.image {
            tab.body = Body::Image {
                photo,
                actual: false,
            };
        } else if let Some(text) = content.text.take() {
            // A disk refresh must not steal focus from chat or the terminal.
            let old = tab.editor().map(|e| {
                let state = e.read(cx);
                (
                    state.cursor_position(),
                    state.scroll_offset(),
                    state.focus_handle(cx).is_focused(w),
                )
            });
            let language = tab.language;
            let editor = cx.new(|cx| buffer(language, text, w, cx));
            let saved = editor.read(cx).text().clone();
            // Honor a link even if the user has focused something else during I/O.
            if let Some(line) = tab.line.take() {
                editor.update(cx, |state, cx| Tab::jump_to_line(state, line, cx));
            } else if let Some((mut pos, scroll, _)) = old {
                pos.line = pos.line.min(saved.lines_len().saturating_sub(1) as u32);
                let offset = saved.position_to_offset(&pos);
                editor.update(cx, |s, cx| {
                    s.set_selected_range(offset..offset, cx);
                    s.set_scroll_offset(scroll, cx);
                });
            }
            cx.subscribe_in(
                &editor,
                w,
                move |this, editor, event: &InputEditsEvent, w, cx| {
                    this.edited_file(&editor, event, w, cx);
                },
            )
            .detach();
            cx.observe_in(&editor, w, |this, editor, w, cx| {
                this.file_cursor_moved(&editor, w, cx)
            })
            .detach();
            tab.body = Body::Code {
                editor,
                saved,
                dirty: false,
            };
            if active && old.map_or_else(|| tab.scope.is_focused(w), |(_, _, focused)| focused) {
                tab.focus(w, cx);
            }
            self.configure_completions(cx);
        } else {
            tab.body = Body::Note("Binary file · not editable as text".into());
        }
    }

    fn edited_file(
        &mut self,
        editor: &Entity<EditorState>,
        event: &InputEditsEvent,
        w: &Window,
        cx: &mut Context<Self>,
    ) {
        let Some(index) = self
            .file_tabs
            .tabs
            .iter()
            .position(|t| t.editor() == Some(editor))
        else {
            return;
        };
        let tab = &mut self.file_tabs.tabs[index];
        if let Body::Code { saved, dirty, .. } = &mut tab.body {
            *dirty = editor.read(cx).text() != saved;
        }
        if self.file_tabs.active == Some(index) {
            self.file_tabs.confirm = false;
            self.cancel_file_ai(cx);
            self.suggest_members(Some(event), w, cx);
        }
        cx.notify();
    }

    fn save_file(&mut self, force: bool, cx: &mut Context<Self>) {
        if self.readonly() || self.file_tabs.ask.is_some() {
            return;
        }
        let Some(index) = self.file_tabs.active else {
            return;
        };
        let id = self.file_tabs.next_id();
        let tab = &mut self.file_tabs.tabs[index];
        if tab.version.is_empty() || tab.saving.is_some() || (!tab.dirty() && !force) {
            return;
        }
        let Some(editor) = tab.editor() else { return };
        let rope = editor.read(cx).text().clone();
        let cmd = json!({"op":"saveFile","project":self.workspace.project,"cwd":self.workspace.cwd,
            "id":id,"path":tab.path,"text":rope.to_string(),"base":tab.version,"force":force});
        tab.saving = Some((id, rope));
        tab.reading.clear();
        tab.reload = None;
        tab.error.clear();
        self.file_tabs.confirm = false;
        self.issue(cmd, cx);
    }

    pub(super) fn file_saved(
        &mut self,
        id: &str,
        version: String,
        conflict: bool,
        error: String,
        cx: &mut Context<Self>,
    ) {
        let files = &mut self.file_tabs;
        let Some(tab) = files
            .tabs
            .iter_mut()
            .chain(files.parked.values_mut().flatten())
            .find(|tab| tab.saving.as_ref().is_some_and(|(key, _)| key == id))
        else {
            return;
        };
        let (_, snapshot) = tab.saving.take().unwrap();
        tab.error = error;
        if conflict {
            tab.stale = true;
        } else if tab.error.is_empty()
            && let Body::Code {
                editor,
                saved,
                dirty,
            } = &mut tab.body
        {
            // Typing while the write was in flight belongs to the next save.
            *saved = snapshot;
            *dirty = editor.read(cx).text() != saved;
            tab.version = version;
            tab.stale = false;
            self.issue(json!({"op":"git"}), cx);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{indent, language};

    #[test]
    fn file_tabs_indentation_uses_the_file_before_language_defaults() {
        let style = indent("rust", "fn f() {\n  match x {\n    _ => ()\n  }\n}");
        assert_eq!(style.tab_size, 2);
        assert!(!style.hard_tabs);
        assert!(indent("javascript", "function f() {\n\treturn 1\n}").hard_tabs);
        assert!(indent(language("nested/Makefile"), "all:\n").hard_tabs);
    }

    #[test]
    fn file_tabs_recognize_nonstandard_names_and_module_suffixes() {
        assert_eq!(language("src/index.d.MTS"), "typescript");
        assert_eq!(language("native/CMakeLists.txt"), "cmake");
        assert_eq!(language("a.rs/LICENSE"), "text");
    }
}
