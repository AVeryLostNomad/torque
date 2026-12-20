use super::*;

#[derive(Clone, Copy)]
enum Command {
    Prefix,
    Picker(Popup),
    Panel(Panel),
    Terminal,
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
        "Choose an agent and model",
        "cpu",
        Command::Picker(Popup::Model),
    ),
    (
        "/device",
        "Choose where to run",
        "monitor",
        Command::Picker(Popup::Device),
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
        Command::Terminal,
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
    Device(usize),
    Settings(usize),
    // `model` is "default" for the harness's own choice. `starred` rows are
    // the copies listed under Favorites.
    Model {
        provider: String,
        model: String,
        starred: bool,
    },
    CustomModel,
}
/// One row of a menu: a caption above a section, or a choice by index.
enum Line {
    Caption(String, String),
    Pick(usize),
}

// Harness order in the model menu. Torque's own agent groups its models by API.
const AGENTS: [&str; 4] = ["claude", "codex", "agy", "omp"];

/// The caption a model is listed under: one per harness, and for Torque's
/// built-in agent one per API provider (`anthropic/…`, `openrouter/…`).
fn section(provider: &str, model: &str) -> String {
    match (provider, model.split_once('/')) {
        ("omp", Some((api, _))) => format!("Torque · {api}"),
        ("omp", None) => "Torque".into(),
        ("claude", _) => "Claude Code".into(),
        ("codex", _) => "ChatGPT · Codex".into(),
        _ => provider_label(provider).into(),
    }
}
/// What a model is called inside its section when the harness gave it no name.
fn model_title(provider: &str, model: &str) -> String {
    if model == "default" {
        return format!("{} default", provider_label(provider));
    }
    match (provider, model.split_once('/')) {
        ("omp", Some((_, id))) => id.into(),
        _ => model.into(),
    }
}
fn favorite_key(provider: &str, model: &str) -> String {
    format!("{provider}:{model}")
}

