use super::*;
use flow::{Flow, Key, Placed, ROW, View, Who};
use gpui::{
    base::input::{IndentInline, MoveDown, MoveLeft, MoveRight, MoveUp},
    component::{Icon, tooltip::Tooltip},
};
use std::hash::{DefaultHasher, Hash, Hasher};

mod context;
pub(super) use context::ContextMenu;
use context::{Kind, Suggestion};
mod flow;

#[derive(Clone, Copy)]
enum Command {
    Prefix,
    Picker(Popup),
    Panel(Panel),
    Terminal,
    New,
    Clear,
    ClearDraft,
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
        "Save in History and clear the conversation",
        "eraser",
        Command::Clear,
    ),
    (
        "/clear draft",
        "Clear unsent text and attachments only",
        "eraser",
        Command::ClearDraft,
    ),
    (
        "/history",
        "View and restore saved conversations",
        "clock",
        Command::Panel(Panel::History),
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

#[derive(Clone)]
enum Mark {
    Provider(String),
    Context(Kind),
}

#[derive(Clone)]
enum Pick {
    Command(&'static Shortcut),
    Mention(Rc<Suggestion>),
    Device(usize),
    Settings(usize),
    // `model` is "default" for the harness's own choice. A starred or lately
    // used model is listed again under Favorites or Recent.
    Model {
        provider: String,
        model: String,
        group: Group,
    },
    /// A heading is a row too: the cursor stops on it to fold its section.
    Section {
        key: String,
        title: String,
        mark: Mark,
        count: usize,
        open: bool,
    },
    /// A model id typed into the search box that no harness lists.
    CustomModel(String),
}
/// Which part of the model menu a row belongs to.
#[derive(Clone, Copy, PartialEq, Debug, Hash)]
enum Group {
    Favorites,
    Recent,
    Section,
}
/// One row of a menu: a caption above a section, or a choice by index.
enum Line {
    Caption(String, Option<Icon>),
    Pick(usize),
}
/// A row that left the menu, kept as it was while it goes.
enum Left {
    Caption(String, Option<Icon>),
    Pick(Pick),
}
/// The index a row that left is drawn with: it is no choice any more.
const GONE: usize = usize::MAX;

fn hashed(part: impl Hash) -> Key {
    let mut hasher = DefaultHasher::new();
    part.hash(&mut hasher);
    hasher.finish()
}
/// The key of one listing of a model. A model starred or lately used is
/// listed more than once, and each listing is a row of its own.
fn listing(group: Group, provider: &str, model: &str) -> Key {
    hashed((0u8, group, provider, model))
}
fn heading_row(section: &str) -> Key {
    hashed((1u8, section))
}
impl Line {
    /// What the row is, whatever line it is on: the menu's motion follows
    /// each row by it from one frame to the next.
    fn key(&self, picks: &[Pick]) -> Key {
        match self {
            Self::Caption(name, _) => hashed((2u8, name)),
            Self::Pick(index) => match &picks[*index] {
                Pick::Model {
                    provider,
                    model,
                    group,
                } => listing(*group, provider, model),
                Pick::Section { key, .. } => heading_row(key),
                Pick::Command(command) => hashed((3u8, command.0)),
                Pick::Mention(s) => s.key(),
                Pick::Device(device) => hashed((5u8, device)),
                Pick::Settings(page) => hashed((6u8, page)),
                Pick::CustomModel(_) => hashed(7u8),
            },
        }
    }
}
/// Menu rows: picks, with a caption wherever the model section changes and
/// no heading of its own already says so.
fn line_up(picks: &[Pick]) -> Vec<Line> {
    let mut lines = Vec::with_capacity(picks.len() + 8);
    let mut last = String::new();
    let stock = |name: &'static str| glyph(name, 12.).text_color(rgb(FAINT));
    for (index, pick) in picks.iter().enumerate() {
        match pick {
            Pick::Section { title, .. } => last.clone_from(title),
            Pick::Mention(s) => {
                if last != s.kind.title() {
                    last = s.kind.title().into();
                    lines.push(Line::Caption(last.clone(), Some(stock(s.kind.icon()))));
                }
            }
            Pick::Model {
                provider,
                model,
                group,
            } => {
                let (name, icon) = match group {
                    Group::Favorites => ("Favorites".to_owned(), stock("star")),
                    Group::Recent => ("Recent".to_owned(), stock("clock")),
                    Group::Section => (section(provider, model), provider_glyph(provider, 12.)),
                };
                if name != last {
                    lines.push(Line::Caption(name.clone(), Some(icon)));
                    last = name;
                }
            }
            _ if !last.is_empty() => {
                lines.push(Line::Caption("More".into(), None));
                last.clear();
            }
            _ => {}
        }
        lines.push(Line::Pick(index));
    }
    lines
}
fn caption(name: &str, icon: Option<Icon>) -> AnyElement {
    row()
        .h(px(ROW))
        .px(px(9.))
        .pt(px(14.))
        .gap(px(7.))
        .children(icon)
        .child(eyebrow(name))
        .into_any_element()
}
/// Puts a row at its place in the list: faded, cut down to the gap it shows
/// in, or on the card of a row in flight. `id` goes with the row from line
/// to line, so what is under the pointer stays the same row.
fn seat<T>(id: impl Into<ElementId>, placed: &Placed<T>, body: AnyElement) -> AnyElement {
    let row = div().absolute().left_0().w_full().h(px(ROW));
    let Some((top, bottom)) = placed.clip else {
        let card = (placed.lift > 0.).then(|| {
            div()
                .absolute()
                .size_full()
                .rounded(px(14.))
                .bg(rgb(0x1f222b))
                .border_1()
                .border_color(rgba(LINE_STRONG))
                .shadow(glow(0x000000, 0x99))
                .opacity(placed.lift)
        });
        return row
            .id(id)
            .top(px(placed.y))
            .opacity(placed.alpha)
            .children(card)
            .child(body)
            .into_any_element();
    };
    div()
        .id(id)
        .absolute()
        .left_0()
        .w_full()
        .top(px(top))
        .h(px(bottom - top))
        .overflow_hidden()
        .opacity(placed.alpha)
        .child(row.top(px(placed.y - top)).child(body))
        .into_any_element()
}

// Harness order in the model menu. Torque's own agent groups its models by API.
const AGENTS: [&str; 4] = ["claude", "codex", "agy", "omp"];

/// The caption a model is listed under: one per harness, and for Torque's
/// built-in agent one per API provider (`anthropic/…`, `openrouter/…`).
pub(super) fn section(provider: &str, model: &str) -> String {
    match (provider, model.split_once('/')) {
        ("omp", Some((api, _))) => format!("Torque · {api}"),
        ("omp", None) => "Torque".into(),
        ("claude", _) => "Claude Code".into(),
        ("codex", _) => "ChatGPT · Codex".into(),
        _ => provider_label(provider).into(),
    }
}
/// What a model is called inside its section when the harness gave it no name.
pub(super) fn model_title(provider: &str, model: &str) -> String {
    if model == "default" {
        return format!("{} default", provider_label(provider));
    }
    match (provider, model.split_once('/')) {
        ("omp", Some((_, id))) => id.into(),
        _ => model.into(),
    }
}
/// How a model is named in what is stored on this device: favorites, recent
/// models and chosen effort levels.
fn model_key(provider: &str, model: &str) -> String {
    format!("{provider}:{model}")
}
/// The name a folded section is remembered by. Unlike its caption it does
/// not change when the wording does.
fn section_key(provider: &str, model: &str) -> String {
    match (provider, model.split_once('/')) {
        ("omp", Some((api, _))) => format!("omp/{api}"),
        _ => provider.into(),
    }
}

// The menu lists this many recent models. A few more are remembered, so that
// starring one of them (which moves it to Favorites) does not shorten the list.
const RECENT_SHOWN: usize = 5;
const RECENT_KEPT: usize = 12;

/// Puts the model a turn was just sent with at the front of the recent ones.
fn remember_recent(recent: &mut Vec<String>, key: String) {
    recent.retain(|other| other != &key);
    recent.insert(0, key);
    recent.truncate(RECENT_KEPT);
}

/// The model menu from top to bottom: Favorites, Recent, then every provider
/// under a heading that folds. `found` is every model on offer as
/// `(provider, model)`, best first. While searching only matches are listed,
/// under plain captions: a folded section must not hide one.
fn arrange(
    found: &[(&str, &str)],
    favorites: &[String],
    recent: &[String],
    folded: &[String],
    searching: bool,
) -> Vec<Pick> {
    let model = |&(provider, model): &(&str, &str), group| Pick::Model {
        provider: provider.to_owned(),
        model: model.to_owned(),
        group,
    };
    // A key is `provider:model`, and only the model may hold another colon.
    let offered = |key: &String| {
        found
            .iter()
            .find(|&&entry| key.split_once(':') == Some(entry))
    };
    let mut picks = Vec::with_capacity(found.len() + 12);
    if !searching {
        // In the order they were starred.
        picks.extend(
            favorites
                .iter()
                .filter_map(offered)
                .map(|entry| model(entry, Group::Favorites)),
        );
        picks.extend(
            recent
                .iter()
                .filter(|key| !favorites.contains(key))
                .filter_map(offered)
                .take(RECENT_SHOWN)
                .map(|entry| model(entry, Group::Recent)),
        );
    }
    // A section stays together, placed where its best model ranks.
    let keys = found
        .iter()
        .map(|(provider, id)| section_key(provider, id))
        .collect::<Vec<_>>();
    let mut sections = Vec::<&String>::new();
    for key in &keys {
        if !sections.contains(&key) {
            sections.push(key)
        }
    }
    for key in sections {
        let members = found
            .iter()
            .zip(&keys)
            .filter(|(_, other)| *other == key)
            .map(|(entry, _)| entry);
        let open = searching || !folded.contains(key);
        if !searching && let Some((provider, id)) = members.clone().next() {
            picks.push(Pick::Section {
                key: key.clone(),
                title: section(provider, id),
                mark: Mark::Provider((*provider).to_owned()),
                count: members.clone().count(),
                open,
            })
        }
        if open {
            picks.extend(members.map(|entry| model(entry, Group::Section)))
        }
    }
    picks
}
/// Where the cursor starts in the model menu: on the model in use, at its
/// first listing, or on the heading it is folded under.
fn home(picks: &[Pick], provider: &str, model: &str) -> usize {
    picks
        .iter()
        .position(
            |pick| matches!(pick, Pick::Model { provider: p, model: m, .. } if p == provider && m == model),
        )
        .or_else(|| {
            let folded = section_key(provider, model);
            picks
                .iter()
                .position(|pick| matches!(pick, Pick::Section { key, .. } if *key == folded))
        })
        .unwrap_or(0)
}
/// A row of the model menu by what it is, not where it is. The rows change
/// under an open menu, when a harness reports its models or a star adds a
/// favorite, and the cursor has to stay on its row.
#[derive(Clone)]
enum Held {
    Model(Group, String, String),
    Section(String),
}
impl Held {
    /// The row's key in the menu's flow.
    fn key(&self) -> Key {
        match self {
            Self::Model(group, provider, model) => listing(*group, provider, model),
            Self::Section(key) => heading_row(key),
        }
    }
    /// Every listing a model can have, this one or not: under Favorites,
    /// under Recent and under its provider.
    fn kin(&self) -> Option<[Key; 3]> {
        let Self::Model(_, provider, model) = self else {
            return None;
        };
        let groups = [Group::Favorites, Group::Recent, Group::Section];
        Some(groups.map(|group| listing(group, provider, model)))
    }
    fn of(pick: &Pick) -> Option<Self> {
        match pick {
            Pick::Model {
                provider,
                model,
                group,
            } => Some(Self::Model(*group, provider.clone(), model.clone())),
            Pick::Section { key, .. } => Some(Self::Section(key.clone())),
            _ => None,
        }
    }
    fn is(&self, pick: &Pick) -> bool {
        match (self, pick) {
            (
                Self::Model(group, provider, model),
                Pick::Model {
                    provider: p,
                    model: m,
                    group: g,
                },
            ) => group == g && provider == p && model == m,
            (Self::Section(key), Pick::Section { key: k, .. }) => key == k,
            _ => false,
        }
    }
}
/// What the open menu showed on the last frame, to tell what changed since.
struct Shown {
    menu: Popup,
    query: String,
    choice: Option<usize>,
    held: Option<Held>,
    /// Nobody has moved the cursor since the menu opened.
    resting: bool,
    scroll: ScrollHandle,
    /// The rows on their way, and the rows of the last frame: one that
    /// leaves is drawn from there until it is gone.
    flow: Flow<Rc<Left>>,
    lines: Vec<Line>,
    items: Rc<Vec<Pick>>,
    /// Nothing has been drawn yet: the menu opens with its rows in place.
    fresh: bool,
    /// The row whose star was just pressed. The next frame keeps it under
    /// the pointer and flies its model to or from Favorites.
    starred: Option<Held>,
}

// Effort levels, lowest first, then Codex's other ways of working, and what
// each is called.
const EFFORTS: [(&str, &str); 8] = [
    ("minimal", "Minimal"),
    ("low", "Low"),
    ("medium", "Medium"),
    ("high", "High"),
    ("xhigh", "Extra High"),
    ("max", "Max"),
    ("ultra", "Ultra"),
    ("persistent", "Persistent"),
];
/// A level's name; one this build has not heard of keeps its id.
pub(super) fn effort_label(id: &str) -> &str {
    EFFORTS
        .iter()
        .find(|(key, _)| *key == id)
        .map_or(id, |(_, label)| label)
}
/// The level a model runs at: the one chosen for it if the model still has
/// it, else the model's default, else its middle one. `None` when the model
/// has no levels at all.
fn effort_in_force<'a>(row: &'a ModelRow, chosen: Option<&String>) -> Option<&'a str> {
    let levels = &row.efforts;
    let offered = |want: &String| levels.iter().find(|level| *level == want);
    chosen
        .and_then(offered)
        .or_else(|| offered(&row.effort))
        .or_else(|| levels.get(levels.len() / 2))
        .map(String::as_str)
}
/// The level `by` steps from `current`. Past either end it wraps round or
/// stays put.
fn effort_step<'a>(levels: &'a [String], current: &str, by: isize, wrap: bool) -> Option<&'a str> {
    let count = levels.len() as isize;
    let at = levels.iter().position(|level| level == current)? as isize + by;
    let at = if wrap {
        at.rem_euclid(count)
    } else {
        at.clamp(0, count - 1)
    };
    levels.get(at as usize).map(String::as_str)
}
/// What the bolt says when the pointer rests on it: the tier in its harness's words.
fn fast_hint(tier: &Tier) -> String {
    if tier.detail.is_empty() {
        "Fast".into()
    } else {
        format!("Fast · {}", tier.detail)
    }
}

