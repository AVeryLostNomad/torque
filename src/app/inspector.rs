use super::{chat::code, *};
use gpui::component::{
    Sizable as _,
    diff::{DiffFile, DiffParseOptions, DiffState},
    input::Input,
    tooltip::Tooltip,
};

mod environment;
mod files;
mod source;

const MODIFIED: u32 = 0xe2c08d;
const ADDED: u32 = 0x81b88b;
const DELETED: u32 = 0xc74e39;
const RENAMED: u32 = 0x73c991;
const UNTRACKED: u32 = 0x73c991;

/// The lazily loaded project tree. Directories are fetched one level at a
/// time, so a GitHub project can be browsed before it is checked out.
#[derive(Default)]
pub(super) struct Files {
    pub dirs: HashMap<String, Vec<FileEntry>>,
    pub expanded: HashSet<String>,
    pub loading: HashSet<String>,
    pub matches: Option<Vec<FileEntry>>,
    pub open: Option<Content>,
    pub selected: String,
    /// The filter text the engine was last asked about; '' while unfiltered.
    query: String,
    /// `open` outlives this flag so the preview can slide back out.
    previewing: bool,
    scroll: ScrollHandle,
}
pub(super) struct DiffView {
    path: String,
    commit: String,
    title: String,
    text: String,
    /// Shown instead of the viewer: an empty patch, or one that does not parse.
    note: Option<SharedString>,
    state: Entity<DiffState>,
}
#[derive(Default)]
pub(super) struct GitView {
    pub data: Option<Git>,
    pub diff: Option<DiffView>,
    pub collapsed: HashSet<&'static str>,
    /// `diff` outlives this flag so the viewer can slide back out.
    viewing: bool,
    scroll: ScrollHandle,
}
#[derive(Default)]
pub(super) struct Vault {
    pub data: Environment,
    pub editing: Option<String>,
    pub adding: bool,
    pub revealed: bool,
    pub selected: HashSet<String>,
    pub diff: Option<(String, Vec<Difference>)>,
    pub stale: bool,
    /// `diff` outlives this flag so a comparison can fold back up.
    comparing: bool,
    history: bool,
}

/// The letter and tint Git gives a path, shared by the tree and source control.
#[derive(Clone, Copy)]
struct Mark {
    letter: &'static str,
    color: u32,
}
impl Mark {
    fn new(status: &str) -> Option<Self> {
        let (letter, color) = match status {
            "M" | "T" => ("M", MODIFIED),
            "A" => ("A", ADDED),
            "D" => ("D", DELETED),
            "R" | "C" => ("R", RENAMED),
            "?" => ("U", UNTRACKED),
            "U" => ("!", DELETED),
            _ => return None,
        };
        Some(Self { letter, color })
    }
    /// What the working copy shows for a path: its unstaged state wins.
    fn of(change: &Change) -> Option<Self> {
        Self::new(&change.work).or_else(|| Self::new(&change.index))
    }
    fn badge(self) -> Div {
        row()
            .w(px(12.))
            .flex_shrink_0()
            .justify_center()
            .font_family(MONO)
            .font_weight(FontWeight::BOLD)
            .text_size(px(10.))
            .text_color(rgb(self.color))
            .child(self.letter)
    }
}