struct Suggestion {
    value: String,
    label: String,
    detail: String,
    icon: &'static str,
}
impl Composer {
    pub(super) fn new(window: &mut Window, cx: &mut Context<Torque>) -> Self {
        let field = cx.new(|cx| {
            RichEditor::new(window, cx)
                .rows(2, 9)
                .font(".SystemUIFont", px(15.5), px(24.))
                .mono_font(MONO)
                .name("Message")
                .placeholder("Ask anything · / for commands · @ for context")
        });
        // Both hooks run while the editor is mid-event: anything that edits
        // it back is deferred to the end of that event.
        let owner = cx.weak_entity();
        let (viewer, menu) = (owner.clone(), owner.clone());
        field.update(cx, |field, _| {
            // While a menu is open, the arrows, Tab, Enter and Escape drive it.
            field.intercept(move |key, window, cx| {
                menu.update(cx, |this, cx| this.picker_key(key, window, cx))
                    .unwrap_or(false)
            });
            field.on_paste(move |item, window, cx| {
                let mut accepted = false;
                for part in item.entries() {
                    match part {
                        ClipboardEntry::Image(image) => {
                            let (bytes, owner) = (image.bytes.clone(), owner.clone());
                            accepted = true;
                            window.defer(cx, move |window, cx| {
                                let _ = owner.update(cx, |this, cx| {
                                    match Photo::from_bytes("Clipboard".into(), bytes) {
                                        Ok(photo) => this.attach(photo, window, cx),
                                        Err(error) => this.notify(error.to_string(), true, cx),
                                    }
                                });
                            });
                        }
                        ClipboardEntry::ExternalPaths(paths) => {
                            for path in paths.paths() {
                                let _ = owner.update(cx, |this, cx| {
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
            field.on_atom_click(move |atom, _, cx| {
                let id = atom.id.clone();
                let _ = viewer.update(cx, |this, cx| {
                    if let Some(photo) = this.composer.pictures.get(id.as_ref()) {
                        this.zoom = Some(photo.clone());
                        cx.notify()
                    }
                });
            });
        });
        cx.subscribe_in(
            &field,
            window,
            |this, field, event, window, cx| match event {
                EditorEvent::Submit => this.submit(window, cx),
                EditorEvent::Change => {
                    let field = field.read(cx);
                    // A picture deleted from the text is no longer attached.
                    let atoms = field.atoms();
                    this.composer
                        .pictures
                        .retain(|id, _| atoms.iter().any(|atom| atom.id.as_ref() == id));
                    let mention = mention_range(field).is_some();
                    let command = slash_query(field.text(), field.cursor()).is_some_and(|query| {
                        commands(query, this.composer.provider == "omp")
                            .next()
                            .is_some()
                    });
                    if mention || command {
                        this.popup = Popup::Mention;
                        this.shown_popup = Popup::Mention;
                        this.composer.choice = 0;
                        if mention
                            && !this.board.loaded
                            && !this.busy("boards")
                            && this.project().is_some_and(|p| p.repo.is_some())
                        {
                            this.issue(json!({"op":"boards","cached":true}), cx)
                        }
                    } else if matches!(this.popup, Popup::Mention | Popup::Device) {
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
            catalog: HashMap::new(),
            catalog_device: String::new(),
            device: String::new(),
            choice: 0,
            submitted: None,
            outgoing: None,
        }
    }
}
fn mention_range(field: &RichEditor) -> Option<std::ops::Range<usize>> {
    let text = field.text();
    let end = field.cursor();
    let prefix = text.get(..end)?;
    let start = prefix.rfind('@')?;
    if start > 0 && !prefix[..start].ends_with(char::is_whitespace)
        || prefix[start..].contains(char::is_whitespace)
        || field.atoms().iter().any(|a| a.range.contains(&start))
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
        let document = self.composer.field.read(cx).document();
        let mut pictures = std::mem::take(&mut self.composer.pictures);
        if !document.text.is_empty() {
            pictures.retain(|id, _| document.atoms.iter().any(|a| a.id.as_ref() == id));
            self.composer
                .drafts
                .insert(current, Draft { document, pictures });
        }
        let draft = self
            .composer
            .drafts
            .remove(&draft_key(next))
            .unwrap_or_default();
        self.composer.pictures = draft.pictures;
        self.composer.field.update(cx, |field, cx| {
            field.set_document(draft.document, window, cx)
        });
    }
    pub(super) fn sent(
        &mut self,
        project: String,
        thread: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.composer.outgoing = None;
        if let Some((from, prompt)) = self.composer.submitted.take() {
            self.composer.drafts.remove(&from);
            if project == self.workspace.project
                && thread == self.workspace.thread
                && self.composer.field.read(cx).text() == prompt
            {
                self.composer
                    .field
                    .update(cx, |s, cx| s.set_text("", window, cx));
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
            .atoms()
            .iter()
            .filter(|a| a.id.starts_with("photo-"))
            .count()
            >= 12
        {
            self.notify("Attach up to 12 images at once.", true, cx);
            return;
        }
        self.composer.next += 1;
        let name = format!("Image {}", self.composer.next);
        let key = format!("photo-{}", self.composer.next);
        // The picture itself is shown in the message box; `[Image N]` is what
        // the prompt says in its place.
        let kind = AtomKind::Image {
            source: photo.source.clone(),
            width: photo.width,
            height: photo.height,
        };
        self.composer.field.update(cx, |field, cx| {
            field.insert_atom(
                None,
                key.clone(),
                &format!("[{name}]"),
                name,
                kind,
                window,
                cx,
            );
            field.focus(window, cx);
        });
        self.composer.pictures.insert(key, photo);
        cx.notify();
    }
    fn suggestions(&self, cx: &App) -> Vec<Suggestion> {
        let input = self.composer.field.read(cx);
        let Some(range) = mention_range(input) else {
            return vec![];
        };
        let needle = input.text()[range.start + 1..range.end].to_lowercase();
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
            if project.hidden != Some(true) && project.repo.is_some() {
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
        let label = short(&s.label, 38);
        self.composer.field.update(cx, |field, cx| {
            field.insert_atom(
                Some(range),
                s.value.clone(),
                &s.value,
                label,
                AtomKind::Chip,
                window,
                cx,
            );
            field.insert(" ", window, cx);
            field.focus(window, cx);
        });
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
            let text = field.text().to_owned();
            let end = field.cursor();
            let typed = slash_query(&text, end).is_some_and(|query| name.starts_with(query));
            let prefix = matches!(action, Command::Prefix);
            if clear || !prefix && (text.trim() == name || typed && text[end..].trim().is_empty()) {
                field.set_text("", w, cx);
            } else if prefix || typed {
                let end = if typed {
                    end + usize::from(text[end..].starts_with(' '))
                } else {
                    0
                };
                // Replace just the query. Reconstructing the value loses image and mention spans.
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
                    field.replace_range(0..end, &insert, w, cx);
                    field.select(cursor..cursor, cx);
                } else {
                    field.replace_range(0..end, "", w, cx);
                }
            }
            field.focus(w, cx);
        });
        match action {
            Command::Prefix => {}
            Command::Picker(menu) => self.popup(menu, w, cx),
            Command::Panel(panel) => self.open_panel(panel, w, cx),
            Command::Terminal => {
                if !self.dock {
                    self.toggle_dock(w, cx)
                }
            }
            Command::Clear => self.composer.pictures.clear(),
            Command::New => self.issue(json!({"op":"new"}), cx),
            Command::Attach => self.choose_path("attach", w, cx),
            Command::Sidebar => self.toggle_slim(cx),
        }
        cx.notify();
    }

    fn choose(&mut self, pick: &Pick, w: &mut Window, cx: &mut Context<Self>) {
        match pick {
            Pick::Command(cmd) => return self.run_command(cmd, w, cx),
            Pick::Mention(s) => return self.complete_mention(s, w, cx),
            Pick::Device(index) => {
                let d = &self.workspace.devices[*index];
                if !self.usable(d) {
                    return;
                }
                self.composer.device.clone_from(&d.id);
            }
            Pick::Settings(tab) => {
                self.account.tab = *tab;
                return self.open_panel(Panel::Settings, w, cx);
            }
            Pick::Model {
                provider, model, ..
            } => {
                self.composer.provider.clone_from(provider);
                self.composer.model.clone_from(model);
            }
            Pick::CustomModel => {
                self.composer.model = self.fields.get("model", cx).trim().to_owned()
            }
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

    pub(super) fn picker_key(&mut self, key: &str, w: &mut Window, cx: &mut Context<Self>) -> bool {
        if !self.popup.composer() || !matches!(key, "up" | "down" | "tab" | "enter" | "escape") {
            return false;
        }
        if key == "escape" {
            self.popup = Popup::None;
            self.composer.field.update(cx, |s, cx| s.focus(w, cx));
        } else {
            let picks = self.picks(self.popup, cx);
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
                && self.composer.field.read(cx).text().trim() == cmd.0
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
        let text = self.composer.field.read(cx).text().to_owned();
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
        // In the order they appear in the text, which is how the prompt refers to them.
        let attached = field
            .atoms()
            .iter()
            .filter_map(|atom| self.composer.pictures.get(atom.id.as_ref()))
            .collect::<Vec<_>>();
        let images = attached
            .iter()
            .map(|photo| photo.wire())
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
        // Show the turn at once; the stored messages replace it when they arrive.
        self.composer.outgoing = Some(Outgoing {
            project: self.workspace.project.clone(),
            thread: self.workspace.thread.clone(),
            prompt: prompt.clone(),
            pictures: attached.into_iter().cloned().collect(),
        });
        self.chat_scroll.scroll_to_bottom();
        self.popup = Popup::None;
        let device = if self.project().is_some_and(|p| p.local) {
            &self.workspace.hardware.id
        } else {
            &self.composer.device
        };
        self.issue(json!({"op":"send","prompt":prompt,"provider":self.composer.provider,"model":self.composer.model,"device":device,"images":images,"project":self.workspace.project}),cx);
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
            _ => 0,
        };
        if self.popup == Popup::Model {
            self.fields.set("model", "", w, cx);
            self.fields.focus("model", w, cx);
            self.composer.choice = self
                .picks(Popup::Model, cx)
                .iter()
                .position(|pick| {
                    matches!(pick, Pick::Model { provider, model, .. }
                        if *provider == self.composer.provider && *model == self.composer.model)
                })
                .unwrap_or(0);
            // The cached catalog is shown immediately; this refreshes it underneath.
            self.issue(json!({"op":"models","device":self.executor().id}), cx);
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
    pub(super) fn usable(&self, device: &Device) -> bool {
        device.id == self.workspace.hardware.id
            || device.online && device.accepting && self.project().is_some_and(|p| !p.local)
    }
    /// The name and description a harness gave one of its models.
    fn model_row(&self, provider: &str, model: &str) -> Option<&ModelRow> {
        self.composer
            .catalog
            .get(provider)?
            .iter()
            .find(|row| row.id == model)
    }
    /// What the composer and the menu call a model: the harness's own name
    /// for it ("Opus 5.5") when it has one.
    fn model_name(&self, provider: &str, model: &str) -> String {
        match self.model_row(provider, model) {
            Some(row) if !row.name.is_empty() && row.name != row.id && model != "default" => {
                row.name.clone()
            }
            _ => model_title(provider, model),
        }
    }
    fn toggle_favorite(&mut self, key: String, cx: &mut Context<Self>) {
        self.update_prefs(
            |prefs| match prefs.favorites.iter().position(|k| k == &key) {
                Some(index) => {
                    prefs.favorites.remove(index);
                }
                None => prefs.favorites.push(key),
            },
            cx,
        )
    }
    /// Every model of every installed harness, best match first when searching.
    fn models(&self, cx: &App) -> Vec<Pick> {
        let text = self.fields.get("model", cx);
        let query = fuzzy::query(&text);
        let installed = &self.executor().providers;
        let fallback = [ModelRow {
            id: "default".into(),
            ..Default::default()
        }];
        let mut found = Vec::new();
        for (rank, provider) in AGENTS.into_iter().enumerate() {
            if provider != "omp" && !installed.iter().any(|p| p == provider) {
                continue;
            }
            let models = self
                .composer
                .catalog
                .get(provider)
                .map_or(&fallback[..], Vec::as_slice);
            for (index, row) in models.iter().enumerate() {
                let model = &row.id;
                let title = section(provider, model);
                let key = if query.is_empty() {
                    (0, 0, 0)
                } else {
                    // Search what is displayed: the section, the name, then the id.
                    let name = if model == "default" { "default" } else { model };
                    let Some(score) =
                        query.score(&format!("{title} {provider} {} {name}", row.name))
                    else {
                        continue;
                    };
                    (query.tier(model), (score / 10.).round() as i32, model.len())
                };
                found.push((key, rank, index, title, provider, model));
            }
        }
        // The harness in use leads an unfiltered menu.
        let current = |provider: &str| provider != self.composer.provider;
        found.sort_by(|a, b| (a.0, current(a.4), a.1, a.2).cmp(&(b.0, current(b.4), b.1, b.2)));
        // Keep a section together, placed where its best match ranks.
        let mut sections = Vec::<&str>::new();
        for entry in &found {
            if !sections.contains(&entry.3.as_str()) {
                sections.push(&entry.3)
            }
        }
        let mut picks = Vec::with_capacity(found.len() + 2);
        // Starred models lead the menu, in the order they were starred. While
        // searching they stay in their sections, where the ranking put them.
        if query.is_empty() {
            for key in &self.prefs().favorites {
                if let Some(entry) = found
                    .iter()
                    .find(|entry| &favorite_key(entry.4, entry.5) == key)
                {
                    picks.push(Pick::Model {
                        provider: entry.4.to_owned(),
                        model: entry.5.clone(),
                        starred: true,
                    })
                }
            }
        }
        for name in sections {
            for entry in found.iter().filter(|entry| entry.3 == name) {
                picks.push(Pick::Model {
                    provider: entry.4.to_owned(),
                    model: entry.5.clone(),
                    starred: false,
                })
            }
        }
        let typed = text.trim();
        if !typed.is_empty()
            && !typed.contains(char::is_whitespace)
            && !picks
                .iter()
                .any(|pick| matches!(pick, Pick::Model { model, .. } if model == typed))
        {
            picks.push(Pick::CustomModel)
        }
        picks.push(Pick::Settings(2));
        picks
    }
    fn picks(&self, menu: Popup, cx: &App) -> Vec<Pick> {
        match menu {
            Popup::Mention => {
                let field = self.composer.field.read(cx);
                if mention_range(field).is_some() {
                    self.suggestions(cx)
                        .into_iter()
                        .map(|s| Pick::Mention(Box::new(s)))
                        .collect()
                } else {
                    let text = field.text();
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
            Popup::Device => (0..self.workspace.devices.len())
                .map(Pick::Device)
                .chain([Pick::Settings(1)])
                .collect(),
            Popup::Model => self.models(cx),
            _ => vec![],
        }
    }
    /// Menu rows: picks, with a caption wherever the model section changes.
    fn lines(&self, picks: &[Pick]) -> Vec<Line> {
        let mut lines = Vec::with_capacity(picks.len() + 8);
        let mut last = String::new();
        for (index, pick) in picks.iter().enumerate() {
            if let Pick::Model {
                provider,
                model,
                starred,
            } = pick
            {
                let (name, icon) = if *starred {
                    ("Favorites".to_owned(), String::new())
                } else {
                    (section(provider, model), provider.clone())
                };
                if name != last {
                    lines.push(Line::Caption(name.clone(), icon));
                    last = name;
                }
            } else if !last.is_empty() {
                lines.push(Line::Caption("More".into(), String::new()));
                last.clear();
            }
            lines.push(Line::Pick(index));
        }
        lines
    }

    fn picker_item(
        &self,
        menu: Popup,
        pick: &Pick,
        index: usize,
        width: f32,
        cx: &mut Context<Self>,
    ) -> Control {
        let selected = index == self.composer.choice;
        let mut checked = false;
        let mut enabled = true;
        let mut tone = MUTED;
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
            Pick::Model {
                provider,
                model,
                starred,
            } => {
                checked = *provider == self.composer.provider && *model == self.composer.model;
                tone = provider_tone(provider);
                let name = self.model_name(provider, model);
                let row = self.model_row(provider, model);
                // Show the exact id beside a friendly name, then what it is for.
                let mut detail = Vec::new();
                if model != "default" && name != *model && !model.ends_with(&name) {
                    detail.push(model.clone());
                }
                if *starred {
                    detail.push(section(provider, model));
                } else if let Some(text) = row.map(|r| &r.detail).filter(|d| !d.is_empty()) {
                    detail.push(text.clone());
                } else if model == "default" {
                    detail.push("Let the harness choose".into());
                }
                (
                    format!(
                        "model-{}{provider}-{model}",
                        if *starred { "fav-" } else { "" }
                    ),
                    name,
                    provider_icon(provider),
                    detail.join(" · "),
                )
            }
            Pick::CustomModel => (
                "custom-model".into(),
                format!("Use “{}”", self.fields.get("model", cx).trim()),
                "corner-down-left",
                format!("Custom ID · {}", provider_label(&self.composer.provider)),
            ),
        };
        let command = matches!(pick, Pick::Command(_));
        control(id, title.clone())
            .w_full()
            .h(px(40.))
            .px(px(7.))
            .gap(px(11.))
            .rounded(px(14.))
            .aria_selected(selected)
            .when(selected, picked)
            .child(
                row()
                    .size(px(28.))
                    .flex_shrink_0()
                    .justify_center()
                    .rounded(px(9.))
                    .bg(rgba(TINT))
                    .border_1()
                    .border_color(rgba(if selected { 0xffe60066 } else { 0 }))
                    .child(glyph(icon, 15.).text_color(rgb(if selected { ACCENT } else { tone }))),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .max_w(relative(0.62))
                    .truncate()
                    .text_color(rgb(FG))
                    .when(command || matches!(pick, Pick::Model { .. }), |el| {
                        el.font_family(MONO).text_size(px(12.5))
                    })
                    .child(title),
            )
            .child(
                dim(detail)
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .max_w(px((width - 190.).max(60.))),
            )
            .when(checked, |item| {
                item.child(glyph("check", 14.).text_color(rgb(MINT)))
            })
            .when_some(
                match pick {
                    Pick::Model {
                        provider, model, ..
                    } => Some(favorite_key(provider, model)),
                    _ => None,
                },
                |item, key| {
                    let starred = self.prefs().favorites.contains(&key);
                    let group = SharedString::from(format!("star-{index}"));
                    // A press on the star must not also choose the model.
                    item.group(group.clone()).child(
                        div()
                            .flex_shrink_0()
                            .when(!starred, |el| {
                                el.opacity(0.).group_hover(group, |s| s.opacity(1.))
                            })
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .child(
                                icon_button(
                                    format!("star-{index}"),
                                    if starred {
                                        "Remove from favorites"
                                    } else {
                                        "Add to favorites"
                                    },
                                    "star",
                                )
                                .size(px(26.))
                                .when(starred, |el| el.text_color(rgb(ACCENT)))
                                .on_click(cx.listener(
                                    move |this, _, _, cx| this.toggle_favorite(key.clone(), cx),
                                )),
                            ),
                    )
                },
            )
            .when(selected && enabled, |item| {
                item.child(kbd(if command && menu == Popup::Mention {
                    "tab"
                } else {
                    "↵"
                }))
            })
            .when(!enabled, |item| item.opacity(0.5).cursor_default())
            .when(enabled, |item| {
                item.on_click(cx.listener(move |this, _, w, cx| {
                    if let Some(pick) = this.picks(this.shown_popup, cx).get(index) {
                        this.choose(pick, w, cx);
                    }
                }))
            })
    }

    fn picker(&mut self, width: f32, w: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let open = self.popup.composer();
        let shown = reveal("composer-menu", open, 220, w, cx);
        let menu = self.shown_popup;
        if shown <= 0.001 || !menu.composer() {
            return None;
        }
        let width = (width - 24.).min(if menu == Popup::Model { 560. } else { 480. });
        let input = self.composer.field.read(cx);
        let lines = ((input.height().as_f32() / 24.) as usize).clamp(2, 9);
        let height =
            (w.viewport_size().height.as_f32() - TOP - 170. - 24. * lines as f32).clamp(170., 420.);
        let query = match menu {
            Popup::Model => self.fields.get("model", cx),
            Popup::Mention => input.cursor().to_string(),
            _ => String::new(),
        };
        let mention = menu == Popup::Mention && mention_range(input).is_some();
        let items = self.picks(menu, cx);
        let count = items.len();
        if count == 0 && !mention {
            return None;
        }
        let rows = self.lines(&items);
        let state = w.use_state(cx, |_, _| {
            (menu, String::new(), None, UniformListScrollHandle::new())
        });
        let scroll = state.update(cx, |(last_menu, last_query, last_choice, scroll), _| {
            if menu != *last_menu || *last_query != query {
                if menu == Popup::Model && *last_menu == menu {
                    self.composer.choice = 0;
                }
                *last_query = query;
                *last_menu = menu;
                *last_choice = None;
            }
            self.composer.choice = self.composer.choice.min(count.saturating_sub(1));
            if count > 0 && *last_choice != Some(self.composer.choice) {
                let line = rows
                    .iter()
                    .position(|line| matches!(line, Line::Pick(i) if *i == self.composer.choice))
                    .unwrap_or(0);
                // Keep a section's caption in view with its first model.
                let line = if line > 0 && matches!(rows[line - 1], Line::Caption(..)) {
                    line - 1
                } else {
                    line
                };
                scroll.scroll_to_item(line, ScrollStrategy::Nearest);
                *last_choice = Some(self.composer.choice);
            }
            scroll.clone()
        });
        let title = match menu {
            Popup::Device => "Run on".to_owned(),
            Popup::Model => format!("Models on {}", self.executor().name),
            _ if mention => "Add context".to_owned(),
            _ => "Commands".to_owned(),
        };
        let header = row()
            .h(px(28.))
            .px(px(9.))
            .gap(px(8.))
            .flex_shrink_0()
            .child(eyebrow(title).text_color(rgb(ACCENT)))
            .child(space())
            .when(menu == Popup::Model && self.busy("models"), |e| {
                e.child(dim("Refreshing…").text_size(px(11.)))
            })
            .when(count > 0, |e| {
                e.child(
                    dim(format!("{} / {count}", self.composer.choice + 1))
                        .font_family(MONO)
                        .text_size(px(10.5))
                        .text_color(rgb(FAINT)),
                )
            });
        let mut body = glass()
            .id("composer-picker")
            .occlude()
            .absolute()
            .left(px(0.))
            .bottom(relative(1.))
            .mb(px(8. - (1. - shown) * 10.))
            .opacity(shown)
            .w(px(width))
            .max_h(px(height))
            .rounded(px(24.))
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                if this.popup.composer() {
                    this.popup = Popup::None;
                    cx.notify()
                }
            }))
            .child(header);
        let mut room = height - 46.;
        if menu == Popup::Model {
            body = body.child(
                row()
                    .mx(px(3.))
                    .mb(px(4.))
                    .pl(px(11.))
                    .pr(px(6.))
                    .h(px(36.))
                    .flex_shrink_0()
                    .rounded_full()
                    .bg(rgba(WELL))
                    .border_1()
                    .border_color(rgba(LINE))
                    .gap(px(6.))
                    .child(glyph("search", 14.).text_color(rgb(MUTED)))
                    .child(
                        div().flex_1().child(
                            self.fields
                                .input("model")
                                .appearance(false)
                                .bordered(false)
                                .cleanable(true),
                        ),
                    ),
            );
            room -= 44.;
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
        let total = rows.len();
        let list = uniform_list(
            "picker-scroll",
            total,
            cx.processor(move |this, range: std::ops::Range<usize>, _, cx| {
                range
                    .map(|line| match &rows[line] {
                        Line::Caption(name, provider) => row()
                            .h(px(40.))
                            .px(px(9.))
                            .pt(px(14.))
                            .gap(px(7.))
                            .when(!provider.is_empty(), |el| {
                                el.child(
                                    glyph(provider_icon(provider), 12.)
                                        .text_color(rgb(provider_tone(provider))),
                                )
                            })
                            .child(eyebrow(name))
                            .into_any_element(),
                        Line::Pick(index) => this
                            .picker_item(menu, &items[*index], *index, width, cx)
                            .into_any_element(),
                    })
                    .collect()
            }),
        )
        .w_full()
        .h(px(room.min(total as f32 * 40.)))
        .track_scroll(&scroll);
        Some(body.child(list).into_any_element())
    }
    pub(super) fn composer_view(
        &mut self,
        width: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let compact = width < 640.;
        let tiny = width < 520.;
        let disabled = self.composer.field.read(cx).text().trim().is_empty()
            || self.composer.submitted.is_some();
        let running = self.messages.last().filter(|m| m.state == "running");
        let owned = self
            .thread()
            .and_then(|t| t.agent.as_ref())
            .is_some_and(|a| a.mine);
        let device = self.executor();
        let provider = self.composer.provider.as_str();
        let model = self.composer.model.as_str();
        let menu_open = self.popup.composer();
        let tools = row()
            .w_full()
            .gap(px(if tiny { 0. } else { 2. }))
            .child(
                ghost("attach", "Attach images", "paperclip")
                    .on_click(cx.listener(|this, _, w, cx| this.choose_path("attach", w, cx))),
            )
            .child(
                ghost("commands", "Commands · /", "slash").on_click(cx.listener(
                    |this, _, w, cx| {
                        if this.composer.field.read(cx).is_empty() {
                            this.composer.field.update(cx, |field, cx| {
                                field.insert("/", w, cx);
                                field.focus(w, cx);
                            });
                        } else {
                            this.composer
                                .field
                                .update(cx, |field, cx| field.select(0..0, cx));
                            this.popup(Popup::Mention, w, cx);
                        }
                    },
                )),
            )
            .when(!tiny, |e| {
                e.child(
                    ghost("mention", "Mention a device, repository or card", "at-sign").on_click(
                        cx.listener(|this, _, w, cx| {
                            this.composer.field.update(cx, |s, cx| {
                                let prefix = if s.cursor() > 0
                                    && !s.text()[..s.cursor()].ends_with(char::is_whitespace)
                                {
                                    " @"
                                } else {
                                    "@"
                                };
                                s.insert(prefix, w, cx);
                                s.focus(w, cx)
                            });
                        }),
                    ),
                )
            })
            .child(
                control("model-select", "Choose agent and model")
                    .h(px(34.))
                    .pl(px(9.))
                    .pr(px(10.))
                    .ml(px(4.))
                    .gap(px(7.))
                    .rounded_full()
                    .bg(rgba(TINT))
                    .when(self.popup == Popup::Model, picked)
                    .child(
                        glyph(provider_icon(provider), 15.)
                            .text_color(rgb(provider_tone(provider))),
                    )
                    .when(!tiny, |e| {
                        e.child(
                            div()
                                .text_color(rgb(FG))
                                .font_weight(FontWeight::MEDIUM)
                                .child(provider_label(provider)),
                        )
                    })
                    .when(model != "default" && !compact, |e| {
                        let name = self.model_name(provider, model);
                        e.child(
                            dim(short(name.rsplit('/').next().unwrap_or(&name), 24))
                                .font_family(MONO)
                                .text_size(px(11.5)),
                        )
                    })
                    .child(glyph("chevron-down", 12.).text_color(rgb(FAINT)))
                    .on_click(cx.listener(|this, _, w, cx| this.popup(Popup::Model, w, cx))),
            )
            .child(
                control("executor", "Choose where this runs")
                    .h(px(34.))
                    .px(px(9.))
                    .gap(px(6.))
                    .rounded_full()
                    .text_color(rgb(MUTED))
                    .when(self.popup == Popup::Device, picked)
                    .child(glyph("monitor", 15.))
                    .when(!compact, |e| e.child(short(&device.name, 18)))
                    .on_click(cx.listener(|this, _, w, cx| this.popup(Popup::Device, w, cx))),
            )
            .child(space())
            .when(!compact, |e| {
                e.child(
                    row()
                        .gap(px(5.))
                        .mr(px(8.))
                        .text_size(px(11.))
                        .text_color(rgb(FAINT))
                        .children(
                            if menu_open {
                                [("↑↓", "choose"), ("↵", "take"), ("esc", "close")]
                            } else {
                                [("↵", "send"), ("⇧↵", "new line"), ("/", "commands")]
                            }
                            .into_iter()
                            .flat_map(|(key, hint)| [kbd(key), div().mr(px(4.)).child(hint)]),
                        ),
                )
            })
            .when(
                owned && running.is_some_and(|m| m.provider == "omp") && !disabled,
                |e| {
                    e.child(
                        send_button(
                            "steer-turn",
                            "Guide the running agent · Enter",
                            "arrow-up",
                            SendState::Ready,
                        )
                        .mr(px(4.))
                        .on_click(cx.listener(|this, _, w, cx| this.submit(w, cx))),
                    )
                },
            )
            .child(if let Some(m) = running {
                let key = m.id.clone();
                if owned {
                    send_button("cancel-turn", "Stop this turn", "square", SendState::Stop)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.issue(json!({"op":"cancel","id":key}), cx)
                        }))
                } else {
                    ghost(
                        "view-running",
                        "Someone else's turn is running",
                        "loader-circle",
                    )
                }
            } else {
                send_button(
                    "send",
                    "Send message · Enter",
                    "arrow-up",
                    if disabled {
                        SendState::Off
                    } else {
                        SendState::Ready
                    },
                )
                .when(!disabled, |e| {
                    e.on_click(cx.listener(|this, _, w, cx| this.submit(w, cx)))
                })
            });
        let focus = reveal(
            "composer-focus",
            self.composer.field.focus_handle(cx).is_focused(w),
            350,
            w,
            cx,
        );
        let mut shadows = lift();
        shadows.push(halo(CYAN, 0.3 * focus));
        col()
            .w_full()
            .items_center()
            .flex_shrink_0()
            .px(px(if compact { 2. } else { 12. }))
            .pb(px(4.))
            .child(
                col()
                    .relative()
                    .w_full()
                    .max_w(px(896.))
                    .child(
                        pane()
                            .w_full()
                            .rounded(px(28.))
                            .border_color(if focus > 0.01 {
                                rgba(0x00e5ff00 | (0x17 + (focus * 96.) as u32))
                            } else {
                                rgba(LINE)
                            })
                            .shadow(shadows)
                            .pt(px(2.))
                            .px(px(6.))
                            .pb(px(6.))
                            .child(
                                div()
                                    .px(px(13.))
                                    .pt(px(12.))
                                    .pb(px(6.))
                                    .child(self.composer.field.clone()),
                            )
                            .child(tools),
                    )
                    .children(self.picker(width, w, cx)),
            )
    }
}