// The effort slider: a pill-shaped track and a round thumb a little taller.
const TRACK: f32 = 22.;
const THUMB: f32 = 26.;
/// Where stop `index` of `count` sits along a track `width` wide. The first
/// and last keep half the track's height from its ends, so the thumb rests
/// inside the rounded caps. `index` may be between stops while the thumb glides.
fn stop_x(index: f32, count: usize, width: f32) -> f32 {
    let along = if count > 1 {
        index / (count - 1) as f32
    } else {
        0.
    };
    TRACK / 2. + along * (width - TRACK)
}
/// The stop nearest to `x` on that track.
fn nearest_stop(x: f32, count: usize, width: f32) -> usize {
    if count < 2 || width <= TRACK {
        return 0;
    }
    let last = (count - 1) as f32;
    ((x - TRACK / 2.) / (width - TRACK) * last)
        .round()
        .clamp(0., last) as usize
}
/// A colour part of the way from `a` to `b`.
fn blend(a: u32, b: u32, t: f32) -> u32 {
    let part = |shift: u32| {
        let (from, to) = ((a >> shift & 0xff) as f32, (b >> shift & 0xff) as f32);
        ((from + (to - from) * t.clamp(0., 1.)).round() as u32) << shift
    };
    part(16) | part(8) | part(0)
}

// What the empty message box says. The usage readout keeps clear of it too.
pub(super) const PLACEHOLDER: &str = "Ask anything · / for commands · @ for context";

// Slots of `Composer::spots`.
const SPOT_MODEL: usize = 0;
const SPOT_EFFORT: usize = 1;
const SPOT_DEVICE: usize = 2;
const SPOT_CONTEXT: usize = 3;
const SPOT_FRAME: usize = 4;
const BOTTOM_PAD: f32 = 4.;

/// Insets from the composer's left and bottom edges. The toolbar stays at
/// the bottom as the draft grows, so the card covers the draft up to the chip.
fn chip_insets(frame: Bounds<Pixels>, chip: Bounds<Pixels>, width: f32) -> (Pixels, Pixels) {
    let room = (frame.size.width - px(width)).max(px(0.));
    let left = (chip.left() - frame.left()).clamp(px(0.), room);
    (left, frame.bottom() - chip.top())
}

impl Composer {
    pub(super) fn height(&self) -> f32 {
        self.spots.get()[SPOT_FRAME].size.height.as_f32() + BOTTOM_PAD
    }

