mod boards;
mod caret;
mod changelog;
mod chat;
mod chrome;
mod composer;
mod editor;
mod fields;
mod file_tabs;
mod fuzzy;
mod history;
mod image_viewer;
mod inspector;
mod links;
mod notifications;
mod preview;
mod project_menu;
mod projects;
mod runnables;
mod send;
mod settings;
mod syntax;
mod terminal;
mod usage;

use crate::{
    NewConversation, OpenProject, Preferences, SearchProjects, Terminal, ToggleRail,
    bridge::Bridge, model::*, style::*,
};
use editor::{AtomKind, Document, EditorEvent, RichEditor};
use fields::Fields;
use gpui::{
    component::{
        input::{InputEvent, Textarea, TextareaState},
        text::TextView,
    },
    prelude::FluentBuilder as _,
    *,
};
use inspector::{Files, GitView, Vault};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    cell::Cell,
    collections::{HashMap, HashSet, VecDeque},
    rc::Rc,
    time::Duration,
};

#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum Panel {
    #[default]
    Closed,
    History,
    Files,
    Source,
    Boards,
    Preview,
    Environment,
    People,
    Settings,
}
impl Panel {
    fn title(self) -> &'static str {
        match self {
            Self::History => "History",
            Self::Files => "Files",
            Self::Source => "Source control",
            Self::Boards => "GitHub Projects",
            Self::Preview => "Live preview",
            Self::Environment => "Environment",
            Self::People => "Project access",
            Self::Settings => "Settings",
            Self::Closed => "",
        }
    }
    fn icon(self) -> &'static str {
        match self {
            Self::History => "clock",
            Self::Files => "files",
            Self::Source => "git-branch",
            Self::Boards => "columns-3",
            Self::Preview => "monitor-play",
            Self::Environment => "key-round",
            Self::People => "users",
            Self::Settings => "settings",
            Self::Closed => "x",
        }
    }
    /// Wide panels show a canvas; the rest are lists.
    fn wide(self) -> bool {
        matches!(self, Self::Preview | Self::Boards)
    }
}
#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum Popup {
    #[default]
    None,
    Device,
    Model,
    Mention,
    Context,
    // Sidebar menus. `Torque::menu` names the project or group they act on.
    Sort,
    Add,
    Project,
    Group,
    // Header switchers.
    Projects,
    Chats,
    // Where an Executable Block or the terminal runs. `Torque::menu` names the block.
    Runner,
    // What the open checkout can run, under the top bar's Run button.
    Runnables,
    // The signed-in accounts, over the sidebar's account row.
    Accounts,
    // The composer's effort slider.
    Effort,
}
impl Popup {
    fn composer(self) -> bool {
        matches!(
            self,
            Self::Device | Self::Model | Self::Mention | Self::Context
        )
    }
}
/// Sidebar arrangement, stored on this device and restored on launch.
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
struct Prefs {
    sort: String,
    collapsed: Vec<String>,
    folded: Vec<String>,
    colors: HashMap<String, String>,
    /// Starred models, as `provider:model`.
    favorites: Vec<String>,
    /// The sidebar shows only project tiles.
    slim: bool,
    /// Closing the window quits instead of leaving Torque in the tray.
    quit_on_close: bool,
    /// A local reminder, not a billing setting.
    openrouter_refill_cents: Option<u32>,
    /// The version whose changes this device was last told about.
    seen_version: String,
    terminal_height: f32,
    /// Tool panels stay open beside the conversation instead of sliding over it.
    pinned: bool,
    /// The same for the terminal under the conversation.
    dock_pinned: bool,
    /// Inline suggestions send nearby source to the assist model only after opting in.
    file_completions: bool,
    /// Models a turn was sent with on this device, newest first, as `provider:model`.
    recent_models: Vec<String>,
    /// Provider sections folded shut in the model menu, by section key.
    folded_models: Vec<String>,
    folded_context: Vec<String>,
    /// The effort level chosen for a model, by `provider:model`. Absent: its default.
    efforts: HashMap<String, String>,
    /// Models whose turns run on their faster service tier, as `provider:model`.
    fast: Vec<String>,
}
struct Confirmation {
    title: String,
    detail: String,
    button: String,
    command: Value,
}
#[derive(Default)]
struct BoardView {
    data: BoardData,
    selected: Option<String>,
    moving: Option<String>,
    automating: bool,
    loaded: bool,
}
#[derive(Default)]
struct PreviewView {
    frames: preview::Frames,
    label: String,
    device: String,
    targets: Vec<Target>,
    mode: &'static str,
    detail: String,
    region: Option<(Point<Pixels>, Point<Pixels>)>,
    bounds: std::rc::Rc<std::cell::Cell<Bounds<Pixels>>>,
}
#[derive(Default)]
struct Account {
    members: Vec<Member>,
    role: usize,
    also_github: bool,
    login_code: Option<(String, String)>,
    tab: usize,
    /// The list of integrations that can still be added is open.
    adding: bool,
    /// The integration whose fields are being filled in.
    setup: Option<String>,
    /// The native CLI whose binary and profile are being edited.
    harness: Option<String>,
    /// The model role being assigned.
    routing: Option<String>,
    /// The list of models for names and suggestions is open.
    assisting: bool,
    /// This device's models, kept here while the composer lists another device's.
    catalog: HashMap<String, Vec<ModelRow>>,
    /// The sign-in options are shown to add a second account.
    joining: bool,
}
#[derive(Default)]
struct Console {
    jobs: Vec<Job>,
    tab: TerminalTab,
    run_scroll: ScrollHandle,
    script_id: String,
    /// Commands run from the prompt, oldest first, and the one recalled with ↑.
    history: Vec<String>,
    recall: Option<usize>,
    /// Where the prompt runs; empty for this device.
    device: String,
    /// The prompt's next change comes from recalling history, not from typing.
    recalled: bool,
    /// Completions, the model's sentence and "Draft a command" for the prompt.
    assist: terminal::Assist,
    saving: bool,
    resizing: bool,
    scroll: ScrollHandle,
}
/// What an Executable Block in a message has been told to do.
#[derive(Default)]
struct Block {
    device: String,
    job: String,
}
#[derive(Default)]
struct Draft {
    document: Document,
    pictures: HashMap<String, Photo>,
}
struct Composer {
    field: Entity<RichEditor>,
    drafts: HashMap<String, Draft>,
    pictures: HashMap<String, Photo>,
    next: u64,
    provider: String,
    model: String,
    // Every harness's models on `catalog_device`, loaded once and kept warm.
    catalog: HashMap<String, Vec<ModelRow>>,
    catalog_device: String,
    context: composer::ContextMenu,
    device: String,
    choice: usize,
    submitted: Option<send::Submission>,
    flight: Option<send::Flight>,
    // Keep the optimistic rows' presentation keys when history gives them real IDs.
    sent_keys: HashMap<String, String>,
    // The composer and its chips in window coordinates, for anchoring
    // the model and effort menus and recognizing presses on their buttons.
    spots: Rc<Cell<[Bounds<Pixels>; 5]>>,
    // Counts effort changes: each one replays the chip's pop.
    effort_changes: u64,
    // The effort slider's thumb is being dragged.
    effort_drag: bool,
}
pub struct Torque {
    bridge: Option<Bridge>,
    worker: u32,
    fatal: Option<String>,
    focus: FocusHandle,
    fields: Fields,
    workspace: Workspace,
    projects: Vec<Project>,
    threads: HashMap<String, Vec<Thread>>,
    messages: Vec<Message>,
    backups: Vec<Backup>,
    history_preview: Option<(String, Vec<Message>)>,
    ready: bool,
    prefs: Option<Prefs>,
    // The terminal under the conversation.
    dock: bool,
    dock_height: f32,
    // Where the conversation column starts, so a click in it can close a drawer.
    edge: f32,
    // The pointer is over the account row, or over the menu it opens.
    over_account: (bool, bool),
    release: Option<Release>,
    // The release whose banner was dismissed.
    skipped: String,
    blocks: HashMap<String, Block>,
    // Where the header's breadcrumbs sit, so their menus open under them.
    crumbs: Rc<Cell<(f32, f32)>>,
    // The switcher being shown or fading out, and its highlighted row.
    shown_switch: Popup,
    pick: usize,
    // Outlives `release` so the banner can fold away.
    last_release: Option<Release>,
    changelog: changelog::Changelog,
    // Read by the window's close handler, which outlives any borrow of this view.
    stay: Rc<Cell<bool>>,
    caret: Rc<caret::Caret>,
    more: HashSet<String>,
    menu: String,
    project_menu: project_menu::ProjectMenu,
    panel: Panel,
    // The last panel and composer menu stay drawn while they animate out.
    shown_panel: Panel,
    shown_popup: Popup,
    panel_width: f32,
    last_notice: Option<(bool, String)>,
    popup: Popup,
    files: Files,
    file_tabs: file_tabs::FileTabs,
    links: links::Links,
    git: GitView,
    vault: Vault,
    board: BoardView,
    preview: PreviewView,
    account: Account,
    console: Console,
    runnables: runnables::Runnables,
    composer: Composer,
    usage: usage::Meter,
    chat_scroll: ScrollHandle,
    expanded: HashSet<String>,
    confirm: Option<Confirmation>,
    setup: Option<projects::Setup>,
    resume_sync: Option<String>,
    approvals: VecDeque<Approval>,
    zoom: Option<image_viewer::Viewer>,
    pending: HashMap<u64, String>,
    sequence: u64,
    notice: Option<(bool, String)>,
    notice_id: u64,
}

