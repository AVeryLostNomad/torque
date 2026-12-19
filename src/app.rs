mod agents;
mod boards;
mod chat;
mod chrome;
mod composer;
mod fields;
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
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::PathBuf,
    time::Duration,
};

#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum Panel {
    #[default]
    Closed,
    Agents,
    Files,
    Source,
    Boards,
    Terminal,
    Preview,
    Environment,
    People,
    Settings,
    Projects,
}
impl Panel {
    fn title(self) -> &'static str {
        match self {
            Self::Agents => "Agent activity",
            Self::Files => "Files",
            Self::Source => "Source control",
            Self::Boards => "GitHub Projects",
            Self::Terminal => "Terminal",
            Self::Preview => "Live preview",
            Self::Environment => "Environment",
            Self::People => "Project access",
            Self::Settings => "Settings",
            Self::Projects => "Manage projects",
            Self::Closed => "",
        }
    }
    fn icon(self) -> &'static str {
        match self {
            Self::Agents => "messages-square",
            Self::Files => "files",
            Self::Source => "git-branch",
            Self::Boards => "columns-3",
            Self::Terminal => "square-terminal",
            Self::Preview => "monitor-play",
            Self::Environment => "key-round",
            Self::People => "users",
            Self::Settings => "settings",
            Self::Projects => "folders",
            Self::Closed => "x",
        }
    }
}
#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum Popup {
    #[default]
    None,
    Provider,
    Device,
    Model,
    Mention,
    Groups,
}
struct Confirmation {
    title: String,
    detail: String,
    button: String,
    command: Value,
}
#[derive(Default)]
struct Files {
    path: String,
    entries: Vec<FileEntry>,
    open: Option<Content>,
}
#[derive(Default)]
struct GitView {
    data: Option<Git>,
    diff: Option<(String, String)>,
    creating: bool,
}
#[derive(Default)]
struct Vault {
    data: Environment,
    editing: Option<String>,
    selected: HashSet<String>,
    diff: Option<(String, Vec<Difference>)>,
    stale: bool,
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
    models: Vec<String>,
    device: String,
    choice: usize,
    submitted: Option<(String, String)>,
}
pub struct Torque {
    bridge: Option<Bridge>,
    fatal: Option<String>,
    focus: FocusHandle,
    fields: Fields,
    workspace: Workspace,
    projects: Vec<Project>,
    messages: Vec<Message>,
    ready: bool,
    rail: bool,
    group: String,
    show_hidden: bool,
    manage_id: String,
    panel: Panel,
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
            messages: vec![],
            ready: false,
            rail: true,
            group: String::new(),
            show_hidden: false,
            manage_id: String::new(),
            panel: Panel::Closed,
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
    fn thread(&self) -> Option<&Thread> {
        self.workspace
            .threads
            .iter()
            .find(|t| t.id == self.workspace.thread)
    }
    fn busy(&self, op: &str) -> bool {
        self.pending.values().any(|s| s == op)
    }
    fn issue(&mut self, mut value: Value, cx: &mut Context<Self>) {
        let op = value["op"].as_str().unwrap_or_default().to_owned();
        if !matches!(op.as_str(), "watch" | "interact" | "approve" | "stopJob") {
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
                }
                self.notify(message, true, cx)
            }
            Event::Notice { message } => self.notify(message, false, cx),
            Event::Complete { ticket, op } => {
                self.pending.remove(&ticket);
                if op == "send" || op == "steer" {
                    self.composer.submitted = None;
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
                    self.popup = Popup::None;
                    self.zoom = None;
                    if self.panel == Panel::Preview {
                        self.issue(json!({"op":"watch","enabled":true}), cx)
                    }
                }
                let checkout_changed = self.workspace.cwd != state.cwd;
                if moved || checkout_changed {
                    self.fields.set("privateValue", "", window, cx);
                    self.git = GitView::default();
                    self.files = Files::default();
                    self.vault = Vault::default();
                }
                if switched {
                    self.board = BoardView::default();
                    self.account.members.clear();
                    self.notice = None;
                    if self.panel != Panel::Settings {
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
                self.workspace = state;
                self.ready = true;
                if let Some(p) = self.project() {
                    window.set_window_title(&format!("{} — Torque", p.name))
                } else {
                    window.set_window_title("Torque")
                }
                if (moved || checkout_changed) && !self.workspace.project.is_empty() {
                    if moved && self.panel == Panel::Closed {
                        self.composer.field.update(cx, |s, cx| s.focus(window, cx));
                    }
                    if checkout_changed && self.panel == Panel::Source {
                        self.issue(json!({"op":"git"}), cx)
                    }
                    if self.panel == Panel::Files {
                        self.issue(json!({"op":"files"}), cx)
                    }
                    if self.panel == Panel::Environment {
                        self.issue(json!({"op":"environment"}), cx)
                    }
                }
            }
            Event::Projects { projects } => self.projects = projects,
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
                if self.git.data.as_ref().is_some_and(|g| g.branch == "HEAD")
                    && state.as_ref().is_some_and(|g| g.branch != "HEAD")
                {
                    self.fields.set("attachBranch", "", window, cx);
                }
                self.git.data = state;
            }
            Event::Files {
                project: p,
                path,
                entries,
            } if &p == project => {
                self.files = Files {
                    path,
                    entries,
                    open: None,
                }
            }
            Event::File {
                project: p,
                content,
            } if &p == project => self.files.open = Some(content),
            Event::Diff {
                project: p,
                path,
                diff,
            } if &p == project => self.git.diff = Some((path, diff)),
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
                self.fields.set("env", data.file.clone(), window, cx);
                self.fields.set("privateValue", "", window, cx);
                self.vault = Vault {
                    selected: data.private_keys.iter().cloned().collect(),
                    data,
                    ..Default::default()
                };
            }
            Event::EnvironmentDiff {
                project: p,
                id,
                changes,
            } if &p == project => self.vault.diff = Some((id, changes)),
            Event::EnvironmentChanged { project: p, file }
                if &p == project && file == self.vault.data.file =>
            {
                self.vault.stale = true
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
            } if self.composer.provider == provider && self.executor().id == device => {
                self.composer.models = models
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
                self.group.clear();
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
                self.vault = Vault::default();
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
        if self.panel == Panel::Environment && panel != Panel::Environment {
            self.vault.editing = None;
            self.fields.set("privateValue", "", window, cx);
        }
        self.panel = panel;
        match panel {
            Panel::Files => self.issue(json!({"op":"files","path":self.files.path}), cx),
            Panel::Source => self.issue(json!({"op":"git"}), cx),
            Panel::Boards if self.project().is_some_and(|p| p.repo.is_some()) => {
                self.issue(json!({"op":"boards"}), cx)
            }
            Panel::Terminal => self.fields.script.update(cx, |f, cx| f.focus(window, cx)),
            Panel::Preview => self.issue(json!({"op":"watch","enabled":true}), cx),
            Panel::Environment => self.issue(
                json!({"op":"environment","file":self.fields.get("env",cx)}),
                cx,
            ),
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
                if let Some(p) = self.visible_projects(cx).first() {
                    self.issue(json!({"op":"project","id":p.id}), cx)
                }
            }
            "model" => self.pick_model(self.fields.get("model", cx), window, cx),
            "branch" | "base" => self.create_tree(cx),
            "attachBranch" => self.attach_branch(cx),
            "group" => self.set_group(cx),
            "env" => self.issue(
                json!({"op":"environment","file":self.fields.get("env",cx)}),
                cx,
            ),
            "privateValue" => {
                if let Some(name) = self.vault.editing.take() {
                    let data = &self.vault.data;
                    self.issue(json!({"op":"privateValue","id":name,"project":self.workspace.project,
                        "file":data.file,"previous":data.history.first().map(|h|h.id.as_str()).unwrap_or(""),
                        "value":self.fields.get("privateValue",cx)}),cx);
                    self.fields.set("privateValue", "", window, cx);
                }
            }
            "url" => self.preview_url(cx),
            "type" => self.preview_type(window, cx),
            "device" => self.update_device(self.workspace.hardware.accepting, cx),
            _ => {}
        }
    }
}