    pub(super) fn new(window: &mut Window, cx: &mut Context<Torque>) -> Self {
        let field = cx.new(|cx| {
            RichEditor::new(window, cx)
                .rows(2, 9)
                .font(".SystemUIFont", px(15.5), px(24.))
                .mono_font(MONO)
                .name("Message")
                .placeholder(PLACEHOLDER)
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
                        this.zoom = Some(image_viewer::Viewer::new(photo.clone()));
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
                    this.composer.context.invalidate();
                    if this.popup == Popup::Context {
                        cx.notify();
                        return;
                    }
                    let mention = mention_range(field).is_some();
                    let command = slash_query(field.text(), field.cursor()).is_some_and(|query| {
                        commands(query, this.composer.provider == "omp")
                            .next()
                            .is_some()
                    });
                    if mention || command {
                        if mention && this.popup != Popup::Mention {
                            this.composer.context.reset();
                        }
                        this.popup = Popup::Mention;
                        this.shown_popup = Popup::Mention;
                        this.composer.choice = 0;
                        if let Some(range) = mention_range(field) {
                            let query = field.text()[range.start + 1..range.end].to_owned();
                            this.search_context(&query, cx);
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
        // The app-wide shortcuts. They are handled here rather than on an
        // element so they work wherever focus is, and so Shift+Tab can be
        // passed on to whatever else wants it when there is no effort to cycle.
        let (owner, cycler, handle) = (cx.weak_entity(), cx.weak_entity(), window.window_handle());
        // `Context` has an `on_action` of its own, for one element's frame.
        let app: &mut App = cx;
        app.on_action(move |_: &crate::ModelPicker, cx| {
            // The window is mid-dispatch here: open the menu once it is free.
            let owner = owner.clone();
            cx.defer(move |cx| {
                let _ = handle.update(cx, |_, window, cx| {
                    let _ = owner.update(cx, |this, cx| {
                        if this.composing() {
                            this.popup(Popup::Model, window, cx)
                        }
                    });
                });
            })
        });
        app.on_action(move |_: &crate::CycleEffort, cx| {
            let cycled = cycler.update(cx, |this, cx| {
                this.composing() && this.step_effort(1, true, cx)
            });
            if !cycled.unwrap_or(false) {
                cx.propagate()
            }
        });
        Self {
            spots: Rc::default(),
            effort_changes: 0,
            effort_drag: false,
            field,
            drafts: HashMap::new(),
            pictures: HashMap::new(),
            next: 0,
            provider: "omp".into(),
            model: "default".into(),
            catalog: HashMap::new(),
            catalog_device: String::new(),
            context: ContextMenu::default(),
            device: String::new(),
            choice: 0,
            submitted: None,
            flight: None,
            sent_keys: HashMap::new(),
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
fn supports_guidance(provider: &str) -> bool {
    matches!(provider, "omp" | "codex" | "claude")
}

pub(super) fn draft_key(state: &Workspace) -> String {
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
        self.composer.sent_keys.clear();
        // The first send allocates a thread. Both a possible recovery and
        // anything typed since Enter now belong to that conversation.
        if self.workspace.thread.is_empty()
            && self.workspace.project == next.project
            && !self.composer.drafts.contains_key(&draft_key(next))
            && let Some(send) = self.composer.submitted.as_mut()
            && !send.is_handoff()
            && send.key == current
        {
            send.key = draft_key(next);
            return;
        }
        self.composer.flight = None;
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
    /// Puts a file of the open checkout into the message as context, from
    /// outside the composer. `path` is relative to the checkout.
    pub(super) fn mention_file(&mut self, path: &str, w: &mut Window, cx: &mut Context<Self>) {
        self.popup = Popup::None;
        self.complete_mention(&Suggestion::file(path, false), w, cx);
    }
    fn run_command(
        &mut self,
        &(name, _, _, action): &Shortcut,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.popup = Popup::None;
        let clear = matches!(action, Command::ClearDraft);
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
            Command::Clear => self.change_history(None, cx),
            Command::ClearDraft => self.composer.pictures.clear(),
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
                if d.id != self.workspace.hardware.id && self.local_project() {
                    return self.begin_sync(
                        &self.workspace.project.clone(),
                        projects::Target::Chat(d.id.clone()),
                        w,
                        cx,
                    );
                }
                self.composer.device.clone_from(&d.id);
                self.load_executor_models(cx);
            }
            Pick::Settings(1) if self.local_project() => {
                return self.begin_sync(
                    &self.workspace.project.clone(),
                    projects::Target::Project,
                    w,
                    cx,
                );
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
            Pick::Section { key, .. } => return self.fold_section(key.clone(), cx),
            Pick::CustomModel(id) => self.composer.model.clone_from(id),
        }
        self.popup = Popup::None;
        self.composer.field.update(cx, |s, cx| s.focus(w, cx));
        cx.notify();
    }
    /// The message box is on screen and nothing modal covers it.
    fn composing(&self) -> bool {
        self.project().is_some()
            && self.setup.is_none()
            && !self.readonly()
            && self.confirm.is_none()
            && self.zoom.is_none()
    }
    fn fold_section(&mut self, key: String, cx: &mut Context<Self>) {
        let models = self.popup == Popup::Model;
        if !models {
            self.composer.context.invalidate();
        }
        self.update_prefs(
            |prefs| {
                let folded = if models {
                    &mut prefs.folded_models
                } else {
                    &mut prefs.folded_context
                };
                match folded.iter().position(|k| k == &key) {
                    Some(index) => {
                        folded.remove(index);
                    }
                    None => folded.push(key),
                }
            },
            cx,
        )
    }
    /// The composer's model as its harness lists it, and the effort level it
    /// runs at. `None` when the model has no effort levels.
    fn effort(&self) -> Option<(&ModelRow, &str)> {
        let (provider, model) = (&self.composer.provider, &self.composer.model);
        let row = self.model_row(provider, model)?;
        let chosen = self.prefs().efforts.get(&model_key(provider, model));
        Some((row, effort_in_force(row, chosen)?))
    }
    /// Remembers `level` for a model. Its default is remembered by forgetting
    /// the choice, so the model follows its harness if the default changes.
    fn set_effort(&mut self, provider: &str, model: &str, level: &str, cx: &mut Context<Self>) {
        let Some(row) = self.model_row(provider, model) else {
            return;
        };
        let key = model_key(provider, model);
        if effort_in_force(row, self.prefs().efforts.get(&key)) == Some(level) {
            return;
        }
        let default = effort_in_force(row, None) == Some(level);
        if *provider == self.composer.provider && *model == self.composer.model {
            self.composer.effort_changes += 1;
        }
        let level = level.to_owned();
        self.update_prefs(
            |prefs| {
                if default {
                    prefs.efforts.remove(&key);
                } else {
                    prefs.efforts.insert(key, level);
                }
            },
            cx,
        )
    }
    /// Moves the composer's model `by` levels. False when it has none.
    fn step_effort(&mut self, by: isize, wrap: bool, cx: &mut Context<Self>) -> bool {
        let Some((row, level)) = self.effort() else {
            return false;
        };
        if let Some(next) = effort_step(&row.efforts, level, by, wrap).map(str::to_owned) {
            let (provider, model) = (self.composer.provider.clone(), self.composer.model.clone());
            self.set_effort(&provider, &model, &next, cx);
        }
        true
    }
    /// Puts the composer's model on stop `index` of its levels; `None` for its default.
    fn slide_effort(&mut self, index: Option<usize>, cx: &mut Context<Self>) {
        let Some((row, _)) = self.effort() else {
            return;
        };
        let level = match index {
            Some(index) => row.efforts.get(index).map(String::as_str),
            None => effort_in_force(row, None),
        };
        if let Some(level) = level.map(str::to_owned) {
            let (provider, model) = (self.composer.provider.clone(), self.composer.model.clone());
            self.set_effort(&provider, &model, &level, cx);
        }
    }
    /// The faster service tier of the composer's model, and whether its turns
    /// run on it. `None` when the model has no such tier.
    fn fast(&self) -> Option<(&Tier, bool)> {
        let (provider, model) = (&self.composer.provider, &self.composer.model);
        let tier = self.model_row(provider, model)?.fast.as_ref()?;
        let key = model_key(provider, model);
        Some((tier, self.prefs().fast.contains(&key)))
    }
    /// Turns the faster tier on or off for the composer's model, on this device.
    fn toggle_fast(&mut self, cx: &mut Context<Self>) {
        let key = model_key(&self.composer.provider, &self.composer.model);
        self.update_prefs(
            |prefs| match prefs.fast.iter().position(|other| *other == key) {
                Some(at) => {
                    prefs.fast.remove(at);
                }
                None => prefs.fast.push(key),
            },
            cx,
        );
        cx.notify()
    }
    /// ← and → while the effort slider is open.
    fn effort_key(&mut self, by: isize, cx: &mut Context<Self>) {
        if self.popup == Popup::Effort && self.step_effort(by, false, cx) {
            cx.stop_propagation()
        }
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
        if key == "escape" && self.usage_dismiss(cx) {
            return true;
        }
        // The effort slider has no rows: Enter and Escape put it away.
        let slider = self.popup == Popup::Effort && matches!(key, "enter" | "escape");
        let sideways = matches!(self.popup, Popup::Model | Popup::Context | Popup::Mention)
            && matches!(key, "left" | "right");
        if !slider
            && !sideways
            && (!self.popup.composer()
                || !matches!(key, "up" | "down" | "tab" | "enter" | "escape"))
        {
            return false;
        }
        if slider || key == "escape" {
            self.popup = Popup::None;
            self.composer.field.update(cx, |s, cx| s.focus(w, cx));
        } else {
            let picks = self.picks(self.popup, cx);
            if picks.is_empty() {
                // Don't send the half-typed query while the index is on its way.
                if key == "enter" && self.popup == Popup::Mention && self.context_pending() {
                    cx.stop_propagation();
                    w.prevent_default();
                    return true;
                }
                return false;
            }
            let count = picks.len();
            let mut index = self.composer.choice.min(count - 1);
            if sideways {
                let right = key == "right";
                match &picks[index] {
                    // ← folds a provider away, → brings it back.
                    Pick::Section { key, open, .. } => {
                        if *open != right {
                            self.fold_section(key.clone(), cx)
                        }
                    }
                    Pick::Model {
                        provider, model, ..
                    } => {
                        let chosen = self.prefs().efforts.get(&model_key(provider, model));
                        let Some((row, level)) = self
                            .model_row(provider, model)
                            .and_then(|row| Some((row, effort_in_force(row, chosen)?)))
                        else {
                            // Nothing to step: the arrows stay with the search box.
                            return false;
                        };
                        let by = if right { 1 } else { -1 };
                        if let Some(next) =
                            effort_step(&row.efforts, level, by, false).map(str::to_owned)
                        {
                            self.set_effort(provider, model, &next, cx)
                        }
                    }
                    _ => return false,
                }
            } else if matches!(key, "up" | "down") {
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
        let field = self.composer.field.read(cx);
        let command = field.text().trim();
        if let Some(shortcut) = COMMANDS
            .iter()
            .find(|(name, _, _, action)| !matches!(action, Command::Prefix) && *name == command)
        {
            return self.run_command(shortcut, w, cx);
        }
        if self.editing_history() {
            self.notify(
                "Wait for the conversation to update before sending.",
                true,
                cx,
            );
            return;
        }
        if self.composer.submitted.is_some() || command.is_empty() {
            return;
        }
        let handoff = send::handoff(field.atoms());
        if let Some((chip, _)) = handoff {
            if command.len() == chip.range.len() {
                self.notify("Write a message for the new chat first.", true, cx);
                return;
            }
            // A rejected send can be joined to a newer draft with its own destination.
            if field
                .atoms()
                .iter()
                .filter(|a| a.id.starts_with("handoff:"))
                .count()
                > 1
            {
                self.notify("Choose just one project for the new chat.", true, cx);
                return;
            }
        } else if let Some(m) = self.messages.last().filter(|m| m.state == "running") {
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
            if !supports_guidance(&m.provider) {
                self.notify(
                    "This agent doesn’t support guidance. Send a new message when it finishes.",
                    true,
                    cx,
                );
                return;
            }
            if !self.composer.pictures.is_empty() {
                self.notify(
                    "Guidance is text only. Send images when this turn finishes.",
                    true,
                    cx,
                );
                return;
            }
            let command = json!({"op":"steer","id":m.id,"project":self.workspace.project});
            self.launch_send(command, true, w, cx);
            return;
        }
        let device = if self.project().is_some_and(|p| p.local) {
            &self.workspace.hardware.id
        } else {
            &self.composer.device
        };
        let mut command = json!({"op":"send","provider":self.composer.provider,"model":self.composer.model,"device":device,"project":self.workspace.project});
        let mentions: Vec<_> = field
            .atoms()
            .iter()
            .filter(|atom| {
                matches!(atom.kind, AtomKind::Chip { .. })
                    && !atom.id.starts_with('@')
                    && !atom.id.starts_with("handoff:")
            })
            .map(|atom| atom.id.as_ref())
            .collect();
        if !mentions.is_empty() {
            command["mentions"] = json!(mentions);
        }
        let key = model_key(&self.composer.provider, &self.composer.model);
        // Only a level somebody chose is sent. Without one the model runs at
        // its own default, whatever that is by then.
        if let Some((row, level)) = self.effort()
            && self.prefs().efforts.contains_key(&key)
            && level != row.effort
        {
            command["effort"] = json!(level)
        }
        if let Some((tier, true)) = self.fast() {
            command["fast"] = json!(tier.id)
        }
        self.launch_send(command, false, w, cx);
        if self.prefs().recent_models.first() != Some(&key) {
            self.update_prefs(|prefs| remember_recent(&mut prefs.recent_models, key), cx)
        }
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
            self.composer.choice = home(
                &self.picks(Popup::Model, cx),
                &self.composer.provider,
                &self.composer.model,
            );
            // The cached catalog is shown immediately; this refreshes it underneath.
            self.issue(json!({"op":"models","device":self.executor().id}), cx);
        } else if self.popup == Popup::Context {
            self.composer.context.reset();
            self.fields.set("context", "", w, cx);
            self.fields.focus("context", w, cx);
            self.search_context("", cx);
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
        device.id == self.workspace.hardware.id || device.online && device.accepting
    }
    pub(super) fn load_executor_models(&mut self, cx: &mut Context<Self>) {
        if self.composer.catalog_device != self.executor().id {
            self.composer.catalog.clear();
            self.composer.catalog_device = self.executor().id.clone();
            self.issue(
                json!({"op":"models","device":self.composer.catalog_device}),
                cx,
            );
        }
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
                let key = if query.is_empty() {
                    (0, 0, 0)
                } else {
                    // Search what is displayed: the section, the name, then the id.
                    let title = section(provider, model);
                    let name = if model == "default" { "default" } else { model };
                    let Some(score) =
                        query.score(&format!("{title} {provider} {} {name}", row.name))
                    else {
                        continue;
                    };
                    (query.tier(model), (score / 10.).round() as i32, model.len())
                };
                found.push((key, rank, index, provider, model));
            }
        }
        // The harness in use leads an unfiltered menu.
        let current = |provider: &str| provider != self.composer.provider;
        found.sort_by(|a, b| (a.0, current(a.3), a.1, a.2).cmp(&(b.0, current(b.3), b.1, b.2)));
        let listed = found
            .iter()
            .map(|entry| (entry.3, entry.4.as_str()))
            .collect::<Vec<_>>();
        let prefs = self.prefs();
        let mut picks = arrange(
            &listed,
            &prefs.favorites,
            &prefs.recent_models,
            &prefs.folded_models,
            !query.is_empty(),
        );
        let typed = text.trim();
        if !typed.is_empty()
            && !typed.contains(char::is_whitespace)
            && !picks
                .iter()
                .any(|pick| matches!(pick, Pick::Model { model, .. } if model == typed))
        {
            picks.push(Pick::CustomModel(typed.to_owned()))
        }
        picks.push(Pick::Settings(2));
        picks
    }
    fn picks(&self, menu: Popup, cx: &App) -> Rc<Vec<Pick>> {
        Rc::new(match menu {
            Popup::Context => return self.context_rows(false, cx),
            Popup::Mention => {
                let field = self.composer.field.read(cx);
                if mention_range(field).is_some() {
                    return self.context_rows(true, cx);
                } else {
                    let text = field.text();
                    let query = if field.cursor() == 0 {
                        "/"
                    } else if let Some(query) = slash_query(&text, field.cursor()) {
                        query
                    } else {
                        return Rc::default();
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
        })
    }
    fn section_heading(
        &self,
        index: usize,
        (key, title, mark): (&str, &str, &Mark),
        (count, open): (usize, bool),
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let live = index != GONE;
        let selected = index == self.composer.choice;
        let turn = reveal(
            SharedString::from(format!("section-turn-{key}")),
            open,
            160,
            w,
            cx,
        );
        let fold = key.to_owned();
        // Rows are all one height; the heading sits low in its own, so the
        // gap above it parts the sections.
        div()
            .h(px(40.))
            .pt(px(9.))
            .child(
                control(format!("section-{key}"), title.to_owned())
                    .w_full()
                    .h(px(30.))
                    .px(px(8.))
                    .gap(px(8.))
                    .rounded(px(11.))
                    .aria_expanded(open)
                    .aria_selected(selected)
                    .child(
                        glyph("chevron-right", 12.)
                            .text_color(rgb(if selected { ACCENT } else { FAINT }))
                            .rotate(radians(turn * std::f32::consts::FRAC_PI_2)),
                    )
                    .child(match mark {
                        Mark::Provider(provider) => provider_glyph(provider, 13.),
                        Mark::Context(kind) => glyph(kind.icon(), 13.).text_color(rgb(MUTED)),
                    })
                    .child(eyebrow(title).text_color(rgb(if selected { FG } else { MUTED })))
                    .child(
                        dim(count.to_string())
                            .font_family(MONO)
                            .text_size(px(10.5))
                            .text_color(rgb(FAINT)),
                    )
                    .child(space())
                    .when(selected, |el| {
                        el.child(kbd(if open { "←" } else { "→" }))
                    })
                    .when(!live, Control::still)
                    .when(live, |el| {
                        el.on_click(cx.listener(move |this, _, w, cx| {
                            this.composer.choice = index;
                            this.fold_section(fold.clone(), cx);
                            this.focus_picker(w, cx)
                        }))
                    }),
            )
            .into_any_element()
    }

    /// One row of a menu. `index` is `GONE` for a row that left and is only
    /// drawn on its way out: it takes no part in anything.
    fn picker_item(
        &self,
        menu: Popup,
        pick: &Pick,
        index: usize,
        width: f32,
        shown: &Entity<Shown>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let live = index != GONE;
        let selected = index == self.composer.choice;
        let mut checked = false;
        let mut enabled = true;
        // A model's level, and whether there is a lower and a higher one.
        let mut effort = None;
        let stock = |name: &'static str| {
            glyph(name, 16.).text_color(rgb(if selected { ACCENT } else { MUTED }))
        };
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
                stock(icon),
                hint.to_string(),
            ),
            Pick::Mention(s) => {
                checked = s.checked;
                (
                    format!("mention-{index}"),
                    s.label.clone(),
                    stock(s.icon),
                    s.detail.clone(),
                )
            }
            Pick::Settings(2) => (
                "agent-settings".into(),
                "Providers and API keys".into(),
                stock("settings-2"),
                String::new(),
            ),
            Pick::Settings(_) => (
                "device-settings".into(),
                if self.local_project() {
                    "Sync across devices"
                } else {
                    "Connect a device"
                }
                .into(),
                stock("network"),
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
                } else if self.local_project() {
                    self.remote_hint().into()
                } else {
                    format!("{} · {} GB", d.os, d.memory_g_b)
                };
                (
                    format!("device-{}", d.id),
                    d.name.clone(),
                    stock("monitor"),
                    detail,
                )
            }
            Pick::Model {
                provider,
                model,
                group,
            } => {
                checked = *provider == self.composer.provider && *model == self.composer.model;
                let name = self.model_name(provider, model);
                let row = self.model_row(provider, model);
                if let Some(row) = row {
                    let chosen = self.prefs().efforts.get(&model_key(provider, model));
                    effort = effort_in_force(row, chosen).map(|level| {
                        let last = row.efforts.last().is_some_and(|top| top == level);
                        let first = row.efforts.first().is_some_and(|low| low == level);
                        (effort_label(level).to_owned(), !first, !last)
                    });
                }
                // Show the exact id beside a friendly name, then what it is for.
                let mut detail = Vec::new();
                if model != "default" && name != *model && !model.ends_with(&name) {
                    detail.push(model.clone());
                }
                if *group != Group::Section {
                    detail.push(section(provider, model));
                } else if let Some(text) = row.map(|r| &r.detail).filter(|d| !d.is_empty()) {
                    detail.push(text.clone());
                } else if model == "default" {
                    detail.push("Let the harness choose".into());
                }
                let listing = match group {
                    Group::Favorites => "fav-",
                    Group::Recent => "recent-",
                    Group::Section => "",
                };
                (
                    format!("model-{listing}{provider}-{model}"),
                    name,
                    // A logo keeps its own colour under the cursor too.
                    provider_glyph(provider, 16.),
                    detail.join(" · "),
                )
            }
            Pick::Section {
                key,
                title,
                mark,
                count,
                open,
            } => {
                return self.section_heading(index, (key, title, mark), (*count, *open), w, cx);
            }
            Pick::CustomModel(id) => (
                "custom-model".into(),
                format!("Use “{id}”"),
                stock("corner-down-left"),
                format!("Custom ID · {}", provider_label(&self.composer.provider)),
            ),
        };
        let command = matches!(pick, Pick::Command(_));
        let model = matches!(pick, Pick::Model { .. });
        control(id, title.clone())
            .w_full()
            .h(px(40.))
            .px(px(7.))
            .gap(px(11.))
            .rounded(px(14.))
            .aria_selected(selected)
            .child(
                row()
                    .size(px(28.))
                    .flex_shrink_0()
                    .justify_center()
                    .rounded(px(9.))
                    .bg(rgba(TINT))
                    .border_1()
                    .border_color(rgba(if selected { 0xffe60066 } else { 0 }))
                    .child(icon),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .max_w(relative(0.62))
                    .truncate()
                    .text_color(rgb(FG))
                    .when(command || model, |el| {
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
            .when_some(effort, |item, (label, lower, higher)| {
                // Under the cursor the level shows its arrows: ← and → step
                // it. They keep their room on every row, so levels line up.
                let arrow = |name, lit| {
                    glyph(name, 11.)
                        .text_color(rgb(if lit { ACCENT } else { FAINT }))
                        .when(!selected, |arrow| arrow.opacity(0.))
                };
                item.child(
                    row()
                        .flex_shrink_0()
                        .h(px(20.))
                        .px(px(3.))
                        .gap(px(1.))
                        .rounded_full()
                        .bg(rgba(TINT))
                        .border_1()
                        .border_color(rgba(if selected { 0xffe60047 } else { LINE }))
                        .font_family(MONO)
                        .text_size(px(10.5))
                        .text_color(rgb(if selected { ACCENT } else { MUTED }))
                        .child(arrow("chevron-left", lower))
                        .child(label)
                        .child(arrow("chevron-right", higher)),
                )
            })
            .when(checked, |item| {
                item.child(glyph("check", 14.).text_color(rgb(MINT)))
            })
            .when(
                matches!(pick, Pick::Mention(s) if s.kind == Kind::Selected),
                |item| {
                    item.child(glyph("x", 15.).text_color(rgb(MUTED)))
                        .tooltip(|w, cx| Tooltip::new("Remove from message").build(w, cx))
                },
            )
            .when_some(
                match pick {
                    Pick::Model {
                        provider, model, ..
                    } => Some(model_key(provider, model)),
                    _ => None,
                },
                |item, key| {
                    let starred = self.prefs().favorites.contains(&key);
                    // How far the star is lit. Every listing of the model
                    // shares it, so each one shows the change.
                    let lit = SharedString::from(format!("star-lit-{key}"));
                    let lit = reveal(lit, starred, 220, w, cx);
                    let group = SharedString::from(format!("star-{index}"));
                    let (held, shown) = (Held::of(pick), shown.clone());
                    let name = if starred {
                        "Remove from favorites"
                    } else {
                        "Add to favorites"
                    };
                    // A lit star keeps its own colour under the pointer,
                    // where a plain one brightens like any other button.
                    let star = glyph(if starred { "star-fill" } else { "star" }, 16.);
                    let star = if lit > 0. {
                        star.text_color(rgb(blend(MUTED, ACCENT, lit)))
                    } else {
                        star
                    };
                    // A press on the star must not also choose the model.
                    item.group(group.clone()).child(
                        div()
                            .flex_shrink_0()
                            // Unstarred, it shows only under the pointer.
                            .opacity(lit)
                            .group_hover(group, |s| s.opacity(1.))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .child(
                                control(format!("star-{index}"), name)
                                    .size(px(26.))
                                    .rounded_full()
                                    .justify_center()
                                    .text_color(rgb(MUTED))
                                    .tooltip(move |w, cx| Tooltip::new(name).build(w, cx))
                                    .icon(star)
                                    // It swells as it fills or empties.
                                    .swell(1. + 1.6 * lit * (1. - lit))
                                    .when(!live, Control::still)
                                    .when(live, |el| {
                                        el.on_click(cx.listener(move |this, _, w, cx| {
                                            shown.update(cx, |shown, _| {
                                                shown.starred = held.clone()
                                            });
                                            this.toggle_favorite(key.clone(), cx);
                                            this.fields.focus("model", w, cx)
                                        }))
                                    }),
                            ),
                    )
                },
            )
            // Sectioned menus explain Enter in their footer, keeping each
            // row's layout as the cursor passes over it.
            .when(
                selected && enabled && menu != Popup::Model && !matches!(pick, Pick::Mention(_)),
                |item| {
                    item.child(kbd(if command && menu == Popup::Mention {
                        "tab"
                    } else {
                        "↵"
                    }))
                },
            )
            .when(!enabled, |item| item.opacity(0.5).cursor_default())
            .when(!live, Control::still)
            .when(enabled && live, |item| {
                let target = match pick {
                    Pick::Mention(s) => Some(s.clone()),
                    _ => None,
                };
                item.on_click(cx.listener(move |this, _, w, cx| {
                    if let Some(s) = &target {
                        this.complete_mention(s, w, cx);
                    } else if let Some(pick) = this.picks(this.shown_popup, cx).get(index) {
                        this.choose(pick, w, cx);
                    }
                }))
            })
            .into_any_element()
    }

    /// Records where its parent sits in the window, for the next frame to read.
    fn spot(&self, slot: usize) -> impl IntoElement + use<> {
        let spots = self.composer.spots.clone();
        canvas(
            move |bounds, _, _| {
                let mut all = spots.get();
                all[slot] = bounds;
                spots.set(all)
            },
            |_, _, _, _| {},
        )
        .absolute()
        .left_0()
        .top_0()
        .size_full()
    }
    /// A press on a chip opens or shuts that chip's own menu. It must not
    /// also count as a press outside the menu, or the menu would shut on the
    /// way down and open again on the way up.
    fn on_chip(&self, at: Point<Pixels>) -> bool {
        self.composer.spots.get()[..SPOT_FRAME]
            .iter()
            .any(|chip| chip.contains(&at))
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
        let spots = self.composer.spots.get();
        let height = if menu == Popup::Model {
            // The model menu may use all the space above its chip, even with
            // attachments, nine lines of text, or a pinned terminal below.
            spots[SPOT_MODEL].top().as_f32() - TOP - 3. * GAP
        } else {
            let lines = ((input.height().as_f32() / 24.) as usize).clamp(2, 9);
            w.viewport_size().height.as_f32() - TOP - 170. - 24. * lines as f32
        }
        .clamp(170., 420.);
        let inline = menu == Popup::Mention && mention_range(input).is_some();
        let mention = inline || menu == Popup::Context;
        let sectioned = mention || menu == Popup::Model;
        let search = matches!(menu, Popup::Model | Popup::Context);
        let query = match menu {
            Popup::Model => self.fields.get("model", cx),
            Popup::Context => self.fields.get("context", cx),
            Popup::Mention if inline => {
                let range = mention_range(input)?;
                input.text()[range.start + 1..range.end].to_owned()
            }
            Popup::Mention => input.cursor().to_string(),
            _ => String::new(),
        };
        let items = self.picks(menu, cx);
        let count = items.len();
        if count == 0 && !mention {
            return None;
        }
        let rows = line_up(&items);
        let keys = rows.iter().map(|line| line.key(&items)).collect::<Vec<_>>();
        let total = rows.len();
        let room = height - 46. - if search { 44. } else { 0. } - if sectioned { 28. } else { 0. };
        let fit = room.min(total as f32 * ROW);
        let motion = sectioned && !cx.reduce_motion();
        let now = cx.background_executor().now();
        let state = w.use_state(cx, |_, _| Shown {
            menu,
            query: String::new(),
            choice: None,
            held: None,
            resting: true,
            scroll: ScrollHandle::new(),
            flow: Flow::new(),
            lines: Vec::new(),
            items: Rc::default(),
            fresh: true,
            starred: None,
        });
        let (choice, provider, model) = (
            &mut self.composer.choice,
            &self.composer.provider,
            &self.composer.model,
        );
        let (frame, tall, top, scroll) = state.update(cx, |shown, _| {
            let switched = menu != shown.menu;
            if switched || shown.query != query {
                if sectioned && !switched {
                    *choice = 0;
                }
                // A menu just switched to has its cursor where opening put it.
                shown.resting = switched;
                shown.query = query;
                shown.menu = menu;
                shown.choice = None;
                shown.held = None;
            }
            *choice = (*choice).min(count.saturating_sub(1));
            // The rows changed and the cursor went with the row it was on.
            let mut followed = false;
            if menu == Popup::Model {
                if shown.choice.is_some_and(|last| last != *choice) {
                    shown.resting = false;
                }
                let on = |held: &Option<Held>, at: usize| {
                    items
                        .get(at)
                        .zip(held.as_ref())
                        .is_some_and(|(pick, held)| held.is(pick))
                };
                if !on(&shown.held, *choice) {
                    // The rows changed under a cursor nobody moved: it goes
                    // back to the model in use if it was never moved at all,
                    // else it follows the row it was on.
                    if shown.choice == Some(*choice) {
                        let follow = if shown.resting {
                            Some(home(&items, provider, model))
                        } else {
                            let held = shown.held.as_ref();
                            let at =
                                held.and_then(|held| items.iter().position(|pick| held.is(pick)));
                            followed = at.is_some();
                            at
                        };
                        *choice = follow.unwrap_or(*choice);
                    }
                    shown.held = items.get(*choice).and_then(Held::of);
                }
            }
            let starred = shown.starred.take();
            // The flow holds the rows this menu drew last.
            let known = !shown.fresh && !switched;
            let animate = motion && known;
            shown.fresh = false;
            let tall = shown.flow.stretch(fit, now, animate);
            let top = (-shown.scroll.offset().y.as_f32()).max(0.);
            let mut to = top;
            // One row keeps its place on screen through a change: the one
            // whose star was pressed, so the pointer stays on it, else the
            // cursor's when it only followed its row.
            let pinned = starred
                .as_ref()
                .or(shown.held.as_ref().filter(|_| followed));
            let line_of = |key: Key| keys.iter().position(|other| *other == key);
            if known
                && let Some(key) = pinned.map(Held::key)
                && let Some(was) = shown.flow.line(key)
                && let Some(line) = line_of(key)
            {
                // The listing a starred model gains is where it flies to.
                let landing = (starred.as_ref().and_then(Held::kin))
                    .and_then(|kin| kin.into_iter().find(|key| shown.flow.line(*key).is_none()))
                    .and_then(line_of);
                to = flow::anchored(top, was, line, landing);
            }
            let line = rows
                .iter()
                .position(|line| matches!(line, Line::Pick(i) if *i == *choice))
                .filter(|_| count > 0);
            let moved = shown.choice != Some(*choice) && !followed && starred.is_none();
            if moved && let Some(line) = line {
                // Keep a section's caption in view with its first model,
                // unless the cursor came down onto it: scrolling to the
                // caption would then stop one row short of the model.
                let down = shown.choice.is_some_and(|last| last < *choice);
                let headed = !down && line > 0 && matches!(rows[line - 1], Line::Caption(..));
                to = flow::reveal(to, fit, line - headed as usize, line);
            }
            let to = to.clamp(0., (total as f32 * ROW - fit).max(0.));
            // While the menu shrinks, what it still shows counts as in view.
            let view = View {
                top: to,
                tall: tall.max(fit),
            };
            if animate {
                let kin = starred.as_ref().and_then(Held::kin);
                let kin = kin.as_ref().map_or(&[][..], |kin| &kin[..]);
                let Shown {
                    flow, lines, items, ..
                } = shown;
                flow.retarget(&keys, to - top, view, kin, now, |line| {
                    Rc::new(
                        match std::mem::replace(&mut lines[line], Line::Pick(GONE)) {
                            Line::Caption(name, icon) => Left::Caption(name, icon),
                            Line::Pick(index) => Left::Pick(items[index].clone()),
                        },
                    )
                });
            } else {
                shown.flow.snap(&keys);
            }
            if to != top {
                shown.scroll.set_offset(point(px(0.), px(-to)));
            }
            // A heading is lit lower and less tall than a model's row.
            let lit = match items.get(*choice) {
                Some(Pick::Section { .. }) => 30.,
                _ => ROW,
            };
            let cursor = line.map(|line| keys[line]);
            shown.flow.point(cursor, lit, view.reach(), now, animate);
            if count > 0 {
                shown.choice = Some(*choice);
            }
            let view = View { top: to, tall };
            (shown.flow.frame(view, now), tall, to, shown.scroll.clone())
        });
        if frame.moving {
            w.request_animation_frame();
        }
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
            .when(menu == Popup::Model, |e| {
                e.child(kbd(if cfg!(target_os = "macos") {
                    "⌘P"
                } else {
                    "Ctrl P"
                }))
            })
            .when(mention && self.context_pending(), |e| {
                e.child(dim("Searching files…").text_size(px(11.)))
            })
            .when(count > 0 && menu != Popup::Model, |e| {
                e.child(
                    dim(format!("{} / {count}", self.composer.choice + 1))
                        .font_family(MONO)
                        .text_size(px(10.5))
                        .text_color(rgb(FAINT)),
                )
            });
        // What the keys do on the row under the cursor.
        let hints = sectioned.then(|| {
            let sideways = match items.get(self.composer.choice) {
                Some(Pick::Section { .. }) => Some("fold"),
                Some(Pick::Model {
                    provider, model, ..
                }) => self
                    .model_row(provider, model)
                    .filter(|row| !row.efforts.is_empty())
                    .map(|_| "effort"),
                _ => None,
            };
            let take = match items.get(self.composer.choice) {
                Some(Pick::Section { open: true, .. }) => "fold",
                Some(Pick::Section { .. }) => "open",
                Some(Pick::Model { .. } | Pick::CustomModel(_)) => "use",
                Some(Pick::Mention(s)) if s.kind == Kind::Selected || (s.checked && !inline) => {
                    "remove"
                }
                Some(Pick::Mention(_)) if inline => "complete",
                Some(Pick::Mention(_)) => "add",
                _ => "open",
            };
            [("↑↓", "move")]
                .into_iter()
                .chain(sideways.map(|hint| ("←→", hint)))
                .chain([("↵", take), ("esc", "close")])
                .flat_map(|(key, hint)| [kbd(key), div().mr(px(6.)).child(hint)])
                .collect::<Vec<_>>()
        });
        let mut body = glass()
            .id("composer-picker")
            .occlude()
            .absolute()
            .map(|el| {
                if menu == Popup::Model {
                    let (left, bottom) = chip_insets(spots[SPOT_FRAME], spots[SPOT_MODEL], width);
                    el.left(left).bottom(bottom)
                } else {
                    el.left(px(0.)).bottom(relative(1.))
                }
            })
            .mb(px(8. - (1. - shown) * 10.))
            .opacity(shown)
            .w(px(width))
            .max_h(px(height))
            .rounded(px(24.))
            .on_mouse_down_out(cx.listener(|this, press: &MouseDownEvent, w, cx| {
                if this.popup.composer() && !this.on_chip(press.position) {
                    if this.popup == Popup::Model {
                        this.composer
                            .field
                            .update(cx, |field, cx| field.focus(w, cx));
                    }
                    this.popup = Popup::None;
                    cx.notify()
                }
            }))
            .child(header);
        if search {
            // The search box binds these keys itself; the menu takes them
            // first and hands back the ones it has no use for.
            macro_rules! keys {
                ($($action:ty => $key:literal,)*) => {
                    body$(.capture_action(cx.listener(|this, _: &$action, w, cx| {
                        this.picker_key($key, w, cx);
                    })))*
                };
            }
            body = keys! {
                MoveUp => "up",
                MoveDown => "down",
                MoveLeft => "left",
                MoveRight => "right",
                IndentInline => "tab",
            };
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
                                .input(if mention { "context" } else { "model" })
                                .appearance(false)
                                .bordered(false)
                                .cleanable(true),
                        ),
                    ),
            );
        }
        if count == 0 {
            state.update(cx, |shown, _| (shown.lines, shown.items) = (rows, items));
            return Some(
                body.child(
                    dim(if self.context_pending() || self.busy("boards") {
                        "Looking for context…"
                    } else {
                        "No matching files, repositories, machines or cards"
                    })
                    .p(px(9.)),
                )
                .into_any_element(),
            );
        }
        let mut seats = Vec::with_capacity(frame.rows.len() + 1);
        if let Some((y, lit)) = frame.cursor {
            // The chosen row's wash is drawn apart from the row, so that it
            // can glide from one row to the next.
            let wash = div()
                .absolute()
                .left_0()
                .w_full()
                .top(px(y + (ROW - lit) * 0.9))
                .h(px(lit))
                .rounded(px(11. + (lit - 30.) * 0.3))
                .border_1();
            seats.push(picked(wash).into_any_element())
        }
        for placed in &frame.rows {
            let mut item = |pick: &Pick, index: usize| {
                self.picker_item(menu, pick, index, width, &state, w, cx)
            };
            seats.push(match &placed.who {
                Who::Line(line) => {
                    let body = match &rows[*line] {
                        Line::Caption(name, icon) => caption(name, icon.clone()),
                        Line::Pick(index) => item(&items[*index], *index),
                    };
                    seat(("row", keys[*line]), placed, body)
                }
                Who::Gone(key, left) => {
                    let body = match &**left {
                        Left::Caption(name, icon) => caption(name, icon.clone()),
                        // A favorite flying home is drawn as the listing it
                        // lands on, so the two are one where they meet.
                        Left::Pick(Pick::Model {
                            provider, model, ..
                        }) if placed.lift > 0. => {
                            let (provider, model) = (provider.clone(), model.clone());
                            let group = Group::Section;
                            let home = Pick::Model {
                                provider,
                                model,
                                group,
                            };
                            item(&home, GONE)
                        }
                        Left::Pick(pick) => item(pick, GONE),
                    };
                    seat(("gone", *key), placed, body)
                }
            })
        }
        // Tall enough for the offset in force while the menu shrinks: the
        // scroll box would pull a shorter one down at once.
        let list = div()
            .id("picker-scroll")
            .w_full()
            .h(px(tall))
            .overflow_y_scroll()
            .track_scroll(&scroll)
            .child(
                div()
                    .relative()
                    .w_full()
                    .flex_shrink_0()
                    .h(px((total as f32 * ROW).max(top + tall)))
                    .children(seats),
            );
        state.update(cx, |shown, _| (shown.lines, shown.items) = (rows, items));
        Some(
            body.child(list)
                .when_some(hints, |body, hints| {
                    body.child(
                        row()
                            .h(px(26.))
                            .px(px(9.))
                            .gap(px(5.))
                            .flex_shrink_0()
                            .text_size(px(11.))
                            .text_color(rgb(FAINT))
                            .children(hints),
                    )
                })
                .into_any_element(),
        )
    }

    /// The effort slider: a small card over its chip.
    fn effort_popover(&mut self, w: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        const WIDTH: f32 = 250.;
        const PAD: f32 = 10.;
        // Two lines of a level's description, so the card keeps its height
        // while the thumb moves.
        const HINT: f32 = 32.;
        if self.popup == Popup::Effort && self.effort().is_none() {
            // The model was swapped for one without levels.
            self.popup = Popup::None;
        }
        let shown = reveal("effort-popover", self.popup == Popup::Effort, 200, w, cx);
        if shown <= 0.001 {
            self.composer.effort_drag = false;
            return None;
        }
        let (model, level) = self.effort()?;
        let count = model.efforts.len();
        let at = model
            .efforts
            .iter()
            .position(|other| other == level)
            .unwrap_or(0);
        let label = effort_label(level).to_owned();
        let hint =
            (!model.hints.is_empty()).then(|| model.hints.get(level).cloned().unwrap_or_default());
        let fast = self.fast().map(|(tier, on)| (fast_hint(tier), on));
        let changes = self.composer.effort_changes;
        let name = self.model_name(&self.composer.provider, &self.composer.model);
        // The thumb glides from stop to stop; the fill and the dots follow it.
        let thumb = glide("effort-thumb", at as f32, 160, w, cx);
        let track = WIDTH - 2. * PAD - 2.;
        let x = stop_x(thumb, count, track);
        let spots = self.composer.spots.get();
        let (left, bottom) = chip_insets(spots[SPOT_FRAME], spots[SPOT_EFFORT], WIDTH);
        let owner = cx.weak_entity();
        let refocus = |this: &mut Self, w: &mut Window, cx: &mut Context<Self>| {
            // A pressed button takes focus; ← and → are read from the message box.
            this.composer
                .field
                .update(cx, |field, cx| field.focus(w, cx))
        };
        let slider = div()
            .relative()
            .w_full()
            .h(px(THUMB))
            .cursor_pointer()
            .child(
                div()
                    .absolute()
                    .left(px(0.))
                    .right(px(0.))
                    .top(px((THUMB - TRACK) / 2.))
                    .h(px(TRACK))
                    .rounded_full()
                    .bg(rgba(0x00000080))
                    .border_1()
                    .border_color(rgba(LINE)),
            )
            .child(
                div()
                    .absolute()
                    .left(px(0.))
                    .top(px((THUMB - TRACK) / 2.))
                    .h(px(TRACK))
                    .w(px(x + TRACK / 2.))
                    .rounded_full()
                    .bg(rgb(ACCENT)),
            )
            .children((0..count).map(|stop| {
                let stop = stop_x(stop as f32, count, track);
                div()
                    .absolute()
                    .left(px(stop - 2.))
                    .top(px(THUMB / 2. - 2.))
                    .size(px(4.))
                    .rounded_full()
                    .bg(rgba(if stop <= x { 0x0a0b0f73 } else { 0xffffff47 }))
            }))
            .child(
                div()
                    .absolute()
                    .left(px(x - THUMB / 2.))
                    .top(px(0.))
                    .size(px(THUMB))
                    .rounded_full()
                    .bg(rgb(0xffffff))
                    .shadow(glow(0x000000, 0x99)),
            )
            .child(
                // The pointer is followed past the edges of the track, which
                // an element's own mouse handlers would not do.
                canvas(
                    |_, _, _| {},
                    move |bounds, _, window, _| {
                        let slide = {
                            let owner = owner.clone();
                            move |at: Point<Pixels>, cx: &mut App| {
                                let x = (at.x - bounds.origin.x).as_f32();
                                let stop = nearest_stop(x, count, bounds.size.width.as_f32());
                                let _ =
                                    owner.update(cx, |this, cx| this.slide_effort(Some(stop), cx));
                            }
                        };
                        let (press, owner) = (slide.clone(), owner.clone());
                        let held = owner.clone();
                        window.on_mouse_event(move |event: &MouseDownEvent, phase, window, cx| {
                            if phase == DispatchPhase::Bubble
                                && event.button == MouseButton::Left
                                && bounds.contains(&event.position)
                            {
                                press(event.position, cx);
                                let _ = held.update(cx, |this, _| this.composer.effort_drag = true);
                                // Focus stays in the message box.
                                window.prevent_default();
                                cx.stop_propagation()
                            }
                        });
                        // Both ask whether a drag is on when the event
                        // arrives: a quick click presses and lets go within
                        // one frame, before anything is drawn again.
                        let dragging = owner.clone();
                        window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
                            if phase == DispatchPhase::Capture
                                && dragging
                                    .read_with(cx, |this, _| this.composer.effort_drag)
                                    .unwrap_or(false)
                            {
                                slide(event.position, cx)
                            }
                        });
                        window.on_mouse_event(move |_: &MouseUpEvent, phase, _, cx| {
                            if phase == DispatchPhase::Capture {
                                let _ =
                                    owner.update(cx, |this, _| this.composer.effort_drag = false);
                            }
                        });
                    },
                )
                .absolute()
                .size_full(),
            );
        let head = row()
            .w_full()
            .gap(px(4.))
            // Only a model with a faster tier has the bolt: lit while its
            // turns run on it. The lowest level is one press on the track.
            .map(|head| match fast {
                Some((hint, on)) => head.child(
                    icon_button("effort-fast", hint, "zap")
                        .size(px(30.))
                        .when(on, |bolt| picked(bolt).text_color(rgb(ACCENT)))
                        .on_click(cx.listener(move |this, _, w, cx| {
                            this.toggle_fast(cx);
                            refocus(this, w, cx)
                        })),
                ),
                // The level's name stays in the middle of the card.
                None => head.child(div().size(px(30.)).flex_shrink_0()),
            })
            .child(
                control("effort-model", "Choose model")
                    .flex_1()
                    .min_w_0()
                    .h(px(40.))
                    .flex_col()
                    .justify_center()
                    .gap(px(0.))
                    .rounded(px(12.))
                    .child(
                        div()
                            .text_size(px(14.))
                            .font_weight(FontWeight::BOLD)
                            .text_color(rgb(ACCENT))
                            .child(label),
                    )
                    .child(
                        row()
                            .gap(px(2.))
                            .child(dim(short(&name, 22)).text_size(px(11.5)))
                            .child(glyph("chevron-right", 11.).text_color(rgb(FAINT))),
                    )
                    .on_click(cx.listener(|this, _, w, cx| this.popup(Popup::Model, w, cx))),
            )
            .child(
                icon_button("effort-reset", "Reset to default", "rotate-ccw")
                    .size(px(30.))
                    .on_click(cx.listener(move |this, _, w, cx| {
                        this.slide_effort(None, cx);
                        refocus(this, w, cx)
                    })),
            );
        Some(
            glass()
                .id("effort-popover")
                .occlude()
                .absolute()
                .left(left)
                .bottom(bottom)
                .mb(px(8. - (1. - shown) * 10.))
                .opacity(shown)
                .w(px(WIDTH))
                .rounded(px(20.))
                .p(px(PAD))
                .gap(px(8.))
                // A press on the card itself must not take focus from the message box.
                .on_mouse_down(MouseButton::Left, |_, window, cx| {
                    window.prevent_default();
                    cx.stop_propagation()
                })
                .on_mouse_down_out(cx.listener(|this, press: &MouseDownEvent, _, cx| {
                    if this.popup == Popup::Effort && !this.on_chip(press.position) {
                        this.popup = Popup::None;
                        cx.notify()
                    }
                }))
                .child(head)
                .when_some(hint, |card, hint| {
                    // Each level's line fades in as the thumb lands on it.
                    let fresh = appear(
                        SharedString::from(format!("effort-hint-{changes}")),
                        260,
                        w,
                        cx,
                    );
                    card.child(
                        div()
                            .id("effort-hint")
                            .px(px(4.))
                            .h(px(HINT))
                            .overflow_hidden()
                            .text_size(px(11.5))
                            .line_height(px(HINT / 2.))
                            .text_color(rgb(MUTED))
                            .opacity(0.35 + 0.65 * fresh)
                            .child(hint),
                    )
                })
                .child(slider)
                .into_any_element(),
        )
    }

    pub(super) fn composer_view(
        &mut self,
        width: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let compact = width < 640.;
        let tiny = width < 520.;
        let field = self.composer.field.read(cx);
        let handoff = send::handoff(field.atoms());
        let text = field.text().trim();
        let disabled = text.is_empty()
            || handoff.is_some_and(|(chip, _)| text.len() == chip.range.len())
            || self.composer.submitted.is_some();
        let routed = handoff.is_some();
        let running = self
            .messages
            .last()
            .filter(|m| m.state == "running" && !routed);
        let owned = self
            .thread()
            .and_then(|t| t.agent.as_ref())
            .is_some_and(|a| a.mine);
        let guiding = owned
            && running.is_some_and(|m| supports_guidance(&m.provider))
            && self.composer.pictures.is_empty();
        let device = self.executor();
        let provider = self.composer.provider.as_str();
        let model = self.composer.model.as_str();
        let menu_open = self.popup.composer();
        let effort = self
            .effort()
            .map(|(_, level)| effort_label(level).to_owned());
        let levelled = effort.is_some();
        let fast = matches!(self.fast(), Some((_, true)));
        if !levelled {
            // No chip this frame: forget where the last one was.
            let mut spots = self.composer.spots.get();
            spots[SPOT_EFFORT] = Bounds::default();
            self.composer.spots.set(spots);
        }
        // Each change of level replays a short pop on the chip's label.
        let changes = self.composer.effort_changes;
        let pop = if changes > 0 && levelled {
            appear(
                SharedString::from(format!("effort-pop-{changes}")),
                420,
                w,
                cx,
            )
        } else {
            1.
        };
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
                    ghost(
                        "mention",
                        "Add or remove context · files, repositories, machines and cards",
                        "at-sign",
                    )
                    .relative()
                    .child(self.spot(SPOT_CONTEXT))
                    .when(self.popup == Popup::Context, picked)
                    .on_click(cx.listener(|this, _, w, cx| this.popup(Popup::Context, w, cx))),
                )
            })
            .child(
                control("model-select", "Choose agent and model")
                    .relative()
                    .h(px(34.))
                    .pl(px(9.))
                    .pr(px(10.))
                    .ml(px(4.))
                    .gap(px(7.))
                    .rounded_full()
                    .bg(rgba(TINT))
                    .when(self.popup == Popup::Model, picked)
                    .child(provider_glyph(provider, 15.))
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
                    .child(self.spot(SPOT_MODEL))
                    .on_click(cx.listener(|this, _, w, cx| this.popup(Popup::Model, w, cx))),
            )
            .when_some(effort, |e, label| {
                e.child(
                    control("effort-select", "Choose effort")
                        .relative()
                        .h(px(34.))
                        .px(px(9.))
                        .gap(px(6.))
                        .rounded_full()
                        .text_color(rgb(MUTED))
                        .when(self.popup == Popup::Effort, picked)
                        // Not over its own open slider, which says more.
                        .when(self.popup != Popup::Effort, |e| {
                            e.tooltip(|w, c| {
                                Tooltip::new("Effort · ⇧Tab for the next level").build(w, c)
                            })
                        })
                        .child(glyph("gauge", 15.))
                        .when(!tiny, |e| {
                            e.child(
                                rise(div(), pop, 6.)
                                    .text_color(rgb(blend(ACCENT, TEXT, pop)))
                                    .child(label),
                            )
                        })
                        // Turns run on the faster tier: said without opening the slider.
                        .when(fast, |e| {
                            e.child(glyph("zap", 12.).text_color(rgb(ACCENT)).ml(px(-2.)))
                        })
                        .child(self.spot(SPOT_EFFORT))
                        .on_click(cx.listener(|this, _, w, cx| this.popup(Popup::Effort, w, cx))),
                )
            })
            .child(
                control("executor", "Choose where this runs")
                    .relative()
                    .h(px(34.))
                    .px(px(9.))
                    .gap(px(6.))
                    .rounded_full()
                    .text_color(rgb(MUTED))
                    .when(self.popup == Popup::Device, picked)
                    .child(glyph("monitor", 15.))
                    .when(!compact, |e| e.child(short(&device.name, 18)))
                    .child(self.spot(SPOT_DEVICE))
                    .on_click(cx.listener(|this, _, w, cx| this.popup(Popup::Device, w, cx))),
            )
            .child(space())
            // The effort chip takes the room the key hints had in a narrow composer.
            .when(!compact && (width >= 800. || !levelled), |e| {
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
                                [
                                    ("↵", if guiding { "guide" } else { "send" }),
                                    ("⇧↵", "new line"),
                                    ("/", "commands"),
                                ]
                            }
                            .into_iter()
                            .flat_map(|(key, hint)| [kbd(key), div().mr(px(4.)).child(hint)]),
                        ),
                )
            })
            .when(guiding && !disabled, |e| {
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
            })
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
                    if routed {
                        "Start a new chat and worktree · Enter"
                    } else {
                        "Send message · Enter"
                    },
                    if routed { "arrow-up-right" } else { "arrow-up" },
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
            .pb(px(BOTTOM_PAD))
            .child(
                col()
                    .relative()
                    .w_full()
                    .max_w(px(896.))
                    .child(self.spot(SPOT_FRAME))
                    .child(
                        pane()
                            .relative()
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
                            .children(self.handoff_bar(cx))
                            .child(
                                div()
                                    .relative()
                                    .px(px(13.))
                                    .pt(px(12.))
                                    .pb(px(6.))
                                    .when_some(
                                        self.composer
                                            .flight
                                            .as_ref()
                                            .filter(|_| self.composer.field.read(cx).is_empty()),
                                        |el, flight| el.opacity(flight.placeholder()),
                                    )
                                    // While the effort slider is open, ← and →
                                    // move it instead of the caret.
                                    .capture_action(cx.listener(|this, _: &MoveLeft, _, cx| {
                                        this.effort_key(-1, cx)
                                    }))
                                    .capture_action(cx.listener(|this, _: &MoveRight, _, cx| {
                                        this.effort_key(1, cx)
                                    }))
                                    .child(self.composer.field.clone())
                                    .children(self.usage_readout(width, w, cx)),
                            )
                            .child(tools),
                    )
                    .children(self.picker(width, w, cx))
                    .children(self.usage_card(w, cx))
                    .children(self.effort_popover(w, cx)),
            )
    }
}

