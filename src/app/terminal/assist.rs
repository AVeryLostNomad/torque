//! The prompt's assistant: completions in a popover at the caret, a sentence
//! from the small model about what the line will do, and "Draft a command",
//! which turns plain English into a command to review before it runs.
use super::shell::{self, Item, ItemKind, Kind, Slot, Sources};
use super::*;
use std::{ops::Range, time::Instant};

const ROW: f32 = 28.;
/// Rows on show at once; the rest scroll.
const ROWS: usize = 8;
const WIDTH: f32 = 440.;
const HINT: f32 = 46.;
const LINE: f32 = 17.;
/// The tallest the popover gets: it opens under the caret only with this much room.
const TALLEST: f32 = HINT + ROWS as f32 * ROW + 3. * LINE + 50.;
/// A folder's listing is trusted this long: a command may have changed it.
const FRESH: Duration = Duration::from_secs(8);
/// PATH is listed once and asked about again only this often.
const PROGRAMS_FRESH: Duration = Duration::from_secs(600);
/// How long the line must rest before the model is asked about it.
const SETTLED: Duration = Duration::from_millis(900);

pub(in crate::app) const PLACEHOLDER: &str = "Run anything: npm test, ls src, .\\build.cmd…";
const DRAFT_PLACEHOLDER: &str = "Describe a command: find every png bigger than 1 MB…";
const NO_MODEL: &str =
    "Drafting needs a model. Connect a provider or sign in to Claude or Codex in Settings.";
/// The keys that switch the prompt to "Draft a command".
pub(super) fn draft_keys() -> &'static str {
    if cfg!(target_os = "macos") {
        "⌘I"
    } else {
        "Ctrl I"
    }
}

/// A list the engine sent, and the folder it was read in.
struct Listed {
    cwd: String,
    at: Instant,
    /// Nothing has run since it was read.
    current: bool,
    items: Vec<Suggestion>,
}
/// The signature of the command being typed, the piece under the caret marked.
struct Hint {
    pieces: Vec<(&'static str, bool)>,
    /// How many of the pieces name the command.
    names: usize,
    about: &'static str,
}
struct Sentence {
    summary: String,
    destructive: bool,
}
enum Told<'a> {
    Nothing,
    Asking,
    Known(&'a Sentence),
}
enum Drafting {
    Typing,
    /// The request the model is turning into a command.
    Asking(String),
    Failed(String),
}
struct Draft {
    /// What the prompt held before, which Esc brings back.
    before: String,
    state: Drafting,
}
/// What the model said about the command it drafted, shown under it.
struct Note {
    text: String,
    before: String,
}
type ListKey = (&'static str, String);

#[derive(Default)]
pub(in crate::app) struct Assist {
    items: Vec<Item>,
    choice: usize,
    /// The first row on show.
    top: usize,
    wheel: f32,
    hint: Option<Hint>,
    /// The word a row would replace.
    span: Range<usize>,
    /// The text and caret the rows were worked out for.
    seen: (String, usize),
    /// The rows and the hint are for the line as it stands. They stay drawn
    /// after that while the popover fades.
    offer: bool,
    /// The line is being typed: rows are offered. A line recalled from
    /// history or put there by a click gets none, so ↑ keeps walking history.
    live: bool,
    /// Esc put the popover away until the line is typed in again.
    closed: bool,
    /// The rows are for an earlier word while the engine lists this one.
    waiting: bool,
    /// The prompt's next change is not typing.
    quiet: bool,
    lists: HashMap<ListKey, Listed>,
    asked: HashMap<ListKey, Instant>,
    /// The folder waiting out its delay before it is asked for.
    delayed: Option<ListKey>,
    turn: u64,
    /// How many commands there were and how many had ended when the folders were read.
    ran: (usize, usize),
    /// What the model said each line does, by device and line.
    sentences: HashMap<String, Sentence>,
    /// The device and line the sentences are looked up by.
    key: String,
    explaining: Option<String>,
    explain_turn: u64,
    draft: Option<Draft>,
    note: Option<Note>,
    /// Where the popover hangs, kept so that it fades where it stood.
    anchor: Cell<Option<Bounds<Pixels>>>,
    /// Where it was last drawn: a press there is not a press outside the terminal.
    frame: Rc<Cell<Bounds<Pixels>>>,
}
impl Assist {
    pub(super) fn drafting(&self) -> bool {
        self.draft.is_some()
    }
    pub(super) fn asking(&self) -> bool {
        matches!(
            self.draft,
            Some(Draft {
                state: Drafting::Asking(_),
                ..
            })
        )
    }
    fn told(&self) -> Told<'_> {
        match self.sentences.get(&self.key) {
            Some(sentence) if !sentence.summary.is_empty() => Told::Known(sentence),
            Some(_) => Told::Nothing,
            None if self.explaining.as_ref() == Some(&self.key) => Told::Asking,
            None => Told::Nothing,
        }
    }
    /// Whether there is anything to show for the line as it stands.
    fn showing(&self) -> bool {
        self.offer
            && !self.closed
            && self.draft.is_none()
            && (!self.items.is_empty()
                || self.live && self.hint.is_some()
                || !matches!(self.told(), Told::Nothing))
    }
    fn has_rows(&self) -> bool {
        self.showing() && !self.items.is_empty()
    }
    /// The engine that was asked is gone: nothing it was asked will be answered.
    pub(in crate::app) fn engine_restarted(&mut self) {
        self.asked.clear();
        self.delayed = None;
        self.explaining = None;
        if let Some(draft) = &mut self.draft
            && matches!(draft.state, Drafting::Asking(_))
        {
            draft.state =
                Drafting::Failed("The engine restarted. Press Enter to try again.".into());
        }
    }
}

fn icon(kind: ItemKind) -> &'static str {
    match kind {
        ItemKind::Script => "square-terminal",
        ItemKind::Program => "terminal",
        ItemKind::History => "clock",
        ItemKind::Saved => "bookmark",
        ItemKind::Flag => "flag",
        ItemKind::Sub => "chevron-right",
        ItemKind::Folder => "folder",
        ItemKind::File => "file",
        ItemKind::Task => "play",
        ItemKind::Branch => "git-branch",
        ItemKind::Target => "box",
    }
}

