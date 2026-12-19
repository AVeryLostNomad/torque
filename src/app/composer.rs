use super::*;
use gpui::component::input::{Enter, Escape, IndentInline, MoveDown, MoveUp};

#[derive(Clone, Copy)]
enum Command {
    Prefix,
    Picker(Popup),
    Panel(Panel),
    New,
    Clear,
    Attach,
    Sidebar,
}

type Shortcut = (&'static str, &'static str, &'static str, Command);
const COMMANDS: &[Shortcut] = &[
    (
        "/chat",
        "Answer without tools · this turn only",
        "message-square",
        Command::Prefix,
    ),
    (
        "/plan",
        "Plan without making edits",
        "list-checks",
        Command::Prefix,
    ),
    (
        "/think",
        "Reasoning · low, medium or high",
        "brain",
        Command::Prefix,
    ),
    ("/think low", "Quick reasoning", "brain", Command::Prefix),
    (
        "/think medium",
        "Balanced reasoning",
        "brain",
        Command::Prefix,
    ),
    (
        "/think high",
        "Thorough reasoning",
        "brain",
        Command::Prefix,
    ),
    (
        "/review",
        "Review uncommitted changes",
        "git-branch",
        Command::Prefix,
    ),
    (
        "/rule",
        "text or /regex/i => correction · own line",
        "replace",
        Command::Prefix,
    ),
    (
        "/advisor",
        "Second opinion · optional --model",
        "messages-square",
        Command::Prefix,
    ),
    (
        "/advisor --model",
        "provider/model request",
        "cpu",
        Command::Prefix,
    ),
    (
        "/compact",
        "Summarize this conversation",
        "archive",
        Command::Prefix,
    ),
    (
        "/skill:",
        "Add a project skill by name",
        "book-open",
        Command::Prefix,
    ),
    (
        "/model",
        "Choose a model",
        "cpu",
        Command::Picker(Popup::Model),
    ),
    (
        "/provider",
        "Choose an agent",
        "orbit",
        Command::Picker(Popup::Provider),
    ),
    (
        "/device",
        "Choose where to run",
        "monitor",
        Command::Picker(Popup::Device),
    ),
    (
        "/agents",
        "View running agents and recent conversations",
        "messages-square",
        Command::Panel(Panel::Agents),
    ),
    ("/new", "New conversation", "plus", Command::New),
    (
        "/clear",
        "Clear draft and attachments",
        "eraser",
        Command::Clear,
    ),
    (
        "/settings",
        "Open settings",
        "settings-2",
        Command::Panel(Panel::Settings),
    ),
    (
        "/terminal",
        "Open terminal",
        "square-terminal",
        Command::Panel(Panel::Terminal),
    ),
    (
        "/files",
        "Browse files",
        "files",
        Command::Panel(Panel::Files),
    ),
    (
        "/git",
        "Source control",
        "git-branch",
        Command::Panel(Panel::Source),
    ),
    (
        "/preview",
        "Live preview",
        "monitor-play",
        Command::Panel(Panel::Preview),
    ),
    (
        "/boards",
        "GitHub Projects",
        "columns-3",
        Command::Panel(Panel::Boards),
    ),
    ("/attach", "Attach images", "paperclip", Command::Attach),
    ("/sidebar", "Toggle sidebar", "panel-left", Command::Sidebar),
];

fn commands(query: &str, torque: bool) -> impl Iterator<Item = &'static Shortcut> + '_ {
    COMMANDS.iter().filter(move |(name, _, _, action)| {
        (torque || !matches!(action, Command::Prefix))
            && (query.len() >= 3 || !name.contains(' '))
            && name.starts_with(query)
    })
}

// Only complete the leading command, never paths or slash text inside a prompt.
fn slash_query(text: &str, cursor: usize) -> Option<&str> {
    let query = text.get(..cursor)?.trim_start();
    (query.starts_with('/')
        && !query.ends_with(char::is_whitespace)
        && query != "/skill:"
        && (cursor == text.len() || text[cursor..].starts_with(char::is_whitespace)))
    .then_some(query)
}

enum Pick {
    Command(&'static Shortcut),
    Mention(Box<Suggestion>),
    Provider(&'static str),
    Device(usize),
    Settings(usize),
    DefaultModel,
    Model(usize),
    CustomModel,
}

const AGENTS: [&str; 4] = ["omp", "codex", "claude", "agy"];

struct Suggestion {
    value: String,
    label: String,
    detail: String,
    icon: &'static str,
}
impl Composer {
    pub(super) fn new(window: &mut Window, cx: &mut Context<Torque>) -> Self {
        let field = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 9)
                .submit_on_enter(true)
                .placeholder("Ask anything · / for commands · @ for context")
        });
        cx.subscribe_in(
            &field,
            window,
            |this, field, event, window, cx| match event {
                InputEvent::PressEnter { shift: false, .. } => {
                    if !this.picker_key("enter", window, cx) {
                        this.submit(window, cx)
                    }
                }
                InputEvent::Change => {
                    let field = field.read(cx);
                    let mention = mention_range(field).is_some();
                    let command =
                        slash_query(&field.value(), field.cursor()).is_some_and(|query| {
                            commands(query, this.composer.provider == "omp")
                                .next()
                                .is_some()
                        });
                    if mention || command {
                        this.popup = Popup::Mention;
                        this.composer.choice = 0;
                        if mention
                            && !this.board.loaded
                            && !this.busy("boards")
                            && this.project().is_some_and(|p| p.repo.is_some())
                        {
                            this.issue(json!({"op":"boards","cached":true}), cx)
                        }
                    } else if matches!(this.popup, Popup::Mention | Popup::Provider | Popup::Device)
                    {
                        this.popup = Popup::None;
                    }
                    cx.notify();
                }
                _ => {}
            },
        )
        .detach();
        Self {
            field,
            drafts: HashMap::new(),
            pictures: HashMap::new(),
            next: 0,
            provider: "omp".into(),
            model: "default".into(),
            models: vec![],
            device: String::new(),
            choice: 0,
            submitted: None,
        }
    }
}
fn mention_range(field: &TextareaState) -> Option<std::ops::Range<usize>> {
    let text = field.value();
    let end = field.cursor();
    let prefix = text.get(..end)?;
    let start = prefix.rfind('@')?;
    if start > 0 && !prefix[..start].ends_with(char::is_whitespace)
        || prefix[start..].contains(char::is_whitespace)
        || field.tokens().iter().any(|t| t.range().contains(&start))
    {
        return None;
    }
    Some(start..end)
}
fn draft_key(state: &Workspace) -> String {
    format!("{}:{}", state.project, state.thread)
}
impl Torque {
    pub(super) fn switch_draft(
        &mut self,
        next: &Workspace,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let current = draft_key(&self.workspace);
        // The first send creates a conversation before dispatch. Preserve
        // its draft and attachments until the engine acknowledges the turn.
        if self.workspace.thread.is_empty()
            && self.workspace.project == next.project
            && self
                .composer
                .submitted
                .as_ref()
                .is_some_and(|(key, _)| key == &current)
        {
            return;
        }
        let content = self.composer.field.read(cx).content();
        let mut pictures = std::mem::take(&mut self.composer.pictures);
        if !content.text().is_empty() {
            pictures.retain(|id, _| {
                content
                    .tokens()
                    .iter()
                    .any(|t| t.token().id().as_ref() == id)
            });
            self.composer.drafts.insert(
                current,
                Draft {
                    content: Some(content),
                    pictures,
                },
            );
        }
        let draft = self
            .composer
            .drafts
            .remove(&draft_key(next))
            .unwrap_or_default();
        self.composer.pictures = draft.pictures;
        self.composer.field.update(cx, |field, cx| {
            field.set_value(
                draft.content.unwrap_or_else(|| InputContent::new("")),
                window,
                cx,
            )
        });
    }
    pub(super) fn sent(
        &mut self,
        project: String,
        thread: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some((from, prompt)) = self.composer.submitted.take() {
            self.composer.drafts.remove(&from);
            if project == self.workspace.project
                && thread == self.workspace.thread
                && self.composer.field.read(cx).value().as_ref() == prompt
            {
                self.composer
                    .field
                    .update(cx, |s, cx| s.set_value("", window, cx));
                self.composer.pictures.clear();
            }
        }
        self.popup = Popup::None;
        self.chat_scroll.scroll_to_bottom();
        cx.notify();
    }
    pub(super) fn attach(&mut self, photo: Photo, window: &mut Window, cx: &mut Context<Self>) {
        if self
            .composer
            .field
            .read(cx)
            .tokens()
            .iter()
            .filter(|t| t.token().id().starts_with("photo-"))
            .count()
            >= 12
        {
            self.notify("Attach up to 12 images at once.", true, cx);
            return;
        }
        self.composer.next += 1;
        let name = format!("Image {}", self.composer.next);
        let key = format!("photo-{}", self.composer.next);
        let token = InlineToken::new(key.clone(), format!("[{name}]")).with_label(name);
        let result = self.composer.field.update(cx, |field, cx| {
            field.replace_with_token(token, window, cx)?;
            field.insert(" ", window, cx);
            field.focus(window, cx);
            Ok::<_, gpui::component::input::InlineTokenError>(())
        });
        if let Err(err) = result {
            self.notify(err.to_string(), true, cx);
            return;
        }
        self.composer.pictures.insert(key, photo);
        cx.notify();
    }
    fn suggestions(&self, cx: &App) -> Vec<Suggestion> {
        let input = self.composer.field.read(cx);
        let Some(range) = mention_range(input) else {
            return vec![];
        };
        let needle = input.value()[range.start + 1..range.end].to_lowercase();
        let mut choices = Vec::new();
        let mut add = |value: String, label: String, detail: String, icon: &'static str| {
            if choices.len() < 9
                && (needle.is_empty()
                    || value.to_lowercase().contains(&needle)
                    || label.to_lowercase().contains(&needle))
                && !choices.iter().any(|s: &Suggestion| s.value == value)
            {
                choices.push(Suggestion {
                    value,
                    label,
                    detail,
                    icon,
                });
            }
        };
        for device in &self.workspace.devices {
            if device.online
                && (device.id == self.workspace.hardware.id
                    || device.accepting && self.project().is_some_and(|p| !p.local))
            {
                add(
                    format!("@{}", device.name),
                    device.name.clone(),
                    format!("{} · {} cores", device.os, device.cores),
                    "monitor",
                )
            }
        }
        for board in &self.board.data.boards {
            add(
                format!("@board:{}", board.id),
                format!("{} · #{}", board.title, board.number),
                "GitHub Project".into(),
                "columns-3",
            );
        }
        for card in self
            .board
            .data
            .boards
            .iter()
            .flat_map(|b| b.cards.iter())
            .chain(self.board.data.issues.iter())
        {
            let repo = if card.repo.is_empty() {
                self.project().map(|p| p.name.as_str()).unwrap_or_default()
            } else {
                &card.repo
            };
            let (value, prefix) = if let Some(n) = card.number {
                (format!("@{repo}#{n}"), format!("#{n}  "))
            } else {
                (format!("@{}", card.id), String::new())
            };
            add(
                value,
                format!("{prefix}{}", card.title),
                repo.to_owned(),
                "panel-top",
            );
        }
        for project in &self.projects {
            if !project.hidden && project.repo.is_some() {
                add(
                    format!("@{}", project.name),
                    project.name.clone(),
                    "Repository".into(),
                    "github",
                )
            }
        }
        choices
    }
    fn complete_mention(&mut self, s: &Suggestion, window: &mut Window, cx: &mut Context<Self>) {
        let Some(range) = mention_range(self.composer.field.read(cx)) else {
            return;
        };
        let value = SharedString::from(s.value.clone());
        let token = InlineToken::new(value.clone(), value).with_label(short(&s.label, 38));
        let result = self.composer.field.update(cx, |field, cx| {
            field.replace_range_with_token(range, token, window, cx)?;
            field.insert(" ", window, cx);
            field.focus(window, cx);
            Ok::<_, gpui::component::input::InlineTokenError>(())
        });
        if let Err(e) = result {
            self.notify(e.to_string(), true, cx)
        }
        self.popup = Popup::None;
        cx.notify();
    }
    fn run_command(
        &mut self,
        &(name, _, _, action): &Shortcut,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.popup = Popup::None;
        let clear = matches!(action, Command::Clear);
        self.composer.field.update(cx, |field, cx| {
            let text = field.value();
            let end = field.cursor();
            let typed = slash_query(&text, end).is_some_and(|query| name.starts_with(query));
            let prefix = matches!(action, Command::Prefix);
            if clear || !prefix && (text.trim() == name || typed && text[end..].trim().is_empty()) {
                field.set_value("", w, cx);
            } else if prefix || typed {
                let end = if typed {
                    end + usize::from(text[end..].starts_with(' '))
                } else {
                    0
                };
                // Replace just the query. Reconstructing the value loses image and mention spans.
                field.set_selected_range(0..end, cx);
                if prefix {
                    let mut insert = name.to_owned();
                    if name != "/skill:" {
                        insert.push(' ');
                    }
                    let cursor = insert.len();
                    if end < text.len() {
                        match name {
                            "/skill:" | "/advisor --model" => insert.push(' '),
                            "/rule" => insert.push('\n'),
                            _ => {}
                        }
                    }
                    field.replace(insert, w, cx);
                    field.set_selected_range(cursor..cursor, cx);
                } else {
                    field.replace("", w, cx);
                }
            }
            field.focus(w, cx);
        });
        match action {
            Command::Prefix => {}
            Command::Picker(menu) => self.popup(menu, w, cx),
            Command::Panel(panel) => self.open_panel(panel, w, cx),
            Command::Clear => self.composer.pictures.clear(),
            Command::New => self.issue(json!({"op":"new"}), cx),
            Command::Attach => self.choose_path("attach", w, cx),
            Command::Sidebar => self.rail = !self.rail,
        }
        cx.notify();
    }

    fn choose(&mut self, pick: &Pick, w: &mut Window, cx: &mut Context<Self>) {
        match pick {
            Pick::Command(cmd) => return self.run_command(cmd, w, cx),
            Pick::Mention(s) => return self.complete_mention(s, w, cx),
            Pick::Provider(p) => {
                if self.composer.provider != *p {
                    self.composer.provider = (*p).to_owned();
                    self.composer.model = "default".into();
                    self.composer.models.clear();
                }
            }
            Pick::Device(index) => {
                let d = &self.workspace.devices[*index];
                if !self.usable(d) {
                    return;
                }
                self.composer.device.clone_from(&d.id);
                self.composer.models.clear();
            }
            Pick::Settings(tab) => {
                self.account.tab = *tab;
                return self.open_panel(Panel::Settings, w, cx);
            }
            Pick::Model(i) => return self.pick_model(self.composer.models[*i].clone(), w, cx),
            Pick::DefaultModel => return self.pick_model("default".into(), w, cx),
            Pick::CustomModel => return self.pick_model(self.fields.get("model", cx), w, cx),
        }
        self.popup = Popup::None;
        self.composer.field.update(cx, |s, cx| s.focus(w, cx));
        cx.notify();
    }

    pub(super) fn mention_key(
        &mut self,
        event: &KeyDownEvent,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if event.keystroke.modifiers == Modifiers::default()
            && self.composer.field.focus_handle(cx).is_focused(w)
        {
            self.picker_key(event.keystroke.key.as_str(), w, cx);
        }
    }

    fn picker_key(&mut self, key: &str, w: &mut Window, cx: &mut Context<Self>) -> bool {
        if matches!(self.popup, Popup::None | Popup::Groups)
            || !matches!(key, "up" | "down" | "tab" | "enter" | "escape")
        {
            return false;
        }
        if key == "escape" {
            self.popup = Popup::None;
            self.composer.field.update(cx, |s, cx| s.focus(w, cx));
        } else {
            let picks = self.picks(cx);
            if picks.is_empty() {
                return false;
            }
            let count = picks.len();
            let mut index = self.composer.choice.min(count - 1);
            if matches!(key, "up" | "down") {
                let step = if key == "up" { count - 1 } else { 1 };
                loop {
                    index = (index + step) % count;
                    if !matches!(picks[index], Pick::Device(i) if !self.usable(&self.workspace.devices[i]))
                    {
                        break;
                    }
                }
                self.composer.choice = index;
            } else if key == "enter"
                && let Pick::Command(cmd) = &picks[index]
                && matches!(cmd.0, "/review" | "/compact")
                && self.composer.field.read(cx).value().trim() == cmd.0
            {
                self.submit(w, cx);
            } else {
                self.choose(&picks[index], w, cx);
            }
        }
        cx.stop_propagation();
        w.prevent_default();
        cx.notify();
        true
    }

    fn submit(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let text = self.composer.field.read(cx).value();
        let command = text.trim();
        if let Some(shortcut) = COMMANDS.iter().find(|(name, _, _, action)| {
            !matches!(action, Command::Prefix)
                && (*name == command || *name == "/clear" && command == "/clear draft")
        }) {
            return self.run_command(shortcut, w, cx);
        }
        if self.composer.submitted.is_some() {
            return;
        }
        let field = self.composer.field.read(cx);
        if command.is_empty() {
            return;
        }
        let prompt = text.to_string();
        let images = field
            .tokens()
            .iter()
            .filter_map(|span| {
                self.composer
                    .pictures
                    .get(span.token().id().as_ref())
                    .map(Photo::wire)
            })
            .collect::<Vec<_>>();
        if let Some(m) = self.messages.last().filter(|m| m.state == "running") {
            if !self
                .thread()
                .and_then(|t| t.agent.as_ref())
                .is_some_and(|a| a.mine)
            {
                self.notify(
                    "Only the person who started this turn can guide it.",
                    true,
                    cx,
                );
                return;
            }
            if m.provider != "omp" || !images.is_empty() {
                self.notify("Only running Torque turns accept text guidance. Send images or a new turn after this one finishes.", true, cx);
                return;
            }
            let id = m.id.clone();
            self.composer.submitted = Some((draft_key(&self.workspace), prompt.clone()));
            self.popup = Popup::None;
            self.issue(
                json!({"op":"steer","prompt":prompt,"id":id,"project":self.workspace.project}),
                cx,
            );
            return;
        }
        self.composer.submitted = Some((draft_key(&self.workspace), prompt.clone()));
        self.popup = Popup::None;
        let device = if self.project().is_some_and(|p| p.local) {
            &self.workspace.hardware.id
        } else {
            &self.composer.device
        };
        self.issue(json!({"op":"send","prompt":prompt,"provider":self.composer.provider,"model":self.composer.model,"device":device,"images":images,"project":self.workspace.project}),cx);
    }
    pub(super) fn pick_model(
        &mut self,
        model: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.composer.model = if model.trim().is_empty() {
            "default".into()
        } else {
            model.trim().into()
        };
        self.popup = Popup::None;
        self.composer.field.update(cx, |s, cx| s.focus(window, cx));
        cx.notify();
    }
    fn popup(&mut self, popup: Popup, w: &mut Window, cx: &mut Context<Self>) {
        self.popup = if self.popup == popup {
            Popup::None
        } else {
            popup
        };
        self.composer.choice = match self.popup {
            Popup::Device => self
                .workspace
                .devices
                .iter()
                .position(|d| d.id == self.executor().id)
                .unwrap_or(0),
            Popup::Provider => AGENTS
                .iter()
                .position(|p| *p == self.composer.provider)
                .unwrap_or(0),
            _ => 0,
        };
        if self.popup == Popup::Model {
            self.fields.set("model", "", w, cx);
            self.fields.focus("model", w, cx);
            self.composer.models.clear();
            self.issue(json!({"op":"models","provider":self.composer.provider,"device":self.executor().id}), cx);
        } else {
            self.composer.field.update(cx, |s, cx| s.focus(w, cx));
        }
        cx.notify();
    }
    pub(super) fn executor(&self) -> &Device {
        if self.project().is_some_and(|p| !p.local)
            && let Some(d) = self
                .workspace
                .devices
                .iter()
                .find(|d| d.id == self.composer.device)
        {
            return d;
        }
        &self.workspace.hardware
    }
    fn usable(&self, device: &Device) -> bool {
        device.id == self.workspace.hardware.id
            || device.online && device.accepting && self.project().is_some_and(|p| !p.local)
    }

    fn picks(&self, cx: &App) -> Vec<Pick> {
        match self.popup {
            Popup::Mention => {
                let field = self.composer.field.read(cx);
                if mention_range(field).is_some() {
                    self.suggestions(cx)
                        .into_iter()
                        .map(|s| Pick::Mention(Box::new(s)))
                        .collect()
                } else {
                    let text = field.value();
                    let query = if field.cursor() == 0 {
                        "/"
                    } else if let Some(query) = slash_query(&text, field.cursor()) {
                        query
                    } else {
                        return vec![];
                    };
                    commands(query, self.composer.provider == "omp")
                        .map(Pick::Command)
                        .collect()
                }
            }
            Popup::Provider => AGENTS
                .into_iter()
                .map(Pick::Provider)
                .chain([Pick::Settings(2)])
                .collect(),
            Popup::Device => (0..self.workspace.devices.len())
                .map(Pick::Device)
                .chain([Pick::Settings(1)])
                .collect(),
            Popup::Model => {
                let query = self.fields.get("model", cx);
                let query = query.trim();
                let needle = query.to_ascii_lowercase();
                let mut items = Vec::new();
                let custom = !query.is_empty() && query != "default";
                if custom {
                    items.push(Pick::CustomModel);
                }
                if "default".contains(&needle) {
                    items.push(Pick::DefaultModel);
                }
                for (i, model) in self.composer.models.iter().enumerate() {
                    if model == "default" {
                        continue;
                    }
                    if custom && model == query {
                        items[0] = Pick::Model(i);
                    } else if needle.is_empty()
                        || model
                            .as_bytes()
                            .windows(needle.len())
                            .any(|part| part.eq_ignore_ascii_case(needle.as_bytes()))
                    {
                        items.push(Pick::Model(i));
                    }
                }
                if items.len() > 1 && matches!(items[0], Pick::CustomModel) {
                    items.swap(0, 1);
                }
                items
            }
            _ => vec![],
        }
    }

    fn picker_item(
        &self,
        pick: &Pick,
        index: usize,
        width: f32,
        cx: &mut Context<Self>,
    ) -> Control {
        let selected = index == self.composer.choice;
        let mut checked = false;
        let mut enabled = true;
        let (id, title, icon, detail) = match pick {
            Pick::Command((name, hint, icon, _)) => (
                format!(
                    "command-{}",
                    name[1..]
                        .trim_end_matches(':')
                        .replace(" --", "-")
                        .replace(' ', "-")
                ),
                name.to_string(),
                *icon,
                hint.to_string(),
            ),
            Pick::Mention(s) => (
                format!("mention-{index}"),
                s.label.clone(),
                s.icon,
                s.detail.clone(),
            ),
            Pick::Provider(p) => {
                checked = *p == self.composer.provider;
                let detail = match *p {
                    "omp" => "Built in · API & local models",
                    _ if !self.executor().providers.iter().any(|v| v == *p) => "Not installed",
                    "codex" => "Codex CLI",
                    "agy" => "agy · ACP",
                    _ => "Claude Code",
                };
                (
                    format!("use-{p}"),
                    provider_label(p).to_owned(),
                    provider_icon(p),
                    detail.to_owned(),
                )
            }
            Pick::Settings(2) => (
                "agent-settings".into(),
                "Providers and API keys".into(),
                "settings-2",
                String::new(),
            ),
            Pick::Settings(_) => (
                "device-settings".into(),
                "Connect a device".into(),
                "network",
                String::new(),
            ),
            Pick::Device(i) => {
                let d = &self.workspace.devices[*i];
                enabled = self.usable(d);
                checked = d.id == self.executor().id;
                let detail = if d.id == self.workspace.hardware.id {
                    "This device".to_owned()
                } else if !d.online {
                    "Offline".into()
                } else if !d.accepting {
                    "Execution off".into()
                } else if !enabled {
                    "GitHub projects only".into()
                } else {
                    format!("{} · {} GB", d.os, d.memory_g_b)
                };
                (
                    format!("device-{}", d.id),
                    d.name.clone(),
                    "monitor",
                    detail,
                )
            }
            Pick::Model(_) | Pick::DefaultModel => {
                let model = if let Pick::Model(i) = pick {
                    self.composer.models[*i].as_str()
                } else {
                    "default"
                };
                checked = model == self.composer.model;
                let title = if model == "default" {
                    "Provider default"
                } else {
                    model
                };
                (
                    format!("model-{model}"),
                    title.to_owned(),
                    "cpu",
                    String::new(),
                )
            }
            Pick::CustomModel => (
                "custom-model".into(),
                format!("Use {}", self.fields.get("model", cx).trim()),
                "corner-down-left",
                "Custom ID".into(),
            ),
        };
        option(id, title, icon, selected)
            .h(px(34.))
            .when(!detail.is_empty(), |item| {
                item.child(dim(detail).max_w(px((width - 190.).min(218.))).truncate())
            })
            .when(checked, |item| {
                item.child(glyph("check", 14.).text_color(rgb(MINT)))
            })
            .when(!enabled, |item| item.opacity(0.6).cursor_default())
            .when(enabled, |item| {
                item.on_click(cx.listener(move |this, _, w, cx| {
                    if let Some(pick) = this.picks(cx).get(index) {
                        this.choose(pick, w, cx);
                    }
                }))
            })
    }

    fn picker(&mut self, width: f32, w: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let menu = self.popup;
        if matches!(menu, Popup::None | Popup::Groups) {
            return None;
        }
        let width = (width - if width < 625. { 28. } else { 64. }).min(460.);
        let input = self.composer.field.read(cx);
        let lines = input
            .visible_row_range()
            .map_or(2, |rows| rows.len().clamp(2, 9));
        let height =
            (w.viewport_size().height.as_f32() - TOP - 140. - 23. * lines as f32).clamp(145., 360.);
        let query = match menu {
            Popup::Model => self.fields.get("model", cx),
            Popup::Mention => input.cursor().to_string(),
            _ => String::new(),
        };
        let items = self.picks(cx);
        let count = items.len();
        let mention = menu == Popup::Mention && mention_range(input).is_some();
        let state = w.use_state(cx, |_, _| {
            (menu, String::new(), None, UniformListScrollHandle::new())
        });
        let scroll = state.update(cx, |(last_menu, last_query, last_choice, scroll), _| {
            if menu != *last_menu || *last_query != query {
                if menu == Popup::Model {
                    self.composer.choice = 0;
                }
                *last_query = query;
                *last_menu = menu;
                *last_choice = None;
            }
            self.composer.choice = self.composer.choice.min(count.saturating_sub(1));
            if count > 0 && *last_choice != Some(self.composer.choice) {
                scroll.scroll_to_item(self.composer.choice, ScrollStrategy::Nearest);
                *last_choice = Some(self.composer.choice);
            }
            scroll.clone()
        });
        let title = match menu {
            Popup::Provider => "Agents".to_owned(),
            Popup::Device => "Execution device".to_owned(),
            Popup::Model => format!(
                "{} · {}",
                provider_label(&self.composer.provider),
                self.executor().name
            ),
            _ if mention => "Add context".to_owned(),
            _ => "Commands".to_owned(),
        };
        let header = row()
            .h(px(26.))
            .px(px(8.))
            .gap(px(7.))
            .flex_shrink_0()
            .child(
                dim(title)
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(ACCENT)),
            )
            .child(space())
            .when(count > 0, |e| {
                e.child(dim(format!("{} / {count}", self.composer.choice + 1)))
            })
            .child(dim("↑ ↓  ·  Enter  ·  Esc").text_color(rgb(FAINT)));
        if count == 0 && !mention {
            return None;
        }
        let mut body = glass()
            .id("composer-picker")
            .occlude()
            .absolute()
            .left(px(0.))
            .bottom(relative(1.))
            .mb(px(8.))
            .w(px(width))
            .max_h(px(height))
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                this.popup = Popup::None;
                cx.notify()
            }))
            .child(header);
        let mut room = height - 44.;
        if menu == Popup::Model {
            body = body.child(self.fields.input("model").cleanable(true));
            room -= 40.;
            if self.busy("models") {
                body = body.child(dim("Discovering models…").px(px(8.)));
                room -= 20.;
            } else if self.composer.provider == "omp"
                && self.composer.models.iter().all(|id| id == "default")
            {
                body = body.child(
                    dim("Enter provider/model, add an API key or start a local model.")
                        .truncate()
                        .px(px(8.)),
                );
                room -= 20.;
            }
        }
        if count == 0 {
            return Some(
                body.child(
                    dim(if self.busy("boards") {
                        "Looking up cards…"
                    } else {
                        "No matching device, project or card"
                    })
                    .p(px(9.)),
                )
                .into_any_element(),
            );
        }
        let list = uniform_list(
            "picker-scroll",
            count,
            cx.processor(move |this, range: std::ops::Range<usize>, _, cx| {
                range
                    .map(|index| this.picker_item(&items[index], index, width, cx))
                    .collect()
            }),
        )
        .w_full()
        .h(px(room.min(count as f32 * 34.)))
        .track_scroll(&scroll);
        Some(body.child(list).into_any_element())
    }
    pub(super) fn composer_view(
        &mut self,
        width: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let compact = width < 625.;
        let tiny = width < 545.;
        let disabled = self.composer.field.read(cx).value().trim().is_empty()
            || self.composer.submitted.is_some();
        let running = self.messages.last().filter(|m| m.state == "running");
        let owned = self
            .thread()
            .and_then(|t| t.agent.as_ref())
            .is_some_and(|a| a.mine);
        let photos = self
            .composer
            .pictures
            .iter()
            .map(|(id, p)| (id.clone(), p.source.clone()))
            .collect::<HashMap<_, _>>();
        let weak = cx.weak_entity();
        let field = Textarea::new(&self.composer.field)
            .aria_label("Message")
            .appearance(false)
            .bordered(false)
            .text_size(px(15.))
            .line_height(px(23.))
            .token(move |ctx, _, _| {
                if let Some(photo) = photos.get(ctx.token().id().as_ref()) {
                    row()
                        .h(ctx.line_height())
                        .rounded(px(5.))
                        .overflow_hidden()
                        .bg(rgba(SELECT))
                        .gap(px(5.))
                        .pr(px(5.))
                        .child(
                            img(photo.clone())
                                .w(px(34.))
                                .h_full()
                                .object_fit(ObjectFit::Cover),
                        )
                        .child(dim(ctx.token().label().clone()).text_color(rgb(ACCENT)))
                        .into_any_element()
                } else {
                    row()
                        .h(ctx.line_height())
                        .px(px(4.))
                        .rounded(px(4.))
                        .bg(rgba(SELECT))
                        .child(label(format!("@{}", ctx.token().label())).text_color(rgb(ACCENT)))
                        .into_any_element()
                }
            })
            .on_token_click(cx.listener(
                |this, ev: &gpui::component::input::InlineTokenClickEvent, _, cx| {
                    if let Some(photo) = this.composer.pictures.get(ev.token().id().as_ref()) {
                        this.zoom = Some(photo.clone());
                        cx.notify()
                    }
                },
            ))
            .on_paste(move |item, w, cx| {
                let mut accepted = false;
                for part in item.entries() {
                    match part {
                        ClipboardEntry::Image(image) => {
                            let bytes = image.bytes.clone();
                            let owner = weak.clone();
                            accepted = true;
                            w.defer(cx, move |w, cx| {
                                let _ = owner.update(cx, |this, cx| {
                                    match Photo::from_bytes("Clipboard".into(), bytes) {
                                        Ok(p) => this.attach(p, w, cx),
                                        Err(e) => this.notify(e.to_string(), true, cx),
                                    }
                                });
                            });
                        }
                        ClipboardEntry::ExternalPaths(paths) => {
                            for path in paths.paths() {
                                let _ = weak.update(cx, |this, cx| {
                                    this.issue(json!({"op":"attach","path":path}), cx)
                                });
                            }
                            accepted = true;
                        }
                        _ => {}
                    }
                }
                accepted
            });
        let device = self.executor();
        let model = &self.composer.model;
        let tools = row()
            .w_full()
            .gap(px(if tiny { 0. } else { 3. }))
            .child(
                icon_button("attach", "Attach images", "paperclip")
                    .on_click(cx.listener(|this, _, w, cx| this.choose_path("attach", w, cx))),
            )
            .when(!tiny, |e| {
                e.child(
                    icon_button("mention", "Mention a device, repository or card", "at-sign")
                        .on_click(cx.listener(|this, _, w, cx| {
                            this.composer.field.update(cx, |s, cx| {
                                let prefix = if s.cursor() > 0
                                    && !s.value()[..s.cursor()].ends_with(char::is_whitespace)
                                {
                                    " @"
                                } else {
                                    "@"
                                };
                                s.insert(prefix, w, cx);
                                s.focus(w, cx)
                            });
                        })),
                )
            })
            .child(
                icon_button("commands", "Commands · /", "slash").on_click(cx.listener(
                    |this, _, w, cx| {
                        if this.composer.field.read(cx).value().is_empty() {
                            this.composer.field.update(cx, |field, cx| {
                                field.insert("/", w, cx);
                                field.focus(w, cx);
                            });
                        } else {
                            this.composer
                                .field
                                .update(cx, |field, cx| field.set_selected_range(0..0, cx));
                            this.popup(Popup::Mention, w, cx);
                        }
                    },
                )),
            )
            .child(div().h(px(15.)).w(px(1.)).mx(px(3.)).bg(rgba(LINE)))
            .child(
                control("provider", "Select agent")
                    .px(px(6.))
                    .gap(px(5.))
                    .when(self.composer.provider == "omp", |e| e.child(mark(15.)))
                    .when(self.composer.provider != "omp", |e| {
                        e.child(
                            glyph(provider_icon(&self.composer.provider), 15.)
                                .text_color(rgb(ACCENT)),
                        )
                    })
                    .child(provider_label(&self.composer.provider))
                    .child(glyph("chevron-down", 12.).text_color(rgb(FAINT)))
                    .on_click(cx.listener(|this, _, w, cx| this.popup(Popup::Provider, w, cx))),
            )
            .child(
                control("model-select", "Select model")
                    .px(px(6.))
                    .gap(px(4.))
                    .text_color(rgb(MUTED))
                    .when(tiny, |e| e.child(glyph("cpu", 15.)))
                    .when(!tiny, |e| {
                        e.child(if model == "default" {
                            "Default".to_owned()
                        } else {
                            short(model, if compact { 9 } else { 20 })
                        })
                    })
                    .child(glyph("chevron-down", 12.))
                    .on_click(cx.listener(|this, _, w, cx| this.popup(Popup::Model, w, cx))),
            )
            .child(space())
            .child(
                control("executor", "Select execution device")
                    .text_color(rgb(MUTED))
                    .px(px(6.))
                    .gap(px(6.))
                    .child(glyph("monitor", 15.))
                    .when(!tiny, |e| {
                        e.child(short(&device.name, if compact { 10 } else { 18 }))
                    })
                    .child(glyph("chevron-down", 12.))
                    .on_click(cx.listener(|this, _, w, cx| this.popup(Popup::Device, w, cx))),
            )
            .when(
                owned && running.is_some_and(|m| m.provider == "omp") && !disabled,
                |e| {
                    e.child(
                        send_button("steer-turn", "Guide the running agent · Enter", "arrow-up")
                            .on_click(cx.listener(|this, _, w, cx| this.submit(w, cx))),
                    )
                },
            )
            .child(if let Some(m) = running {
                let key = m.id.clone();
                if owned {
                    send_button("cancel-turn", "Stop this turn", "square").on_click(cx.listener(
                        move |this, _, _, cx| this.issue(json!({"op":"cancel","id":key}), cx),
                    ))
                } else {
                    icon_button("view-running", "View agent activity", "messages-square").on_click(
                        cx.listener(|this, _, w, cx| this.open_panel(Panel::Agents, w, cx)),
                    )
                }
            } else {
                send_button("send", "Send message · Enter", "arrow-up")
                    .when(disabled, |e| e.opacity(0.45).cursor_default())
                    .when(!disabled, |e| {
                        e.on_click(cx.listener(|this, _, w, cx| this.submit(w, cx)))
                    })
            });
        col()
            // GPUI dispatches bound input actions before raw key events. Catch them
            // here so navigation doesn't move the caret or insert a literal tab.
            .capture_action(cx.listener(|this, _: &MoveUp, w, cx| {
                this.picker_key("up", w, cx);
            }))
            .capture_action(cx.listener(|this, _: &MoveDown, w, cx| {
                this.picker_key("down", w, cx);
            }))
            .capture_action(cx.listener(|this, _: &IndentInline, w, cx| {
                this.picker_key("tab", w, cx);
            }))
            .capture_action(cx.listener(|this, _: &Escape, w, cx| {
                this.picker_key("escape", w, cx);
            }))
            .capture_action(cx.listener(|this, enter: &Enter, w, cx| {
                if !enter.shift {
                    this.picker_key("enter", w, cx);
                }
            }))
            .w_full()
            .items_center()
            .flex_shrink_0()
            .px(px(if compact { 14. } else { 32. }))
            .pt(px(9.))
            .pb(px(23.))
            .child(
                col()
                    .relative()
                    .w_full()
                    .max_w(px(822.))
                    .child(
                        col()
                            .w_full()
                            .rounded(px(20.))
                            .border_1()
                            .border_color(rgba(
                                if self.composer.field.focus_handle(cx).is_focused(w) {
                                    0xc9b5ff80
                                } else {
                                    0xffffff2c
                                },
                            ))
                            .bg(linear_gradient(
                                175.,
                                linear_color_stop(rgb(0x303041), 0.),
                                linear_color_stop(rgb(0x282835), 1.),
                            ))
                            .px(px(12.))
                            .pb(px(11.))
                            .pt(px(11.))
                            .gap(px(10.))
                            .child(div().px(px(2.)).child(field))
                            .child(tools),
                    )
                    .children(self.picker(width, w, cx)),
            )
    }
}