impl Torque {
    /// Called when the conversation or its checkout changes: nothing cached
    /// about the previous working copy may leak into the next one.
    pub(super) fn reset_checkout(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.fields.set("envKey", "", window, cx);
        self.fields.set("envValue", "", window, cx);
        self.fields.set("fileFilter", "", window, cx);
        self.git = GitView::default();
        self.files = Files::default();
        self.vault = Vault::default();
    }
    /// A diff or a file needs more room than the lists that lead to it.
    pub(super) fn reading(&self) -> bool {
        match self.panel {
            Panel::Source => self.git.viewing,
            Panel::Files => self.files.previewing,
            _ => false,
        }
    }
    /// Esc leaves a diff or file preview before it closes the panel.
    pub(super) fn step_back(&mut self) -> bool {
        match self.panel {
            Panel::Source if self.git.viewing => self.git.viewing = false,
            Panel::Files if self.files.previewing => self.files.previewing = false,
            _ => return false,
        }
        true
    }
    /// Requests the data a panel shows. Safe to call for any panel.
    pub(super) fn load_panel(&mut self, panel: Panel, _: &mut Window, cx: &mut Context<Self>) {
        if self.project().is_none() {
            return;
        }
        match panel {
            Panel::Files => {
                self.issue(json!({"op":"files","path":""}), cx);
                let open = self.files.expanded.iter().cloned().collect::<Vec<_>>();
                for path in open {
                    self.issue(json!({"op":"files","path":path}), cx);
                }
                if self.git.data.is_none() {
                    self.issue(json!({"op":"git"}), cx);
                }
            }
            Panel::Source => self.issue(json!({"op":"git"}), cx),
            Panel::Environment => {
                self.issue(json!({"op":"environment","file":self.vault.data.file}), cx)
            }
            _ => {}
        }
    }
    /// The header's refresh: everything the panel is showing right now.
    fn reload(&mut self, panel: Panel, window: &mut Window, cx: &mut Context<Self>) {
        match panel {
            Panel::Boards => self.issue(json!({"op":"boards"}), cx),
            Panel::People => self.issue(json!({"op":"members"}), cx),
            Panel::Files => {
                if self.git.data.is_some() {
                    self.issue(json!({"op":"git"}), cx);
                }
                if self.files.previewing
                    && let Some(path) = self.files.open.as_ref().map(|c| c.path.clone())
                {
                    self.issue(json!({"op":"file","path":path}), cx);
                }
                self.load_panel(panel, window, cx);
            }
            Panel::Source => {
                if self.git.viewing
                    && let Some(diff) = &self.git.diff
                {
                    let command = json!({"op":"diff","path":diff.path,"commit":diff.commit});
                    self.issue(command, cx);
                }
                self.load_panel(panel, window, cx);
            }
            _ => self.load_panel(panel, window, cx),
        }
    }
    pub(super) fn on_files(
        &mut self,
        path: String,
        query: String,
        entries: Vec<FileEntry>,
        _: &mut Context<Self>,
    ) {
        if query.is_empty() {
            self.files.loading.remove(&path);
            self.files.dirs.insert(path, entries);
        } else if query.trim().eq_ignore_ascii_case(&self.files.query) {
            // Answers to superseded queries arrive late; only the current one counts.
            self.files.matches = Some(entries);
        }
    }
    pub(super) fn on_file(&mut self, content: Content, _: &mut Context<Self>) {
        self.files.selected = content.path.clone();
        self.files.open = Some(content);
        self.files.previewing = true;
    }
    pub(super) fn on_diff(
        &mut self,
        path: String,
        commit: String,
        title: String,
        text: String,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let parsed = if text.trim().is_empty() {
            Ok(vec![])
        } else {
            // The engine may cut a very large patch at a size limit.
            DiffFile::parse_with(&text, DiffParseOptions::new().truncated_hunks(true))
        };
        let (files, note) = match parsed {
            Ok(files) if files.is_empty() => (files, Some(SharedString::new_static("No changes"))),
            Ok(files) => (files, None),
            Err(error) => (
                vec![],
                Some(
                    format!("This patch cannot be displayed ({error}). Copy it to read it.").into(),
                ),
            ),
        };
        // One viewer state serves every diff, so the chosen layout sticks.
        let state = match self.git.diff.take() {
            Some(previous) => {
                previous
                    .state
                    .update(cx, |state, cx| state.set_files(files, cx));
                previous.state
            }
            None => cx.new(|cx| DiffState::new(files, cx)),
        };
        self.git.diff = Some(DiffView {
            path,
            commit,
            title,
            text,
            note,
            state,
        });
        self.git.viewing = true;
    }
    pub(super) fn on_environment(
        &mut self,
        data: Environment,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.fields.set("envKey", "", window, cx);
        self.fields.set("envValue", "", window, cx);
        let same = self.vault.data.file == data.file;
        self.vault = Vault {
            selected: data.private_keys.iter().cloned().collect(),
            revealed: self.vault.revealed && same,
            history: self.vault.history && same,
            data,
            ..Default::default()
        };
    }
    pub(super) fn on_environment_diff(
        &mut self,
        id: String,
        changes: Vec<Difference>,
        _: &mut Context<Self>,
    ) {
        self.vault.diff = Some((id, changes));
        self.vault.comparing = true;
    }
    pub(super) fn on_environment_changed(&mut self, file: String, _: &mut Context<Self>) {
        if file == self.vault.data.file {
            self.vault.stale = true;
        }
    }
    pub(super) fn filter_files(&mut self, cx: &mut Context<Self>) {
        let query = self.fields.get("fileFilter", cx).trim().to_owned();
        if query.is_empty() {
            self.files.matches = None;
            self.files.query.clear();
            cx.notify();
        } else {
            self.issue(json!({"op":"files","path":"","query":query}), cx);
            self.files.query = query;
        }
    }
    pub(super) fn commit_changes(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let message = self.fields.get("commit", cx);
        if message.trim().is_empty() {
            self.notify("Enter a commit message.", true, cx);
            return;
        }
        self.fields.set("commit", "", window, cx);
        self.issue(json!({"op":"commit","message":message}), cx);
    }
    pub(super) fn save_env_row(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let key = self
            .vault
            .editing
            .clone()
            .unwrap_or_else(|| self.fields.get("envKey", cx).trim().to_owned());
        if key.is_empty() {
            self.fields.focus("envKey", window, cx);
            return;
        }
        let value = self.fields.get("envValue", cx);
        self.vault.editing = None;
        self.vault.adding = false;
        self.issue(
            json!({"op":"setEnv","file":self.vault.data.file,"key":key,"value":value}),
            cx,
        );
    }
    pub(super) fn inspector(&self, width: f32, w: &mut Window, cx: &mut Context<Self>) -> Div {
        let panel = self.shown_panel;
        let mut bar = row()
            .h(px(TOP))
            .flex_shrink_0()
            .pl(px(16.))
            .pr(px(10.))
            .gap(px(10.))
            .child(glyph(panel.icon(), 16.).text_color(rgb(ACCENT)))
            .child(heading(panel.title()))
            .child(space());
        let reloadable = match panel {
            Panel::Files | Panel::Source | Panel::Environment => true,
            Panel::Boards => self.project().is_some_and(|p| p.repo.is_some()),
            Panel::People => self.workspace.connected,
            _ => false,
        };
        if reloadable {
            bar = bar.child(
                icon_button("reload-inspector", "Refresh", "refresh-cw")
                    .on_click(cx.listener(move |this, _, w, cx| this.reload(panel, w, cx))),
            );
        }
        let pinned = self.prefs().pinned;
        bar = bar.child(
            icon_button(
                "pin-panel",
                if pinned {
                    "Unpin: panels slide over the conversation"
                } else {
                    "Pin: keep panels open beside the conversation"
                },
                if pinned { "pin-off" } else { "pin" },
            )
            .when(pinned, |el| picked(el).text_color(rgb(ACCENT)))
            .on_click(cx.listener(|this, _, _, cx| {
                this.update_prefs(|prefs| prefs.pinned = !prefs.pinned, cx)
            })),
        );
        bar = bar.child(
            icon_button("close-panel", "Close panel · Esc", "x")
                .on_click(cx.listener(|this, _, w, cx| this.open_panel(Panel::Closed, w, cx))),
        );
        let child = match panel {
            Panel::Files => self.file_panel(width, w, cx),
            Panel::Source => self.git_panel(w, cx),
            Panel::Settings => self.settings(w, cx),
            Panel::People => self.people_panel(cx),
            Panel::Preview => self.preview_panel(width, w, cx),
            Panel::Boards => self.board_panel(cx),
            Panel::Environment => self.env_panel(w, cx),
            Panel::Closed => div().into_any_element(),
        };
        pane()
            .w(px(width))
            .flex_shrink_0()
            .h_full()
            .rounded(px(28.))
            .overflow_hidden()
            .child(bar)
            .child(rule())
            .child(child)
    }
    pub(super) fn checkout_prompt(&self, cx: &mut Context<Self>) -> Div {
        let loading = self.busy("checkout");
        col()
            .gap(px(9.))
            .flex_shrink_0()
            .child(dim(
                "Browsing on GitHub. Check out the project here to work on its files.",
            ))
            .child(
                row()
                    .gap(px(6.))
                    .flex_wrap()
                    .child(
                        primary(
                            "checkout",
                            if loading {
                                "Checking out…"
                            } else {
                                "Check out"
                            },
                            "download",
                        )
                        .when(!loading, |e| {
                            e.on_click(cx.listener(|this, _, _, cx| {
                                this.issue(json!({"op":"checkout"}), cx)
                            }))
                        }),
                    )
                    .child(
                        button("link", "Link folder", "folder-open").on_click(
                            cx.listener(|this, _, w, cx| this.choose_path("link", w, cx)),
                        ),
                    ),
            )
    }
}
pub(super) fn panel_scroll(id: &'static str) -> Stateful<Div> {
    col()
        .id(id)
        .flex_1()
        .w_full()
        .overflow_y_scroll()
        .p(px(16.))
        .pb(px(30.))
        .gap(px(12.))
}
/// One of two stacked views trading places: it drifts `shift` px sideways as it fades.
fn layer(shift: f32, opacity: f32) -> Div {
    col()
        .absolute()
        .top_0()
        .bottom_0()
        .left(px(shift))
        .right(px(-shift))
        .opacity(opacity)
}
/// A compact round action for dense rows and hover clusters.
fn mini(id: impl Into<SharedString>, name: impl Into<SharedString>, icon: &'static str) -> Control {
    icon_button(id, name, icon).size(px(24.))
}
/// Uppercase caption that folds the rows under it: chevron, title, count.
fn fold_header(id: &'static str, title: &'static str, count: usize, folded: bool) -> Control {
    control(id, title)
        .flex_1()
        .h(px(28.))
        .px(px(5.))
        .gap(px(6.))
        .rounded(px(8.))
        .text_size(px(11.))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(rgb(MUTED))
        .child(
            glyph(
                if folded {
                    "chevron-right"
                } else {
                    "chevron-down"
                },
                12.,
            )
            .text_color(rgb(FAINT)),
        )
        .child(title.to_uppercase())
        .child(
            div()
                .font_family(MONO)
                .font_weight(FontWeight::NORMAL)
                .text_size(px(10.))
                .text_color(rgb(FAINT))
                .child(count.to_string()),
        )
}
/// `chip` for labels only known at run time; the caller adds the content.
fn pill(id: impl Into<SharedString>, name: impl Into<SharedString>, selected: bool) -> Control {
    control(id, name)
        .px(px(11.))
        .h(px(28.))
        .rounded_full()
        .aria_selected(selected)
        .when(selected, |el| picked(el).text_color(rgb(ACCENT)))
}
/// The pill well an inspector input sits in.
fn well() -> Div {
    row()
        .h(px(32.))
        .pl(px(5.))
        .pr(px(4.))
        .gap(px(6.))
        .rounded_full()
        .bg(rgba(WELL))
        .border_1()
        .border_color(rgba(LINE))
}
/// An input stripped of its own chrome, for use inside a `well`.
fn plain(input: Input) -> Div {
    div().flex_1().min_w_0().child(
        input
            .small()
            .appearance(false)
            .bordered(false)
            .text_size(px(12.5)),
    )
}
fn disabled<E: Styled>(el: E) -> E {
    el.opacity(0.5).cursor_default()
}
fn more(hidden: usize) -> Div {
    dim(format!("…and {hidden} more"))
        .text_color(rgb(FAINT))
        .px(px(8.))
        .py(px(5.))
}
/// `dir/name` → (`dir`, `name`); a bare name has no directory.
fn split_path(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}
fn file_icon(name: &str) -> &'static str {
    if name.starts_with(".env") {
        return "file-key";
    }
    let extension = name.rsplit_once('.').map_or("", |(_, extension)| extension);
    let is = |known: &[&str]| known.iter().any(|e| extension.eq_ignore_ascii_case(e));
    if is(&[
        "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "tiff", "avif",
    ]) {
        "file-image"
    } else if is(&["json", "jsonc", "json5"]) {
        "braces"
    } else if is(&["md", "mdx", "txt", "rst", "log"]) {
        "file-text"
    } else if is(&["toml", "yaml", "yml", "ini", "conf", "cfg", "xml", "plist"]) {
        "file-cog"
    } else if is(&["sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "trs"]) {
        "file-terminal"
    } else if is(&["zip", "tar", "gz", "tgz", "xz", "7z", "rar"]) {
        "file-archive"
    } else if is(&["lock"]) {
        "file-lock"
    } else if is(&[
        "rs", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rb", "java", "kt", "swift", "c",
        "h", "cc", "cpp", "hpp", "cs", "php", "lua", "zig", "html", "css", "scss", "vue", "svelte",
        "sql", "wgsl", "glsl",
    ]) {
        "file-code"
    } else {
        "file"
    }
}