impl Torque {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut fatal = None;
        let bridge = match Bridge::open() {
            Ok((bridge, events)) => {
                cx.spawn_in(window, async move |this, cx| {
                    while let Ok(event) = events.recv().await {
                        if cx
                            .update(|window, cx| {
                                this.update(cx, |this, cx| {
                                    this.receive(event, window, cx);
                                    for _ in 0..24 {
                                        let Ok(more) = events.try_recv() else { break };
                                        this.receive(more, window, cx)
                                    }
                                })
                            })
                            .is_err()
                        {
                            break;
                        }
                    }
                })
                .detach();
                Some(bridge)
            }
            Err(e) => {
                fatal = Some(format!("{e:#}"));
                None
            }
        };
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        let fields = Fields::new(window, cx);
        file_tabs::install(cx);
        let composer = Composer::new(window, cx);
        // The tray keeps the UI warm. The worker doesn't depend on it.
        let stay = Rc::new(Cell::new(crate::tray::available()));
        let keep = stay.clone();
        window.on_window_should_close(cx, move |window, cx| {
            if keep.get() {
                crate::tray::hide(window, cx);
            }
            !keep.get()
        });
        cx.observe_window_activation(window, |this, window, _| this.report_focus(window))
            .detach();
        Self {
            bridge,
            worker: 0,
            fatal,
            focus,
            fields,
            composer,
            workspace: Workspace::default(),
            projects: vec![],
            threads: HashMap::new(),
            messages: vec![],
            backups: vec![],
            history_preview: None,
            ready: false,
            prefs: None,
            dock: false,
            dock_height: 0.,
            edge: 0.,
            over_account: (false, false),
            release: None,
            skipped: String::new(),
            blocks: HashMap::new(),
            crumbs: Rc::new(Cell::new((0., 0.))),
            shown_switch: Popup::None,
            pick: 0,
            last_release: None,
            changelog: Default::default(),
            stay,
            caret: Rc::default(),
            more: HashSet::new(),
            menu: String::new(),
            project_menu: Default::default(),
            panel: Panel::Closed,
            shown_panel: Panel::Closed,
            shown_popup: Popup::None,
            panel_width: 0.,
            last_notice: None,
            popup: Popup::None,
            files: Files::default(),
            file_tabs: Default::default(),
            links: Default::default(),
            git: GitView::default(),
            vault: Vault::default(),
            board: BoardView::default(),
            preview: PreviewView::default(),
            account: Account::default(),
            console: Console::default(),
            runnables: Default::default(),
            usage: usage::Meter::default(),
            chat_scroll: ScrollHandle::new(),
            expanded: HashSet::new(),
            confirm: None,
            setup: None,
            resume_sync: None,
            approvals: VecDeque::new(),
            zoom: None,
            pending: HashMap::new(),
            sequence: 0,
            notice: None,
            notice_id: 0,
        }
    }
    fn project(&self) -> Option<&Project> {
        self.projects
            .iter()
            .find(|p| p.id == self.workspace.project)
    }
    fn readonly(&self) -> bool {
        self.project().is_some_and(|p| p.role == "viewer")
    }
    fn chats(&self, project: &str) -> &[Thread] {
        self.threads.get(project).map_or(&[], Vec::as_slice)
    }
    fn thread(&self) -> Option<&Thread> {
        self.chats(&self.workspace.project)
            .iter()
            .find(|t| t.id == self.workspace.thread)
    }
    fn prefs(&self) -> &Prefs {
        static EMPTY: std::sync::LazyLock<Prefs> = std::sync::LazyLock::new(Prefs::default);
        self.prefs.as_ref().unwrap_or(&EMPTY)
    }
    fn update_prefs(&mut self, change: impl FnOnce(&mut Prefs), cx: &mut Context<Self>) {
        let prefs = self.prefs.get_or_insert_default();
        change(prefs);
        self.stay
            .set(crate::tray::available() && !prefs.quit_on_close);
        let value = json!(prefs);
        self.issue(json!({"op":"ui","value":value}), cx);
    }
    /// The approval or question waiting on the open conversation, if any.
    /// One the engine could not place counts as belonging here.
    fn waiting(&self) -> Option<&Approval> {
        self.approvals.iter().find(|a| {
            a.thread.is_empty()
                || a.thread == self.workspace.thread && a.project == self.workspace.project
        })
    }
    fn set_popup(&mut self, popup: Popup, cx: &mut Context<Self>) {
        self.popup = popup;
        if popup.composer() {
            self.shown_popup = popup;
        }
        cx.notify();
    }
    fn busy(&self, op: &str) -> bool {
        self.pending.values().any(|s| s == op)
    }
    fn issue(&mut self, mut value: Value, cx: &mut Context<Self>) {
        let op = value["op"].as_str().unwrap_or_default().to_owned();
        if !matches!(
            op.as_str(),
            "watch" | "interact" | "approve" | "stopJob" | "ui" | "run"
        ) {
            self.sequence += 1;
            value["ticket"] = json!(self.sequence);
            self.pending.insert(self.sequence, op);
        }
        if !self.bridge.as_ref().is_some_and(|b| b.send(value)) {
            self.fatal = Some("The worker disconnected. Reopen Torque to reconnect.".into())
        }
        cx.notify();
    }
    fn notify(&mut self, message: impl Into<String>, error: bool, cx: &mut Context<Self>) {
        self.notice = Some((error, message.into()));
        self.notice_id += 1;
        let current = self.notice_id;
        if !error {
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(Duration::from_secs(5)).await;
                let _ = this.update(cx, |this, cx| {
                    if this.notice_id == current {
                        this.notice = None;
                        cx.notify()
                    }
                });
            })
            .detach();
        }
        cx.notify();
    }
    fn prompt(
        &mut self,
        title: impl Into<String>,
        detail: impl Into<String>,
        button: impl Into<String>,
        command: Value,
        cx: &mut Context<Self>,
    ) {
        self.confirm = Some(Confirmation {
            title: title.into(),
            detail: detail.into(),
            button: button.into(),
            command,
        });
        cx.notify();
    }
    fn receive(&mut self, event: Event, window: &mut Window, cx: &mut Context<Self>) {
        let project = &self.workspace.project;
        let thread = &self.workspace.thread;
        match event {
            Event::Fatal { message } => {
                self.restore_send(window, cx);
                self.fatal = Some(message);
            }
            Event::Error { message, op } => {
                if op.as_deref() == Some("action")
                    && self.popup == Popup::Runnables
                    && self.runnables.save_failed(&message)
                {
                    cx.notify();
                    return;
                }
                if let Some(setup) = &mut self.setup
                    && matches!(
                        op.as_deref(),
                        Some("createProject" | "reviewSync" | "syncProject")
                    )
                {
                    setup.failed(message);
                    cx.notify();
                    return;
                }
                if op.as_deref() == Some("files") {
                    // A listing that failed is not still on its way.
                    self.files.loading.clear();
                }
                self.notify(message, true, cx)
            }
            Event::Notice { message } => self.notify(message, false, cx),
            Event::Boot { worker } => {
                self.worker = worker;
                self.setup = None;
                self.runnables
                    .save_failed("The engine restarted. Check the saved commands and try again.");
                self.resume_sync = None;
                // A new engine does not know whether the window is in front.
                self.report_focus(window);
                if self.ready {
                    // Nothing asked of the old engine will be answered now.
                    self.pending.clear();
                    self.approvals.clear();
                    self.restore_send(window, cx);
                    for job in &mut self.console.jobs {
                        job.exit.get_or_insert(130);
                    }
                    self.console.assist.engine_restarted();
                    self.file_engine_restarted(cx);
                    self.links = Default::default();
                    // Said once the new engine has sent its state, which
                    // clears whatever notice is showing as it arrives.
                    cx.spawn(async move |this, cx| {
                        cx.background_executor()
                            .timer(Duration::from_millis(1200))
                            .await;
                        let _ =
                            this.update(cx, |this, cx| this.notify("Engine reloaded.", false, cx));
                    })
                    .detach();
                }
            }
            Event::Complete { ticket, op } => {
                self.pending.remove(&ticket);
                if op == "action" {
                    self.runnable_saved(ticket, window, cx);
                }
                if op == "open" && self.setup.as_ref().is_some_and(|s| s.opening_link) {
                    // A failed open has no workspace transition to consume its continuation.
                    self.setup = None;
                }
                // An accepted send has already emitted `sent`. Errors only
                // name the op; wait for its ticket so an old handoff failure
                // cannot restore a subsequent draft.
                if matches!(op.as_str(), "send" | "steer")
                    && self
                        .composer
                        .submitted
                        .as_ref()
                        .is_some_and(|s| s.ticket == ticket)
                {
                    self.restore_send(window, cx);
                }
            }
            Event::State { state } => {
                let switched = project != &state.project;
                let moved = thread != &state.thread || switched;
                if moved {
                    self.console.tab = TerminalTab::Terminal;
                    if self.popup == Popup::Runnables {
                        self.close_runnables(window, cx);
                    }
                    self.switch_draft(&state, window, cx);
                    self.messages.clear();
                    self.backups.clear();
                    self.history_preview = None;
                    self.expanded.clear();
                    self.chat_scroll = ScrollHandle::new();
                    self.preview = PreviewView::default();
                    self.fields.set("url", "", window, cx);
                    if self.popup.composer() {
                        self.popup = Popup::None;
                    }
                    self.zoom = None;
                    if self.panel == Panel::Preview {
                        self.issue(json!({"op":"watch","enabled":true}), cx)
                    }
                }
                let checkout_changed = self.workspace.cwd != state.cwd;
                self.composer.context.invalidate();
                if moved || checkout_changed {
                    self.reset_checkout(window, cx);
                    self.composer.context.reset();
                    self.links = Default::default();
                }
                if switched {
                    self.board = BoardView::default();
                    self.account.members.clear();
                    self.notice = None;
                    if state.project.is_empty() && self.panel != Panel::Settings {
                        self.panel = Panel::Closed;
                    }
                }
                if self.workspace.hardware.id.is_empty()
                    || self.workspace.identity.as_ref().map(|i| &i.login)
                        != state.identity.as_ref().map(|i| &i.login)
                {
                    self.composer.provider = state.provider.clone();
                    self.composer.model = state.model.clone();
                    self.composer.device = state.hardware.id.clone();
                    self.fields
                        .set("device", state.hardware.name.clone(), window, cx);
                    self.fields
                        .set("client", state.client_id.clone(), window, cx);
                }
                if self.workspace.hub != state.hub {
                    self.fields.set("hub", state.hub.clone(), window, cx);
                }
                if self.prefs.is_none() {
                    let prefs: Prefs = serde_json::from_value(state.ui.clone()).unwrap_or_default();
                    self.stay
                        .set(crate::tray::available() && !prefs.quit_on_close);
                    self.prefs = Some(prefs);
                    self.greet_version(state.ui.is_null(), &state.version, cx);
                }
                if self.prefs().openrouter_refill_cents.is_some() {
                    let router = |p: &&Integration| p.id == "openrouter" && p.connected;
                    let previous = self.workspace.providers.iter().find(router);
                    let next = state.providers.iter().find(router);
                    if next.is_none()
                        || previous.is_some_and(|p| next.is_some_and(|n| p.hint != n.hint))
                    {
                        self.update_prefs(|p| p.openrouter_refill_cents = None, cx);
                    }
                }
                if switched || checkout_changed {
                    self.switch_files(&state, window, cx);
                }
                self.workspace = state;
                self.ready = true;
                if switched && self.local_project() {
                    self.composer.device.clone_from(&self.workspace.hardware.id);
                    if !self.console.device.is_empty() {
                        self.console.device.clear();
                        self.prompt_retargeted(cx);
                    }
                }
                if moved || checkout_changed || self.file_tabs.reconnect {
                    self.refresh_file_tabs(cx);
                }
                if let Some(p) = self.project() {
                    window.set_window_title(&format!("{} — Torque", p.title()))
                } else {
                    window.set_window_title("Torque")
                }
                if switched {
                    self.sync_link_opened(window, cx);
                }
                self.load_executor_models(cx);
                if (moved || checkout_changed) && !self.workspace.project.is_empty() {
                    // Not while a command is being typed in the terminal.
                    if moved
                        && self.panel == Panel::Closed
                        && !self.fields.script.focus_handle(cx).is_focused(window)
                    {
                        self.composer.field.update(cx, |s, cx| s.focus(window, cx));
                    }
                    self.load_panel(self.panel, window, cx);
                    if checkout_changed && !moved && self.panel != Panel::Source {
                        // A worktree was just created: the branch in the header is stale.
                        self.issue(json!({"op":"git"}), cx);
                    }
                    if switched && matches!(self.panel, Panel::Boards | Panel::People) {
                        self.open_panel(self.panel, window, cx);
                    }
                }
            }
            Event::ProjectReady { project } => self.project_ready(&project, window, cx),
            Event::SyncReview { review } => {
                self.review_ready(review, window, cx);
            }
            Event::SyncNeeded {
                project,
                device,
                source,
            } if project == self.workspace.project => {
                let target = match source {
                    Some(command) => projects::Target::Terminal(device, Some(command)),
                    None => projects::Target::Chat(device),
                };
                self.begin_sync(&project, target, window, cx);
            }
            Event::Projects { projects } => {
                self.composer.context.invalidate();
                self.threads
                    .retain(|id, _| projects.iter().any(|p| &p.id == id));
                self.projects = projects
            }
            Event::Threads {
                project: p,
                threads,
            } => {
                self.threads.insert(p, threads);
            }
            Event::Browse { url } => {
                if url.starts_with("https://") {
                    cx.open_url(&url)
                }
            }
            Event::History {
                thread: t,
                project: p,
                messages,
                backups,
            } if &t == thread && &p == project => {
                self.backups = backups;
                if self
                    .messages
                    .first()
                    .is_some_and(|old| messages.first().is_none_or(|new| new.id != old.id))
                {
                    self.zoom = None;
                    self.expanded.clear();
                    self.composer.sent_keys.clear();
                    self.chat_scroll = ScrollHandle::new();
                }
                self.receive_history(messages);
                if self.busy("restoreHistory") && self.panel == Panel::History {
                    self.open_panel(Panel::Closed, window, cx);
                }
            }
            Event::HistoryPreview {
                thread: t,
                project: p,
                head,
                messages,
            } if &t == thread && &p == project && self.panel == Panel::History => {
                self.history_preview = Some((head, messages));
            }
            Event::Message { thread: t, message } if &t == thread => {
                if let Some(last) = self.messages.last_mut().filter(|m| m.id == message.id) {
                    *last = message;
                    if self.composer.flight.is_none()
                        && self.chat_scroll.max_offset().y + self.chat_scroll.offset().y < px(70.)
                    {
                        self.chat_scroll.scroll_to_bottom()
                    }
                }
            }
            Event::Sent {
                thread: t,
                project: p,
            } => self.sent(p, t),
            Event::Git { project: p, state } if &p == project => {
                if self.git.loaded && self.git.data == state {
                    return;
                }
                let changed = self
                    .git
                    .data
                    .as_ref()
                    .zip(state.as_ref())
                    .is_some_and(|(a, b)| a.head != b.head);
                self.git.loaded = true;
                self.git.data = state;
                if changed {
                    self.refresh_file_tabs(cx);
                    if self.panel == Panel::Files {
                        self.load_panel(Panel::Files, window, cx);
                    }
                }
                self.refresh_links(cx);
            }
            Event::MentionFiles { request, entries } => {
                self.composer.context.receive(request, entries);
            }
            Event::Files {
                project: p,
                path,
                query,
                entries,
            } if &p == project => self.on_files(path, query, entries, cx),
            Event::File {
                project: p,
                cwd,
                id,
                content,
            } if &p == project && cwd == self.workspace.cwd => {
                self.on_file(id, content, window, cx)
            }
            Event::FileChanged { cwd, path, version } if cwd == self.workspace.cwd => {
                self.file_changed(&path, &version, cx)
            }
            Event::FileSaved {
                id,
                version,
                conflict,
                error,
            } => self.file_saved(&id, version, conflict, error, cx),
            Event::FileMembers { id, items } => self.file_members(&id, items, window, cx),
            Event::FileSuggestion { id, text, error } => {
                self.file_suggestion(&id, text, error, window, cx)
            }
            Event::ResolvedLinks { cwd, request, hits } if cwd == self.workspace.cwd => {
                self.resolved_links(request, hits, cx)
            }
            Event::Thumbnail {
                cwd,
                request,
                image,
            } if cwd == self.workspace.cwd => self.link_thumbnail(request, image),
            Event::Diff {
                project: p,
                path,
                commit,
                title,
                diff,
            } if &p == project => self.on_diff(path, commit, title, diff, window, cx),
            Event::Members {
                project: p,
                members,
            } if &p == project => self.account.members = members,
            Event::Boards { project: p, data } if &p == project => {
                if self
                    .board
                    .selected
                    .as_ref()
                    .is_none_or(|key| !key.is_empty() && data.boards.iter().all(|b| b.id != *key))
                {
                    self.board.selected = Some(
                        data.boards
                            .first()
                            .map(|b| b.id.clone())
                            .unwrap_or_default(),
                    );
                }
                self.composer.context.invalidate();
                self.board.data = data;
                self.board.loaded = true;
            }
            Event::Environment { project: p, data } if &p == project => {
                self.on_environment(data, window, cx)
            }
            Event::EnvironmentDiff {
                project: p,
                id,
                changes,
            } if &p == project => self.on_environment_diff(id, changes, cx),
            Event::EnvironmentChanged { project: p, file } if &p == project => {
                self.on_environment_changed(file, cx)
            }
            Event::Targets {
                project: p,
                targets,
            } if &p == project => self.preview.targets = targets,
            Event::Runnables {
                project: p,
                cwd,
                items,
                suggesting,
            } if &p == project => self.on_runnables(cwd, items, suggesting),
            Event::Frame {
                image,
                url,
                label,
                device,
                thread: t,
            } if t.as_ref() == Some(thread) => {
                let label = label.unwrap_or_default();
                let device = device.unwrap_or_default();
                if image.is_none() || self.preview.label != label || self.preview.device != device {
                    self.preview.frames = preview::Frames::default();
                    self.preview.label = label;
                    self.preview.device = device;
                    cx.notify();
                }
                if let Some(photo) = image {
                    self.preview.frames.push(photo.source, url, window, cx);
                }
                return;
            }
            Event::PreviewStarted { thread: t, label } if &t == thread => {
                if self.preview.label != label {
                    self.preview.frames = preview::Frames::default();
                    self.preview.label = label;
                }
                self.open_panel(Panel::Preview, window, cx);
            }
            Event::Inspection { image, text } => {
                self.preview.detail = text;
                if let Some(photo) = image {
                    self.attach(photo, window, cx)
                }
            }
            Event::Attachment { image } => self.attach(image, window, cx),
            Event::Models {
                provider,
                device,
                models,
            } if self.composer.catalog_device == device => {
                self.composer.catalog.insert(provider, models);
            }
            Event::Models {
                provider,
                device,
                models,
            } if self.workspace.hardware.id == device => {
                self.account.catalog.insert(provider, models);
            }
            Event::Usage { harnesses } => self.usage_changed(harnesses, cx),
            Event::Changelog { releases, pending } => self.changelog.replace(releases, pending),
            Event::Update { release } => {
                if release.state == "failed" && self.release.is_some() {
                    self.notify(
                        format!("Update to {} failed. {}", release.version, release.message),
                        true,
                        cx,
                    );
                }
                self.release = (release.state != "current").then_some(release);
            }
            Event::Restart | Event::Quit => cx.quit(),
            // The language reference reads best where commands are typed.
            Event::Compiled { script } => {
                self.console.jobs.retain(|j| j.id != "reference");
                self.console.jobs.push(Job {
                    id: "reference".into(),
                    tab: TerminalTab::Terminal,
                    cwd: String::new(),
                    project: self.workspace.project.clone(),
                    thread: self.workspace.thread.clone(),
                    source: "Torque Script reference".into(),
                    device: String::new(),
                    text: script,
                    exit: Some(0),
                });
                self.console.tab = TerminalTab::Terminal;
                self.dock = true;
                self.console.scroll.scroll_to_bottom();
            }
            Event::Job {
                id,
                cwd,
                project,
                thread,
                source,
                device,
                tag,
                restored,
                text,
                exit,
            } => {
                let tab = terminal::job_tab(&tag);
                if project == self.workspace.project && thread == self.workspace.thread {
                    if restored && exit.is_none() {
                        // Show live output without stealing focus from the composer.
                        self.console.tab = tab;
                        self.dock = true;
                    } else if !restored && tab == TerminalTab::Run {
                        self.show_terminal(tab, window, cx);
                    }
                }
                if tab != TerminalTab::Run && !tag.is_empty() {
                    let block = self.blocks.entry(tag).or_default();
                    block.job.clone_from(&id);
                    block.device.clone_from(&device);
                }
                self.console.push_job(Job {
                    id,
                    tab,
                    cwd,
                    project,
                    thread,
                    source,
                    device,
                    text,
                    exit,
                });
            }
            Event::Terminal { id, text } => {
                if let Some(job) = self.console.jobs.iter_mut().find(|j| j.id == id) {
                    job.text.push_str(&text);
                    if job.text.len() > 250_000 {
                        job.text
                            .drain(..job.text.ceil_char_boundary(job.text.len() - 200_000));
                    }
                }
            }
            Event::JobExit { id, code } => {
                self.refresh_links(cx);
                if let Some(job) = self.console.jobs.iter_mut().find(|j| j.id == id) {
                    job.exit = Some(code)
                }
            }
            Event::Completions {
                kind,
                cwd,
                dir,
                items,
            } => self.completions(kind, cwd, dir, items, cx),
            Event::Explained {
                line,
                device,
                summary,
                destructive,
            } => self.explained(line, device, summary, destructive),
            Event::Drafted {
                request,
                command,
                explanation,
                error,
            } => self.drafted(request, command, explanation, error, window, cx),
            Event::Approval {
                id,
                title,
                detail,
                options,
                project: p,
                thread: t,
                flagged,
                once_only,
                always_scope,
                reason,
                intent,
            } => {
                self.approvals.push_back(Approval {
                    id,
                    title,
                    detail,
                    options,
                    project: p,
                    thread: t,
                    flagged,
                    once_only,
                    always_scope,
                    reason,
                    intent,
                });
                // The card is the last thing in the conversation it belongs to.
                if self.waiting().is_some() {
                    self.chat_scroll.scroll_to_bottom()
                }
            }
            Event::ApprovalClosed { id } => {
                if self
                    .waiting()
                    .is_some_and(|a| a.id == id && a.options.is_some())
                {
                    self.fields.set("answer", "", window, cx);
                }
                self.approvals.retain(|a| a.id != id);
            }
            Event::LoginCode { code, url } => {
                self.account.login_code = code.zip(url);
                if let Some((_, url)) = &self.account.login_code {
                    cx.open_url(url)
                }
            }
            Event::AccountChanged => {
                self.setup = None;
                self.panel = Panel::Closed;
                self.threads.clear();
                self.more.clear();
                self.composer.catalog_device.clear();
                self.composer.flight = None;
                self.composer.sent_keys.clear();
                self.composer.drafts.clear();
                self.console = Console::default();
                self.blocks.clear();
                self.account = Account::default();
                self.fields = Fields::new(window, cx);
                self.fields
                    .set("device", self.workspace.hardware.name.clone(), window, cx);
                self.fields
                    .set("client", self.workspace.client_id.clone(), window, cx);
                self.fields
                    .set("hub", self.workspace.hub.clone(), window, cx);
                self.composer
                    .field
                    .update(cx, |s, cx| s.set_text("", window, cx));
                self.composer.pictures.clear();
                self.composer.submitted = None;
                self.reset_checkout(window, cx);
                self.confirm = None;
                self.popup = Popup::None;
                if let Some(id) = self.resume_sync.take()
                    && self.workspace.identity.is_some()
                    && self.projects.iter().any(|p| p.id == id && p.local)
                {
                    self.begin_sync(&id, projects::Target::Project, window, cx);
                }
            }
            _ => return,
        }
        cx.notify();
    }
    fn choose_path(&mut self, op: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        let files = op == "attach";
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files,
            directories: !files,
            multiple: files,
            prompt: Some(
                if files {
                    "Attach images"
                } else if op == "projectParent" {
                    "Create project here"
                } else {
                    "Open project folder"
                }
                .into(),
            ),
        });
        cx.spawn_in(window, async move |this, cx| {
            let result = paths.await;
            let _ = this.update_in(cx, |this, w, cx| match result {
                Ok(Ok(Some(paths))) if op == "projectParent" => {
                    if this.setup.as_ref().is_some_and(projects::Setup::creating)
                        && let Some(path) = paths.first()
                    {
                        this.fields.set(
                            "projectParent",
                            path.to_string_lossy().into_owned(),
                            w,
                            cx,
                        );
                        this.fields.focus("projectName", w, cx);
                    }
                }
                Ok(Ok(Some(paths))) => {
                    for path in paths {
                        this.issue(json!({"op":op,"path":path}), cx)
                    }
                }
                Ok(Err(e)) => this.notify(e.to_string(), true, cx),
                _ => {}
            });
        })
        .detach();
    }
    fn open_panel(&mut self, panel: Panel, window: &mut Window, cx: &mut Context<Self>) {
        self.popup = Popup::None;
        if self.panel == Panel::Preview && panel != Panel::Preview {
            self.issue(json!({"op":"watch","enabled":false}), cx)
        }
        if panel != Panel::History {
            self.history_preview = None;
        }
        self.panel = panel;
        self.load_panel(panel, window, cx);
        match panel {
            Panel::Boards if self.project().is_some_and(|p| p.repo.is_some()) => {
                self.issue(json!({"op":"boards"}), cx)
            }
            Panel::Preview => self.issue(json!({"op":"watch","enabled":true}), cx),
            Panel::People
                if self.workspace.connected && self.project().is_some_and(|p| !p.local) =>
            {
                self.issue(json!({"op":"members"}), cx)
            }
            Panel::Closed => {
                self.composer.field.update(cx, |s, cx| s.focus(window, cx));
            }
            _ => {}
        }
        cx.notify();
    }
    fn toggle_panel(&mut self, panel: Panel, window: &mut Window, cx: &mut Context<Self>) {
        self.open_panel(
            if self.panel == panel {
                Panel::Closed
            } else {
                panel
            },
            window,
            cx,
        );
    }
    fn submit_field(&mut self, key: &str, window: &mut Window, cx: &mut Context<Self>) {
        match key {
            "projectName" | "projectParent" => self.create_project(cx),
            "folder" => self.issue(json!({"op":"add","path":self.fields.get("folder",cx)}), cx),
            "answer" => {
                let answer = self.fields.get("answer", cx);
                if let Some(a) = self.waiting()
                    && a.options.is_some()
                    && !answer.trim().is_empty()
                {
                    self.issue(json!({"op":"approve","id":a.id,"answer":answer}), cx)
                }
            }
            "f0" | "f1" | "f2" | "f3" | "f4" | "f5" | "refill" => self.save_integration(window, cx),
            "integration" => self.first_integration(window, cx),
            "roleModel" => self.save_role(window, cx),
            "assistModel" => self.first_assist_model(window, cx),
            "runnable" => self.run_picked(window, cx),
            "runName" => self.save_runnable(false, window, cx),
            "harnessBinary" | "harnessProfile" => self.save_harness(window, cx),
            "switch" => self.switch_first(window, cx),
            "action" => self.save_action(window, cx),
            "search" => {
                if let Some(p) = self.sidebar_projects(cx).first() {
                    self.issue(json!({"op":"project","id":p.id}), cx)
                }
            }
            "model" | "context" => {
                self.picker_key("enter", window, cx);
            }
            "group" => self.set_group(window, cx),
            "icon" => self.pick_first_icon(cx),
            "repo" => self.add_first_repo(cx),
            "fileFilter" => self.filter_files(cx),
            "fileAsk" => self.request_file_edit(window, cx),
            "commit" => self.commit_changes(window, cx),
            "envKey" | "envValue" => self.save_env_row(window, cx),
            "url" => self.preview_url(window, cx),
            "type" => self.preview_type(window, cx),
            "device" => self.update_device(self.workspace.hardware.accepting, cx),
            _ => {}
        }
    }
}
