mod boards;
mod chat;
mod chrome;
mod composer;
mod fields;
mod fuzzy;
mod inspector;
mod preview;
mod settings;

use crate::{
    NewConversation, OpenProject, Preferences, SearchProjects, Terminal, ToggleRail,
    bridge::Bridge, model::*, style::*,
};
use fields::Fields;
use gpui::{
    component::{
        input::{InlineToken, InputContent, InputEvent, Textarea, TextareaState},
        text::TextView,
    },
    prelude::FluentBuilder as _,
    *,
};
use inspector::{Files, GitView, Vault};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    time::Duration,
};

#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum Panel {
    #[default]
    Closed,
    Files,
    Source,
    Boards,
    Terminal,
    Preview,
    Environment,
    People,
    Settings,
}
impl Panel {
    fn title(self) -> &'static str {
        match self {
            Self::Files => "Files",
            Self::Source => "Source control",
            Self::Boards => "GitHub Projects",
            Self::Terminal => "Terminal",
            Self::Preview => "Live preview",
            Self::Environment => "Environment",
            Self::People => "Project access",
            Self::Settings => "Settings",
            Self::Closed => "",
        }
    }
    fn icon(self) -> &'static str {
        match self {
            Self::Files => "files",
            Self::Source => "git-branch",
            Self::Boards => "columns-3",
            Self::Terminal => "square-terminal",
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
    // Sidebar menus. `Torque::menu` names the project or group they act on.
    Sort,
    Add,
    Project,
    Group,
}
impl Popup {
    fn composer(self) -> bool {
        matches!(self, Self::Device | Self::Model | Self::Mention)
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
}
/// A sent turn shown before the engine has stored it.
struct Outgoing {
    project: String,
    // Empty when sent from a draft: the conversation did not exist yet.
    thread: String,
    prompt: String,
    pictures: Vec<Photo>,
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
    image: Option<Photo>,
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
}
#[derive(Default)]
struct Console {
    jobs: Vec<Job>,
    active: String,
    script_id: String,
    shell: usize,
    compiled: Option<String>,
    scroll: ScrollHandle,
}
#[derive(Default)]
struct Draft {
    content: Option<InputContent>,
    pictures: HashMap<String, Photo>,
}
struct Composer {
    field: Entity<TextareaState>,
    drafts: HashMap<String, Draft>,
    pictures: HashMap<String, Photo>,
    next: u64,
    provider: String,
    model: String,
    // Every harness's models on `catalog_device`, loaded once and kept warm.
    catalog: HashMap<String, Vec<String>>,
    catalog_device: String,
    device: String,
    choice: usize,
    submitted: Option<(String, String)>,
    outgoing: Option<Outgoing>,
}
pub struct Torque {
    bridge: Option<Bridge>,
    fatal: Option<String>,
    focus: FocusHandle,
    fields: Fields,
    workspace: Workspace,
    projects: Vec<Project>,
    threads: HashMap<String, Vec<Thread>>,
    messages: Vec<Message>,
    ready: bool,
    rail: bool,
    prefs: Option<Prefs>,
    more: HashSet<String>,
    menu: String,
    panel: Panel,
    // The last panel and composer menu stay drawn while they animate out.
    shown_panel: Panel,
    shown_popup: Popup,
    panel_width: f32,
    last_notice: Option<(bool, String)>,
    popup: Popup,
    files: Files,
    git: GitView,
    vault: Vault,
    board: BoardView,
    preview: PreviewView,
    account: Account,
    console: Console,
    composer: Composer,
    chat_scroll: ScrollHandle,
    expanded: HashSet<String>,
    confirm: Option<Confirmation>,
    approvals: VecDeque<Approval>,
    zoom: Option<Photo>,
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
        let composer = Composer::new(window, cx);
        cx.on_release(|this, _| {
            if let Some(bridge) = &this.bridge {
                bridge.send(json!({"op":"quit"}));
            }
        })
        .detach();
        Self {
            bridge,
            fatal,
            focus,
            fields,
            composer,
            workspace: Workspace::default(),
            projects: vec![],
            threads: HashMap::new(),
            messages: vec![],
            ready: false,
            rail: true,
            prefs: None,
            more: HashSet::new(),
            menu: String::new(),
            panel: Panel::Closed,
            shown_panel: Panel::Closed,
            shown_popup: Popup::None,
            panel_width: 0.,
            last_notice: None,
            popup: Popup::None,
            files: Files::default(),
            git: GitView::default(),
            vault: Vault::default(),
            board: BoardView::default(),
            preview: PreviewView::default(),
            account: Account::default(),
            console: Console::default(),
            chat_scroll: ScrollHandle::new(),
            expanded: HashSet::new(),
            confirm: None,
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
        let value = json!(prefs);
        self.issue(json!({"op":"ui","value":value}), cx);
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
            "watch" | "interact" | "approve" | "stopJob" | "ui"
        ) {
            self.sequence += 1;
            value["ticket"] = json!(self.sequence);
            self.pending.insert(self.sequence, op);
        }
        if !self.bridge.as_ref().is_some_and(|b| b.send(value)) {
            self.fatal = Some("The local engine disconnected. Reopen Torque to continue.".into())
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
            Event::Fatal { message } => self.fatal = Some(message),
            Event::Error { message, op } => {
                if matches!(op.as_deref(), Some("send" | "steer")) {
                    self.composer.submitted = None;
                    self.composer.outgoing = None;
                }
                if op.as_deref() == Some("files") {
                    // A listing that failed is not still on its way.
                    self.files.loading.clear();
                }
                self.notify(message, true, cx)
            }
            Event::Notice { message } => self.notify(message, false, cx),
            Event::Complete { ticket, op } => {
                self.pending.remove(&ticket);
                if op == "send" || op == "steer" {
                    self.composer.submitted = None;
                    self.composer.outgoing = None;
                }
            }
            Event::State { state } => {
                let switched = project != &state.project;
                let moved = thread != &state.thread || switched;
                if moved {
                    self.switch_draft(&state, window, cx);
                    self.messages.clear();
                    self.expanded.clear();
                    self.chat_scroll = ScrollHandle::new();
                    self.preview = PreviewView::default();
                    if self.popup.composer() {
                        self.popup = Popup::None;
                    }
                    self.zoom = None;
                    if self.panel == Panel::Preview {
                        self.issue(json!({"op":"watch","enabled":true}), cx)
                    }
                }
                let checkout_changed = self.workspace.cwd != state.cwd;
                if moved || checkout_changed {
                    self.reset_checkout(window, cx);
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
                    self.prefs = Some(serde_json::from_value(state.ui.clone()).unwrap_or_default());
                }
                self.workspace = state;
                self.ready = true;
                if let Some(p) = self.project() {
                    window.set_window_title(&format!("{} — Torque", p.title()))
                } else {
                    window.set_window_title("Torque")
                }
                // Keep every harness's model list warm so the picker opens complete.
                let executor = self.executor().id.clone();
                if self.composer.catalog_device != executor {
                    self.composer.catalog.clear();
                    self.composer.catalog_device = executor.clone();
                    self.issue(json!({"op":"models","device":executor}), cx);
                }
                if (moved || checkout_changed) && !self.workspace.project.is_empty() {
                    if moved && self.panel == Panel::Closed {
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
            Event::Projects { projects } => {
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
            } if &t == thread && &p == project => {
                self.messages = messages;
                self.chat_scroll.scroll_to_bottom();
            }
            Event::Message { thread: t, message } if &t == thread => {
                if let Some(last) = self.messages.last_mut().filter(|m| m.id == message.id) {
                    *last = message;
                    if self.chat_scroll.max_offset().y + self.chat_scroll.offset().y < px(70.) {
                        self.chat_scroll.scroll_to_bottom()
                    }
                }
            }
            Event::Sent {
                thread: t,
                project: p,
            } => self.sent(p, t, window, cx),
            Event::Git { project: p, state } if &p == project => {
                if self.git.data == state {
                    return;
                }
                self.git.data = state;
            }
            Event::Files {
                project: p,
                path,
                query,
                entries,
            } if &p == project => self.on_files(path, query, entries, cx),
            Event::File {
                project: p,
                content,
            } if &p == project => self.on_file(content, cx),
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
            Event::Frame {
                image,
                label,
                device,
                thread: t,
            } if t.as_ref() == Some(thread) => {
                self.preview.image = image;
                self.preview.label = label.unwrap_or_default();
                self.preview.device = device.unwrap_or_default();
            }
            Event::PreviewStarted { thread: t, label } if &t == thread => {
                self.preview.label = label;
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
            Event::Compiled { script } => self.console.compiled = Some(script),
            Event::Job {
                id,
                project,
                thread,
                source,
            } => {
                if self.console.jobs.len() >= 12
                    && let Some(i) = self.console.jobs.iter().position(|j| j.exit.is_some())
                {
                    self.console.jobs.remove(i);
                }
                self.console.active = id.clone();
                self.console.compiled = None;
                self.console.jobs.push(Job {
                    id,
                    project,
                    thread,
                    source,
                    text: String::new(),
                    exit: None,
                });
            }
            Event::Terminal { id, text } => {
                if let Some(job) = self.console.jobs.iter_mut().find(|j| j.id == id) {
                    job.text.push_str(&text);
                    if job.text.len() > 250_000 {
                        job.text
                            .drain(..job.text.ceil_char_boundary(job.text.len() - 200_000));
                    }
                    if self.console.active == id {
                        self.console.scroll.scroll_to_bottom()
                    }
                }
            }
            Event::JobExit { id, code } => {
                if let Some(job) = self.console.jobs.iter_mut().find(|j| j.id == id) {
                    job.exit = Some(code)
                }
            }
            Event::Approval {
                id,
                title,
                detail,
                options,
            } => self.approvals.push_back(Approval {
                id,
                title,
                detail,
                options,
            }),
            Event::ApprovalClosed { id } => {
                if self
                    .approvals
                    .front()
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
                self.panel = Panel::Closed;
                self.threads.clear();
                self.more.clear();
                self.composer.catalog_device.clear();
                self.composer.outgoing = None;
                self.composer.drafts.clear();
                self.console = Console::default();
                self.fields = Fields::new(window, cx);
                self.fields
                    .set("device", self.workspace.hardware.name.clone(), window, cx);
                self.fields
                    .set("client", self.workspace.client_id.clone(), window, cx);
                self.fields
                    .set("hub", self.workspace.hub.clone(), window, cx);
                self.composer
                    .field
                    .update(cx, |s, cx| s.set_value("", window, cx));
                self.composer.pictures.clear();
                self.composer.submitted = None;
                self.reset_checkout(window, cx);
                self.confirm = None;
                self.popup = Popup::None;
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
                } else {
                    "Open Git project"
                }
                .into(),
            ),
        });
        cx.spawn_in(window, async move |this, cx| {
            let result = paths.await;
            let _ = this.update(cx, |this, cx| match result {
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
        self.panel = panel;
        self.load_panel(panel, window, cx);
        match panel {
            Panel::Boards if self.project().is_some_and(|p| p.repo.is_some()) => {
                self.issue(json!({"op":"boards"}), cx)
            }
            Panel::Terminal => self.fields.script.update(cx, |f, cx| f.focus(window, cx)),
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
            "folder" => self.issue(json!({"op":"add","path":self.fields.get("folder",cx)}), cx),
            "answer" => {
                let answer = self.fields.get("answer", cx);
                if let Some(a) = self.approvals.front()
                    && a.options.is_some()
                    && !answer.trim().is_empty()
                {
                    self.issue(json!({"op":"approve","id":a.id,"answer":answer}), cx)
                }
            }
            "apiKey" => self.save_provider_setting(window, cx),
            "keyName" => self.fields.focus("apiKey", window, cx),
            "search" => {
                if let Some(p) = self.sidebar_projects(cx).first() {
                    self.issue(json!({"op":"project","id":p.id}), cx)
                }
            }
            "model" => {
                self.picker_key("enter", window, cx);
            }
            "group" => self.set_group(window, cx),
            "repo" => self.add_first_repo(cx),
            "fileFilter" => self.filter_files(cx),
            "commit" => self.commit_changes(window, cx),
            "envKey" | "envValue" => self.save_env_row(window, cx),
            "url" => self.preview_url(cx),
            "type" => self.preview_type(window, cx),
            "device" => self.update_device(self.workspace.hardware.accepting, cx),
            _ => {}
        }
    }
}