#[cfg(test)]
mod tests {
    // Named one by one: a glob would bring in the toolkit's own `test`
    // attribute in place of the standard one.
    use super::{
        Bounds, Group, Held, Key, ModelRow, Pick, RECENT_KEPT, Tier, arrange, blend, chip_insets,
        effort_in_force, effort_label, effort_step, fast_hint, home, line_up, nearest_stop, point,
        px, remember_recent, size, stop_x,
    };

    #[test]
    fn picker_follows_the_chip_independently_of_draft_height() {
        let chip = Bounds::new(point(px(460.), px(730.)), size(px(120.), px(34.)));
        for height in [110., 310.] {
            let frame = Bounds::new(
                point(px(330.), px(775. - height)),
                size(px(896.), px(height)),
            );
            assert_eq!(chip_insets(frame, chip, 560.), (px(130.), px(45.)));
            assert_eq!(chip_insets(frame, chip, 250.), (px(130.), px(45.)));
        }
        let narrow = Bounds::new(point(px(330.), px(465.)), size(px(360.), px(310.)));
        assert_eq!(chip_insets(narrow, chip, 250.), (px(110.), px(45.)));
        assert_eq!(chip_insets(narrow, chip, 360.), (px(0.), px(45.)));
    }

    const FOUND: [(&str, &str); 6] = [
        ("claude", "default"),
        ("claude", "opus"),
        ("claude", "haiku"),
        ("codex", "gpt"),
        ("omp", "anthropic/sonnet"),
        ("omp", "openrouter/qwen"),
    ];
    fn keys(list: &[&str]) -> Vec<String> {
        list.iter().map(|key| key.to_string()).collect()
    }
    /// The menu as text: `*`, `~` and a space mark Favorites, Recent and a
    /// provider's own rows; `[key n]` is a heading, `+` when folded.
    fn outline(picks: &[Pick]) -> Vec<String> {
        picks
            .iter()
            .map(|pick| match pick {
                Pick::Model {
                    provider,
                    model,
                    group,
                } => {
                    let mark = match group {
                        Group::Favorites => '*',
                        Group::Recent => '~',
                        Group::Section => ' ',
                    };
                    format!("{mark}{provider}:{model}")
                }
                Pick::Section {
                    key, count, open, ..
                } => format!("[{key} {count}]{}", if *open { "" } else { "+" }),
                _ => "?".into(),
            })
            .collect()
    }