impl Torque {
    /// A question for the engine that nothing waits on: its answer names it.
    fn ask(&self, question: Value) {
        if let Some(bridge) = &self.bridge {
            bridge.send(question);
        }
    }
    fn here(&self) -> bool {
        self.console.device.is_empty() || self.console.device == self.workspace.hardware.id
    }
    /// Puts text in the prompt that nobody typed: no rows are offered for it.
    pub(super) fn fill_prompt(
        &mut self,
        text: impl Into<String>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.console.assist.quiet = true;
        self.fields.script.update(cx, |field, cx| {
            field.set_text(text, w, cx);
            field.focus(w, cx)
        });
    }
    /// Empties the open conversation's terminal, as `clear` does in any
    /// shell. What is still running stays.
    pub(super) fn clear_terminal(&mut self, cx: &mut Context<Self>) {
        let (project, thread) = (&self.workspace.project, &self.workspace.thread);
        self.console
            .jobs
            .retain(|j| j.exit.is_none() || j.project != *project || j.thread != *thread);
        cx.notify()
    }

    /// The engine's list of `kind` (for `dir`, when it is of a folder), asked
    /// for when there is none or it is old. Returns whether there is none
    /// yet: an old one serves until the new one is in.
    fn want(&mut self, kind: &'static str, dir: &str, cx: &mut Context<Self>) -> bool {
        let key = (kind, dir.to_owned());
        let now = Instant::now();
        let cwd = &self.workspace.cwd;
        let assist = &mut self.console.assist;
        let programs = kind == "commands";
        // What was read in another conversation's folder says nothing about this one.
        if !programs && assist.lists.get(&key).is_some_and(|list| list.cwd != *cwd) {
            assist.lists.remove(&key);
        }
        let known = assist.lists.get(&key);
        let fresh = if programs { PROGRAMS_FRESH } else { FRESH };
        if known.is_some_and(|list| list.current && now.duration_since(list.at) < fresh) {
            return false;
        }
        let missing = known.is_none();
        let lately = |at: &Instant| now.duration_since(*at) < Duration::from_secs(2);
        if assist.asked.get(&key).is_some_and(lately) || assist.delayed.as_ref() == Some(&key) {
            return missing;
        }
        if kind != "paths" {
            assist.asked.insert(key, now);
            self.ask(json!({"op":"complete","kind":kind}));
            return missing;
        }
        // A path is typed through folder after folder: only the one the
        // caret rests in is read.
        assist.turn += 1;
        let turn = assist.turn;
        assist.delayed = Some(key.clone());
        cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(60))
                .await;
            let _ = this.update(cx, |this, _| {
                let assist = &mut this.console.assist;
                if assist.turn != turn {
                    return;
                }
                assist.delayed = None;
                let question = json!({"op":"complete","kind":"paths","dir":key.1});
                assist.asked.insert(key, Instant::now());
                this.ask(question)
            });
        })
        .detach();
        missing
    }
    fn files(
        &mut self,
        kind: ItemKind,
        typed: &str,
        items: &mut Vec<Item>,
        cx: &mut Context<Self>,
    ) -> bool {
        // Another device's folders are not this one's: nothing is offered for them.
        if !self.here() {
            return false;
        }
        let (dir, name) = shell::split_path(typed);
        let waiting = self.want("paths", dir, cx);
        if let Some(list) = self.console.assist.lists.get(&("paths", dir.to_owned())) {
            items.extend(shell::listed(kind, &list.items, name));
        }
        waiting
    }
    fn names(
        &mut self,
        list: &'static str,
        kind: ItemKind,
        typed: &str,
        items: &mut Vec<Item>,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.here() {
            return false;
        }
        let waiting = self.want(list, "", cx);
        if let Some(list) = self.console.assist.lists.get(&(list, String::new())) {
            items.extend(shell::listed(kind, &list.items, typed));
        }
        waiting
    }
    fn programs(
        &mut self,
        typed: &str,
        before: &str,
        items: &mut Vec<Item>,
        cx: &mut Context<Self>,
    ) {
        let here = self.here();
        if here {
            // Until PATH is listed the built-in table stands in.
            self.want("commands", "", cx);
        }
        let listed = self.console.assist.lists.get(&("commands", String::new()));
        let sources = Sources {
            history: &self.console.history,
            saved: self
                .workspace
                .actions
                .iter()
                .map(|action| (action.title.as_str(), action.source.as_str()))
                .collect(),
            programs: listed
                .filter(|_| here)
                .map_or(&[][..], |list| list.items.as_slice()),
        };
        items.extend(shell::commands(typed, before, &sources));
    }

    /// Works out the popover for the prompt as it stands.
    pub(super) fn suggest(&mut self, cx: &mut Context<Self>) {
        let (text, caret) = {
            let field = self.fields.script.read(cx);
            (field.text().to_owned(), field.cursor())
        };
        let ran = (
            self.console.jobs.len(),
            self.console
                .jobs
                .iter()
                .filter(|j| j.exit.is_some())
                .count(),
        );
        let key = format!("{}\n{text}", self.console.device);
        let assist = &mut self.console.assist;
        assist.key = key;
        if ran != assist.ran {
            // A command started or ended: any folder may hold something else now.
            assist.ran = ran;
            assist.asked.clear();
            for (_, list) in assist
                .lists
                .iter_mut()
                .filter(|(key, _)| key.0 != "commands")
            {
                list.current = false;
            }
        }
        let parsed = (assist.draft.is_none() && !text.trim().is_empty())
            .then(|| shell::parse(&text, caret))
            .flatten();
        let Some(parsed) = parsed else {
            assist.seen = (text, caret);
            assist.offer = false;
            assist.waiting = false;
            return;
        };
        let place = shell::place(&parsed.words, &parsed.typed);
        let typed = parsed.typed.as_str();
        // A line run before completes the whole prompt: only from its end.
        let before = if caret == text.len() {
            text.as_str()
        } else {
            ""
        };
        let mut items = Vec::new();
        let mut waiting = false;
        if assist.live {
            let written = shell::pathlike(typed);
            if parsed.redirect || parsed.words.is_empty() && written {
                waiting = self.files(ItemKind::File, typed, &mut items, cx);
            } else if parsed.words.is_empty() {
                if !typed.is_empty() {
                    self.programs(typed, before, &mut items, cx);
                }
            } else if let Some(place) = &place {
                let kind = place.kind();
                if matches!(place.slot, Slot::Flags) {
                    items = shell::flags(place.spec, typed);
                } else {
                    waiting = match kind {
                        Kind::Sub | Kind::Run => {
                            items = shell::subs(place.spec, typed);
                            kind == Kind::Run
                                && self.names("scripts", ItemKind::Task, typed, &mut items, cx)
                        }
                        Kind::Script => {
                            self.names("scripts", ItemKind::Task, typed, &mut items, cx)
                        }
                        Kind::Branch => {
                            self.names("branches", ItemKind::Branch, typed, &mut items, cx)
                        }
                        Kind::Target => {
                            self.names("targets", ItemKind::Target, typed, &mut items, cx)
                        }
                        Kind::Path => self.files(ItemKind::File, typed, &mut items, cx),
                        Kind::Dir => self.files(ItemKind::Folder, typed, &mut items, cx),
                        Kind::Command => {
                            self.programs(typed, "", &mut items, cx);
                            false
                        }
                        Kind::Text => false,
                    };
                    // `bun run ./scripts/x.ts`: a word written as a path is one.
                    if written && !matches!(kind, Kind::Path | Kind::Dir) {
                        waiting |= self.files(ItemKind::File, typed, &mut items, cx);
                    }
                }
            } else if written || !typed.is_empty() && !typed.starts_with('-') {
                // A program the table lacks: its arguments are files more often than not.
                waiting = self.files(ItemKind::File, typed, &mut items, cx);
            }
            if !parsed.words.is_empty() {
                let lines = shell::lines(before, &self.console.history);
                items.extend(lines.into_iter().take(2));
                items.truncate(shell::LIMIT);
            }
        }
        let assist = &mut self.console.assist;
        // While the engine reads a folder the rows of a moment ago stay, so
        // the popover does not blink shut between two keys.
        let hold = waiting && items.is_empty() && !assist.items.is_empty();
        if !hold && assist.items != items {
            assist.items = items;
            (assist.choice, assist.top, assist.wheel) = (0, 0, 0.);
        }
        assist.waiting = hold;
        assist.hint = place.map(|place| Hint {
            pieces: place.signature(),
            names: place.path.len(),
            about: place.about(),
        });
        assist.span = parsed.span;
        assist.seen = (text, caret);
        assist.offer = true;
    }
    /// The prompt's text changed. `typed` is false for a line recalled from history.
    pub(in crate::app) fn prompt_edited(&mut self, typed: bool, cx: &mut Context<Self>) {
        let text = self.fields.script.read(cx).text().to_owned();
        let assist = &mut self.console.assist;
        let typed = !std::mem::take(&mut assist.quiet) && typed;
        let mut withdraw = false;
        if let Some(draft) = &mut assist.draft {
            if typed {
                // Typing over a request withdraws it; after a failure it starts over.
                withdraw = matches!(draft.state, Drafting::Asking(_));
                draft.state = Drafting::Typing;
            }
        } else {
            assist.live = typed && !text.trim().is_empty();
            if typed {
                assist.closed = false;
            }
            if text.is_empty() {
                assist.note = None;
            }
        }
        if withdraw {
            self.ask(json!({"op":"draft","request":""}));
        }
        self.suggest(cx);
        self.explain_later(text, cx);
    }
    /// The editor redrew: if only its caret moved, the rows follow it.
    pub(in crate::app) fn prompt_moved(&mut self, cx: &mut Context<Self>) {
        let field = self.fields.script.read(cx);
        let seen = &self.console.assist.seen;
        if seen.1 != field.cursor() || seen.0 != field.text() {
            self.suggest(cx);
            cx.notify()
        }
    }
    /// The terminal was pointed at another device: the line means something else there.
    pub(in crate::app) fn prompt_retargeted(&mut self, cx: &mut Context<Self>) {
        let text = self.fields.script.read(cx).text().to_owned();
        self.suggest(cx);
        self.explain_later(text, cx);
    }

    /// Asks the model what `line` will do once it has rested, unless it was
    /// asked before or does not read as a whole command.
    fn explain_later(&mut self, line: String, cx: &mut Context<Self>) {
        let here = self.here();
        let assist = &self.console.assist;
        let key = assist.key.clone();
        let stale = assist
            .explaining
            .as_ref()
            .is_some_and(|asked| *asked != key);
        // Nothing is asked for a popover that was put away, or about a line
        // that may hold a credential: nobody asked for that to leave this device.
        let quiet = assist.draft.is_some()
            || assist.note.is_some()
            || assist.closed
            || shell::guarded(&line);
        let known = assist.sentences.contains_key(&key) || assist.explaining.is_some() && !stale;
        let programs = assist
            .lists
            .get(&("commands", String::new()))
            .filter(|_| here);
        let whole = !quiet
            && !known
            && !self.workspace.assist.model.is_empty()
            && shell::whole(&line, |name, more| {
                shell::spec(name).is_some()
                    || shell::pathlike(name)
                    || match programs {
                        Some(list) => list.items.iter().any(|program| program.name == name),
                        // Elsewhere, or before PATH is listed: a word with arguments passes for a program.
                        None => more,
                    }
            });
        let assist = &mut self.console.assist;
        assist.explain_turn += 1;
        if stale {
            // The line changed under the question: its answer is no longer wanted.
            assist.explaining = None;
            self.ask(json!({"op":"explain","line":""}));
        }
        if !whole {
            return;
        }
        let turn = self.console.assist.explain_turn;
        let device = self.console.device.clone();
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(SETTLED).await;
            let _ = this.update(cx, |this, cx| {
                if this.console.assist.explain_turn != turn || !this.dock {
                    return;
                }
                this.console.assist.explaining = Some(key);
                this.ask(json!({"op":"explain","line":line,"device":device}));
                cx.notify()
            });
        })
        .detach();
    }
    pub(in crate::app) fn explained(
        &mut self,
        line: String,
        device: String,
        summary: String,
        destructive: bool,
    ) {
        let key = format!("{device}\n{line}");
        let assist = &mut self.console.assist;
        if assist.explaining.as_ref() == Some(&key) {
            assist.explaining = None;
        }
        if assist.sentences.len() >= 400 {
            assist.sentences.clear();
        }
        // An empty sentence is remembered too: the line is not asked about twice.
        let sentence = Sentence {
            summary,
            destructive,
        };
        assist.sentences.insert(key, sentence);
    }
    pub(in crate::app) fn completions(
        &mut self,
        kind: String,
        cwd: String,
        dir: String,
        items: Vec<Suggestion>,
        cx: &mut Context<Self>,
    ) {
        let kind = match kind.as_str() {
            "commands" => "commands",
            "paths" => "paths",
            "scripts" => "scripts",
            "branches" => "branches",
            "targets" => "targets",
            _ => return,
        };
        // An answer for a folder this conversation is no longer in is of no use.
        if kind != "commands" && cwd != self.workspace.cwd {
            return;
        }
        let key = (kind, dir);
        let assist = &mut self.console.assist;
        assist.asked.remove(&key);
        let list = Listed {
            cwd,
            at: Instant::now(),
            current: true,
            items,
        };
        assist.lists.insert(key, list);
        if assist.offer {
            self.suggest(cx);
        }
    }

    /// A key the prompt offers before acting on it: true when it was taken here.
    pub(in crate::app) fn prompt_key(
        &mut self,
        key: &str,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let assist = &mut self.console.assist;
        let rows = assist.has_rows();
        match key {
            // Plain English is edited like any text: ↑ moves the caret.
            "up" | "down" if assist.draft.is_some() => false,
            "up" | "down" if rows => {
                let count = assist.items.len();
                let step = if key == "up" { count - 1 } else { 1 };
                assist.choice = (assist.choice + step) % count;
                assist.top = assist.top.min(assist.choice);
                if assist.choice >= assist.top + ROWS {
                    assist.top = assist.choice + 1 - ROWS;
                }
                cx.notify();
                true
            }
            "up" | "down" => self.recall(key == "up", w, cx),
            "tab" if rows => {
                self.accept(w, cx);
                true
            }
            "tab" => assist.draft.is_some(),
            "escape" => self.prompt_escape(w, cx),
            _ => false,
        }
    }
    fn prompt_escape(&mut self, w: &mut Window, cx: &mut Context<Self>) -> bool {
        let assist = &mut self.console.assist;
        if assist.showing() {
            assist.closed = true;
            cx.notify();
        } else if assist.draft.is_some() {
            self.leave_draft(w, cx);
        } else if let Some(note) = assist.note.take() {
            // The drafted command goes; what was typed before it comes back.
            self.fill_prompt(note.before, w, cx);
        } else {
            return false;
        }
        true
    }
    /// → and End at the end of the line take the highlighted row, as Tab does.
    pub(super) fn accept_at_end(&mut self, w: &mut Window, cx: &mut Context<Self>) -> bool {
        let field = self.fields.script.read(cx);
        let at_end = field.cursor() == field.text().len();
        let take = at_end && self.console.assist.has_rows();
        if take {
            self.accept(w, cx);
        }
        take
    }
    fn accept(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let assist = &self.console.assist;
        let field = self.fields.script.read(cx);
        // Rows for an earlier word, or for text that has since changed, complete nothing.
        let stale =
            assist.waiting || assist.seen.1 != field.cursor() || assist.seen.0 != field.text();
        let Some(item) = assist.items.get(assist.choice).filter(|_| !stale) else {
            return;
        };
        if item.kind.whole() {
            let line = item.insert.clone();
            return self.fill_prompt(line, w, cx);
        }
        let span = assist.span.clone();
        let mut word = item.insert.clone();
        // A folder is typed on into; anything else is followed by the next word.
        let spaced = field.text()[span.end..].starts_with(char::is_whitespace);
        if item.kind != ItemKind::Folder && !word.ends_with('=') && !spaced {
            word.push(' ');
        }
        self.fields
            .script
            .update(cx, |field, cx| field.replace_range(span, &word, w, cx));
    }

    pub(super) fn toggle_draft(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.readonly() {
            return;
        }
        if self.console.assist.draft.is_some() {
            return self.leave_draft(w, cx);
        }
        let before = self.fields.script.read(cx).text().to_owned();
        let state = if self.workspace.assist.model.is_empty() {
            Drafting::Failed(NO_MODEL.into())
        } else {
            Drafting::Typing
        };
        let assist = &mut self.console.assist;
        // A command drafted a moment ago gives way; what was typed before it is still what Esc restores.
        let before = assist.note.take().map_or(before, |note| note.before);
        assist.draft = Some(Draft { before, state });
        self.fields.plain.set(true);
        self.fields
            .script
            .update(cx, |field, cx| field.set_placeholder(DRAFT_PLACEHOLDER, cx));
        self.fill_prompt("", w, cx);
        self.console.scroll.scroll_to_bottom();
        cx.notify()
    }
    /// Back to a prompt that runs what is typed.
    fn end_draft(&mut self, cx: &mut Context<Self>) -> Option<Draft> {
        let draft = self.console.assist.draft.take()?;
        if matches!(draft.state, Drafting::Asking(_)) {
            self.ask(json!({"op":"draft","request":""}));
        }
        self.fields.plain.set(false);
        self.fields
            .script
            .update(cx, |field, cx| field.set_placeholder(PLACEHOLDER, cx));
        Some(draft)
    }
    fn leave_draft(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if let Some(draft) = self.end_draft(cx) {
            self.fill_prompt(draft.before, w, cx);
        }
    }
    /// Enter in "Draft a command": the request goes to the model.
    pub(super) fn draft_command(&mut self, request: String, cx: &mut Context<Self>) {
        let device = self.console.device.clone();
        let Some(draft) = &mut self.console.assist.draft else {
            return;
        };
        if matches!(draft.state, Drafting::Asking(_)) {
            return;
        }
        if self.workspace.assist.model.is_empty() {
            draft.state = Drafting::Failed(NO_MODEL.into());
            return cx.notify();
        }
        draft.state = Drafting::Asking(request.clone());
        self.ask(json!({"op":"draft","request":request,"device":device}));
        cx.notify()
    }
    pub(in crate::app) fn drafted(
        &mut self,
        request: String,
        command: String,
        explanation: String,
        error: String,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // An answer to a request that was given up or typed over is dropped.
        let Some(draft) = &mut self.console.assist.draft else {
            return;
        };
        if !matches!(&draft.state, Drafting::Asking(asked) if *asked == request) {
            return;
        }
        if command.is_empty() {
            draft.state = Drafting::Failed(if error.is_empty() {
                "No command came back. Describe it another way and press Enter.".into()
            } else {
                error
            });
            return;
        }
        draft.state = Drafting::Typing;
        if let Some(draft) = self.end_draft(cx) {
            self.console.assist.note = Some(Note {
                text: explanation,
                before: draft.before,
            });
            // Put there to be read: only Enter runs it.
            self.fill_prompt(command, w, cx);
        }
    }

    /// Whether a press landed on the popover, which floats over whatever is behind it.
    pub(in crate::app) fn on_prompt_popover(&self, at: Point<Pixels>) -> bool {
        self.dock && self.console.assist.frame.get().contains(&at)
    }
    /// What leads the prompt's line: `›`, or a sparkle while it takes plain English.
    pub(super) fn prompt_lead(&self) -> Option<AnyElement> {
        let assist = &self.console.assist;
        assist.draft.as_ref()?;
        let mark = div().w(px(8.)).h(px(20.)).flex_shrink_0().relative().child(
            glyph("sparkles", 13.)
                .absolute()
                .left(px(-3.))
                .top(px(3.5))
                .text_color(rgb(ACCENT)),
        );
        Some(if assist.asking() {
            pulse("prompt-drafting", mark).into_any_element()
        } else {
            mark.into_any_element()
        })
    }
    /// The line under the prompt: how "Draft a command" is going, or what
    /// the model said about the command it drafted.
    pub(super) fn prompt_note(&self, w: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let assist = &self.console.assist;
        let line = |tone: u32| {
            row()
                .w_full()
                .pl(px(17.))
                .gap(px(6.))
                .text_size(px(12.))
                .line_height(px(18.))
                .text_color(rgb(tone))
        };
        let keys = |hints: &[(&'static str, &'static str)]| {
            row()
                .gap(px(5.))
                .flex_shrink_0()
                .text_size(px(11.))
                .text_color(rgb(FAINT))
                .children(
                    hints
                        .iter()
                        .flat_map(|(key, hint)| [kbd(*key), div().mr(px(4.)).child(*hint)]),
                )
        };
        let (id, body) = match (&assist.draft, &assist.note) {
            (Some(draft), _) => match &draft.state {
                Drafting::Typing => (
                    "prompt-note-typing",
                    line(MUTED)
                        .child(div().flex_1().min_w_0().truncate().child(format!(
                            "Say what the command should do on {}. Nothing runs until you have read it.",
                            self.runner_name(&self.console.device)
                        )))
                        .child(keys(&[("↵", "draft"), ("esc", "back")])),
                ),
                Drafting::Asking(_) => (
                    "prompt-note-asking",
                    line(MUTED)
                        .child(pulse(
                            "prompt-note-pulse",
                            row().child(format!(
                                "Drafting a command for {}…",
                                self.runner_name(&self.console.device)
                            )),
                        ))
                        .child(space())
                        .child(keys(&[("esc", "stop")])),
                ),
                Drafting::Failed(message) => (
                    "prompt-note-failed",
                    line(AMBER)
                        .items_start()
                        .child(
                            glyph("triangle-alert", 13.)
                                .mt(px(2.5))
                                .flex_shrink_0()
                                .text_color(rgb(AMBER)),
                        )
                        .child(div().flex_1().min_w_0().child(message.clone()))
                        .child(keys(&[("↵", "try again"), ("esc", "back")])),
                ),
            },
            (None, Some(note)) => (
                "prompt-note-drafted",
                line(TEXT)
                    .items_start()
                    .child(
                        glyph("sparkles", 13.)
                            .mt(px(2.5))
                            .flex_shrink_0()
                            .text_color(rgb(ACCENT)),
                    )
                    .child(div().flex_1().min_w_0().child(if note.text.is_empty() {
                        "Drafted for you. Read it before you run it.".to_owned()
                    } else {
                        note.text.clone()
                    }))
                    .child(keys(&[("↵", "run"), ("esc", "undo")])),
            ),
            (None, None) => return None,
        };
        let enter = appear(id, 220, w, cx);
        Some(rise(body, enter, 4.).into_any_element())
    }

    /// The popover at the caret: the signature of the command being typed,
    /// what could complete the word, and what the model says the line does.
    pub(super) fn prompt_popover(
        &self,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let assist = &self.console.assist;
        let field = self.fields.script.read(cx);
        let open = self.dock && field.focus_handle(cx).is_focused(w) && assist.showing();
        let spot = open.then(|| field.spot(assist.span.start)).flatten();
        // The dock's own left edge: the prompt's text starts 31 px inside it.
        let edge = field.spot(0).map_or(8., |home| home.left().as_f32() - 25.);
        let shown = reveal("prompt-assist", open, 180, w, cx);
        // While it fades it stays where it stood, whatever the prompt holds now.
        let Some(spot) = spot.or(assist.anchor.get()).filter(|_| shown > 0.001) else {
            assist.anchor.set(None);
            assist.frame.set(Bounds::default());
            return None;
        };
        assist.anchor.set(Some(spot));
        let viewport = w.viewport_size();
        let width = WIDTH.min(viewport.width.as_f32() - 16.);
        let count = assist.items.len();
        let told = assist.told();
        // What is left of the width for the sentence beside its mark.
        let room = width - 49.;
        let told_height = match &told {
            Told::Nothing => 0.,
            Told::Asking => LINE + 8.,
            Told::Known(sentence) => {
                let style = w.text_style();
                let run = TextRun {
                    len: sentence.summary.len(),
                    font: style.font(),
                    color: style.color,
                    background_color: None,
                    underline: None,
                    strikethrough: None,
                };
                let text = SharedString::new(sentence.summary.as_str());
                let line = w.text_system().shape_line(text, px(12.), &[run], None);
                let long = line.width.as_f32();
                // A line that fits is one line; wrapped words stop a little short of the edge.
                let lines = if long <= room {
                    1.
                } else {
                    (long * 1.1 / room).ceil().min(3.)
                };
                lines * LINE + 8.
            }
        };
        let hint_height = glide(
            "prompt-assist-hint",
            if assist.hint.is_some() { HINT } else { 0. },
            160,
            w,
            cx,
        );
        let rows_height = glide(
            "prompt-assist-rows",
            count.min(ROWS) as f32 * ROW,
            160,
            w,
            cx,
        );
        let told_height = glide("prompt-assist-told", told_height, 200, w, cx);
        let pick = glide("prompt-assist-pick", assist.choice as f32 * ROW, 110, w, cx);
        let scrolled = glide("prompt-assist-top", assist.top as f32 * ROW, 140, w, cx);
        // The rows' text starts under the word they would replace.
        let last = (viewport.width.as_f32() - width - 8.).max(8.);
        let left = (spot.left().as_f32() - 37.).clamp(edge.min(last), last);
        let left = glide("prompt-assist-left", left, 140, w, cx);
        let below = (viewport.height - spot.bottom()).as_f32() >= TALLEST + 16.;
        let gap = 6. - (1. - shown) * 6.;
        let (corner, at) = if below {
            (Anchor::TopLeft, point(px(left), spot.bottom() + px(gap)))
        } else {
            (Anchor::BottomLeft, point(px(left), spot.top() - px(gap)))
        };

        let hint = assist.hint.as_ref().map(|hint| {
            let mut signature = row()
                .h(px(20.))
                .flex_shrink_0()
                .font_family(MONO)
                .text_size(px(12.))
                .line_height(px(20.))
                .overflow_hidden();
            for (index, (piece, current)) in hint.pieces.iter().enumerate() {
                let tone = if *current {
                    ACCENT
                } else if index < hint.names {
                    FG
                } else {
                    MUTED
                };
                signature = signature.child(
                    div()
                        .px(px(4.))
                        .flex_shrink_0()
                        .rounded(px(5.))
                        .text_color(rgb(tone))
                        .when(*current, |el| {
                            el.bg(rgba(0xffe60024)).font_weight(FontWeight::SEMIBOLD)
                        })
                        .when(index < hint.names, |el| {
                            el.font_weight(FontWeight::SEMIBOLD)
                        })
                        .child(*piece),
                );
            }
            col()
                .h(px(HINT))
                .flex_shrink_0()
                .px(px(5.))
                .pt(px(5.))
                .child(signature)
                .child(
                    dim(hint.about)
                        .px(px(4.))
                        .text_size(px(11.5))
                        .line_height(px(16.))
                        .truncate(),
                )
        });
        let mut rows = div()
            .absolute()
            .left_0()
            .right_0()
            .top(px(-scrolled))
            .child(
                picked(div())
                    .absolute()
                    .left_0()
                    .right_0()
                    .top(px(pick))
                    .h(px(ROW))
                    .rounded(px(9.))
                    .border_1(),
            );
        for (index, item) in assist.items.iter().enumerate() {
            let selected = index == assist.choice;
            rows = rows.child(
                row()
                    .id(("assist-row", index))
                    .role(Role::MenuItem)
                    .aria_label(item.label.clone())
                    .aria_selected(selected)
                    .hover(|style| style.bg(rgba(TINT)))
                    .on_click(cx.listener(move |this, _, w, cx| {
                        let assist = &mut this.console.assist;
                        if index < assist.items.len() {
                            assist.choice = index;
                            this.accept(w, cx)
                        }
                    }))
                    .test_support()
                    .h(px(ROW))
                    .w_full()
                    .px(px(9.))
                    .gap(px(9.))
                    .rounded(px(9.))
                    .cursor_pointer()
                    .child(
                        glyph(icon(item.kind), 13.)
                            .flex_shrink_0()
                            .text_color(rgb(if selected { ACCENT } else { MUTED })),
                    )
                    .child(
                        div()
                            .flex_shrink_0()
                            .max_w(relative(0.68))
                            .truncate()
                            .font_family(MONO)
                            .text_size(px(12.5))
                            .text_color(rgb(FG))
                            .child(item.label.clone()),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(px(11.5))
                            .text_color(rgb(FAINT))
                            .child(item.detail.clone()),
                    ),
            );
        }
        let list = div()
            .id("assist-rows")
            .relative()
            .w_full()
            .h(px(rows_height))
            .flex_shrink_0()
            .overflow_hidden()
            .on_scroll(cx.listener(|this, wheel: &ScrollEvent, _, cx| {
                let assist = &mut this.console.assist;
                let last = assist.items.len().saturating_sub(ROWS);
                assist.wheel -= wheel.delta.pixel_delta(px(ROW)).y.as_f32();
                let rows = (assist.wheel / ROW).trunc();
                assist.wheel -= rows * ROW;
                assist.top = (assist.top as f32 + rows).clamp(0., last as f32) as usize;
                cx.stop_propagation();
                cx.notify()
            }))
            .child(rows);
        let said = match told {
            Told::Nothing => None,
            Told::Asking => {
                let bar = |width: f32| {
                    div()
                        .h(px(7.))
                        .w(px(width))
                        .rounded_full()
                        .bg(rgba(TINT_STRONG))
                };
                let waiting = row()
                    .h(px(LINE))
                    .gap(px(7.))
                    .child(glyph("sparkles", 12.).text_color(rgb(FAINT)))
                    .child(bar(150.))
                    .child(bar(70.));
                Some(pulse("prompt-assist-asking", waiting).into_any_element())
            }
            Told::Known(sentence) => {
                let (mark, tone) = if sentence.destructive {
                    ("triangle-alert", AMBER)
                } else {
                    ("sparkles", ACCENT)
                };
                Some(
                    row()
                        .items_start()
                        .gap(px(7.))
                        .child(
                            glyph(mark, 12.)
                                .mt(px(2.5))
                                .flex_shrink_0()
                                .text_color(rgb(tone)),
                        )
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_size(px(12.))
                                .line_height(px(LINE))
                                .text_color(rgb(if sentence.destructive { AMBER } else { TEXT }))
                                .child(sentence.summary.clone()),
                        )
                        .into_any_element(),
                )
            }
        };
        let mut hints = Vec::new();
        if count > 0 {
            hints.extend([("tab", "accept"), ("↑↓", "move")]);
        }
        hints.push(("esc", "close"));
        let keys = row()
            .h(px(26.))
            .px(px(9.))
            .gap(px(5.))
            .flex_shrink_0()
            .text_size(px(11.))
            .text_color(rgb(FAINT))
            .children(
                hints
                    .into_iter()
                    .flat_map(|(key, hint)| [kbd(key), div().mr(px(6.)).child(hint)]),
            )
            // More rows than fit: where the highlighted one is among them.
            .when(count > ROWS, |el| {
                el.child(
                    div()
                        .font_family(MONO)
                        .text_size(px(10.5))
                        .child(format!("{} / {count}", assist.choice + 1)),
                )
            })
            .child(space())
            .child(kbd(draft_keys()))
            .child("draft a command");
        let frame = assist.frame.clone();
        let body = glass()
            .id("prompt-assist")
            .occlude()
            .w(px(width))
            .p(px(5.))
            .gap(px(0.))
            .rounded(px(16.))
            .opacity(shown)
            // A press here is on a suggestion, never on what lies under it,
            // and must not take the caret out of the prompt.
            .on_mouse_down(MouseButton::Left, |_, window, cx| {
                window.prevent_default();
                cx.stop_propagation()
            })
            .child(
                div()
                    .h(px(hint_height))
                    .flex_shrink_0()
                    .overflow_hidden()
                    .children(hint),
            )
            .child(list)
            .child(
                div()
                    .h(px(told_height))
                    .flex_shrink_0()
                    .overflow_hidden()
                    .px(px(9.))
                    .child(div().pt(px(5.)).children(said)),
            )
            .child(keys)
            .child(
                canvas(move |bounds, _, _| frame.set(bounds), |_, _, _, _| {})
                    .absolute()
                    .size_full(),
            );
        // The editor lays its text out after this is built: when the word
        // turns out to stand elsewhere, the next frame puts the popover there.
        let (script, word) = (self.fields.script.clone(), assist.span.start);
        let follow = canvas(
            move |_, window, cx| {
                if open && script.read(cx).spot(word) != Some(spot) {
                    window.request_animation_frame()
                }
            },
            |_, _, _, _| {},
        )
        .absolute()
        .size_0();
        let popover = anchored()
            .anchor(corner)
            .position(at)
            .snap_to_window_with_margin(px(8.))
            .child(body);
        Some(
            div()
                .absolute()
                .child(deferred(popover).with_priority(1))
                .child(follow)
                .into_any_element(),
        )
    }
}