    #[test]
    fn favorites_then_recent_then_every_provider() {
        let favorites = keys(&["codex:gpt", "gone:model"]);
        let recent = keys(&["claude:haiku", "codex:gpt", "omp:openrouter/qwen"]);
        let picks = arrange(&FOUND, &favorites, &recent, &[], false);
        assert_eq!(
            outline(&picks),
            [
                "*codex:gpt",
                "~claude:haiku",
                "~omp:openrouter/qwen",
                "[claude 3]",
                " claude:default",
                " claude:opus",
                " claude:haiku",
                "[codex 1]",
                " codex:gpt",
                "[omp/anthropic 1]",
                " omp:anthropic/sonnet",
                "[omp/openrouter 1]",
                " omp:openrouter/qwen",
            ]
        );
    }
    #[test]
    fn recent_lists_five_that_are_on_offer() {
        let found = (0..9)
            .map(|n| ("claude", ["a", "b", "c", "d", "e", "f", "g", "h", "i"][n]))
            .collect::<Vec<_>>();
        let recent = keys(&[
            "claude:a",
            "claude:zz",
            "claude:b",
            "claude:c",
            "claude:d",
            "claude:e",
            "claude:f",
            "claude:g",
        ]);
        let picks = arrange(&found, &keys(&["claude:b"]), &recent, &[], false);
        let listed = outline(&picks)
            .into_iter()
            .filter(|row| row.starts_with('~'))
            .collect::<Vec<_>>();
        assert_eq!(
            listed,
            [
                "~claude:a",
                "~claude:c",
                "~claude:d",
                "~claude:e",
                "~claude:f"
            ]
        );
    }
    #[test]
    fn a_folded_section_keeps_its_heading_and_count() {
        let folded = keys(&["claude", "omp/openrouter"]);
        let picks = arrange(&FOUND, &[], &[], &folded, false);
        assert_eq!(
            outline(&picks),
            [
                "[claude 3]+",
                "[codex 1]",
                " codex:gpt",
                "[omp/anthropic 1]",
                " omp:anthropic/sonnet",
                "[omp/openrouter 1]+",
            ]
        );
    }
    #[test]
    fn a_search_lists_matches_inside_folded_sections() {
        let matches = [("omp", "openrouter/qwen"), ("claude", "opus")];
        let picks = arrange(
            &matches,
            &keys(&["claude:opus"]),
            &keys(&["claude:opus"]),
            &keys(&["claude", "omp/openrouter"]),
            true,
        );
        // Best match first, no Favorites or Recent, no headings to fold.
        assert_eq!(outline(&picks), [" omp:openrouter/qwen", " claude:opus"]);
    }
    #[test]
    fn the_cursor_starts_on_the_model_in_use() {
        let recent = keys(&["claude:haiku"]);
        let picks = arrange(&FOUND, &[], &recent, &[], false);
        // Its first listing, which is the one under Recent.
        assert_eq!(home(&picks, "claude", "haiku"), 0);
        assert_eq!(home(&picks, "claude", "opus"), 3);
        // Folded away: the heading that would open it.
        let picks = arrange(&FOUND, &[], &[], &keys(&["omp/openrouter"]), false);
        assert_eq!(outline(&picks)[8], "[omp/openrouter 1]+");
        assert_eq!(home(&picks, "omp", "openrouter/qwen"), 8);
        assert_eq!(home(&picks, "agy", "gemini"), 0);
    }
    #[test]
    fn a_row_is_found_again_after_the_rows_change() {
        let before = arrange(&FOUND, &[], &[], &[], false);
        let held = Held::of(&before[2]).unwrap();
        // Starring another model puts a row above it.
        let after = arrange(&FOUND, &keys(&["codex:gpt"]), &[], &[], false);
        assert_eq!(outline(&before)[2], " claude:opus");
        assert_eq!(after.iter().position(|pick| held.is(pick)), Some(3));
        // The same model under Favorites is a different row.
        let starred = arrange(&FOUND, &keys(&["claude:opus"]), &[], &[], false);
        assert!(!held.is(&starred[0]));
        assert!(held.is(&starred[3]));
    }
    /// What the menu's motion knows each row by, captions included.
    fn row_keys(picks: &[Pick]) -> Vec<Key> {
        line_up(picks).iter().map(|line| line.key(picks)).collect()
    }

    #[test]
    fn a_row_is_known_by_what_it_is_not_where_it_is() {
        let plain = arrange(&FOUND, &[], &[], &[], false);
        let starred = arrange(&FOUND, &keys(&["claude:haiku"]), &[], &[], false);
        let (before, after) = (row_keys(&plain), row_keys(&starred));
        // The Favorites caption and the new listing come in on top. Every
        // row there was is still there under its own key, two lines down.
        assert_eq!(after[2..], before[..]);
        let mut unique = after.clone();
        unique.sort();
        unique.dedup();
        assert_eq!(unique.len(), before.len() + 2);
        // The new listing is one of the model's, as is the one whose star
        // was pressed: the first flies in from the second.
        let pressed = Held::Model(Group::Section, "claude".into(), "haiku".into());
        let kin = pressed.kin().unwrap();
        assert!(kin.contains(&after[1]) && kin.contains(&pressed.key()));
        assert!(before.contains(&pressed.key()) && !before.contains(&after[1]));

        // A folded section keeps its heading's key, and loses its rows'.
        let folded = row_keys(&arrange(&FOUND, &[], &[], &keys(&["claude"]), false));
        assert_eq!(folded[0], before[0]);
        assert_eq!(folded[1..], before[4..]);
        assert_eq!(Held::Section("claude".into()).key(), before[0]);
    }

    #[test]
    fn a_model_id_may_hold_a_colon() {
        let found = [("omp", "openrouter/deepseek-flash:free")];
        let key = keys(&["omp:openrouter/deepseek-flash:free"]);
        let picks = arrange(&found, &key, &[], &[], false);
        assert_eq!(outline(&picks)[0], "*omp:openrouter/deepseek-flash:free");
    }
    #[test]
    fn recent_models_are_newest_first_without_repeats() {
        let mut recent = keys(&["a:1", "b:2", "c:3"]);
        remember_recent(&mut recent, "b:2".into());
        assert_eq!(recent, ["b:2", "a:1", "c:3"]);
        for n in 0..20 {
            remember_recent(&mut recent, format!("m:{n}"));
        }
        assert_eq!(recent.len(), RECENT_KEPT);
        assert_eq!(recent[0], "m:19");
        assert!(!recent.contains(&"b:2".to_owned()));
    }

    fn model(efforts: &[&str], effort: &str) -> ModelRow {
        ModelRow {
            efforts: keys(efforts),
            effort: effort.into(),
            ..Default::default()
        }
    }
    #[test]
    fn effort_steps_stop_at_the_ends_unless_wrapping() {
        let levels = keys(&["low", "medium", "high"]);
        assert_eq!(effort_step(&levels, "low", 1, false), Some("medium"));
        assert_eq!(effort_step(&levels, "high", 1, false), Some("high"));
        assert_eq!(effort_step(&levels, "low", -1, false), Some("low"));
        assert_eq!(effort_step(&levels, "high", 1, true), Some("low"));
        assert_eq!(effort_step(&levels, "low", -1, true), Some("high"));
        assert_eq!(effort_step(&levels, "max", 1, true), None);
        assert_eq!(effort_step(&[], "low", 1, true), None);
    }
    #[test]
    fn effort_falls_back_to_the_default_then_the_middle() {
        let row = model(&["low", "medium", "high", "xhigh"], "high");
        let chosen = |level: &str| effort_in_force(&row, Some(&level.to_owned()));
        assert_eq!(chosen("low"), Some("low"));
        // A level the model no longer offers is not kept.
        assert_eq!(chosen("max"), Some("high"));
        assert_eq!(effort_in_force(&row, None), Some("high"));
        let unnamed = model(&["low", "medium", "high"], "");
        assert_eq!(effort_in_force(&unnamed, None), Some("medium"));
        assert_eq!(effort_in_force(&model(&[], "high"), None), None);
    }
    #[test]
    fn the_bolt_names_the_tier_in_its_harness_words() {
        let tier = |detail: &str| Tier {
            id: "priority".into(),
            detail: detail.into(),
        };
        assert_eq!(
            fast_hint(&tier("2x speed, increased usage")),
            "Fast · 2x speed, increased usage"
        );
        assert_eq!(fast_hint(&tier("")), "Fast");
    }
    #[test]
    fn effort_names() {
        assert_eq!(effort_label("xhigh"), "Extra High");
        assert_eq!(effort_label("minimal"), "Minimal");
        assert_eq!(effort_label("persistent"), "Persistent");
        assert_eq!(effort_label("ultra"), "Ultra");
        assert_eq!(effort_label("turbo"), "turbo");
    }
    #[test]
    fn the_slider_snaps_to_the_nearest_stop() {
        // Four stops on a 222 px track: at 11, 77.67, 144.33 and 211.
        let width = 222.;
        assert_eq!(stop_x(0., 4, width), 11.);
        assert_eq!(stop_x(3., 4, width), 211.);
        assert_eq!(nearest_stop(-40., 4, width), 0);
        assert_eq!(nearest_stop(44., 4, width), 0);
        assert_eq!(nearest_stop(45., 4, width), 1);
        assert_eq!(nearest_stop(150., 4, width), 2);
        assert_eq!(nearest_stop(900., 4, width), 3);
        // Every stop is the nearest one to where it is drawn.
        for stop in 0..6 {
            assert_eq!(nearest_stop(stop_x(stop as f32, 6, width), 6, width), stop);
        }
        assert_eq!(nearest_stop(100., 1, width), 0);
        assert_eq!(stop_x(0., 1, width), 11.);
    }
    #[test]
    fn colours_blend_by_channel() {
        assert_eq!(blend(0xff0000, 0x0000ff, 0.), 0xff0000);
        assert_eq!(blend(0xff0000, 0x0000ff, 1.), 0x0000ff);
        assert_eq!(blend(0x000000, 0xffffff, 0.5), 0x808080);
    }
}
