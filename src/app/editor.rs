//! The composer's message editor: a multi-line text box that shows Markdown dressed while it is
//! typed, carries atomic spans (mention chips, pasted pictures) and draws its own gliding caret.
//!
//! It is self-contained on purpose: only the toolkit and `std`, so it builds outside the app.
//! The text is laid out one logical line at a time (a shaped line has a single font size, and
//! headings, code and body differ in size), and each shaped line is cached until its content,
//! context or width changes, so typing reshapes only the line under the caret.

use gpui::{
    App, AvailableSpace, Bounds, BoxShadow, ClipboardItem, ContentMask, Context, Corners,
    CursorStyle, DispatchPhase, Edges, Element, ElementId, ElementInputHandler, Entity,
    EntityInputHandler, EventEmitter, FocusHandle, Focusable, Font, FontStyle, FontWeight,
    GlobalElementId, HighlightStyle, Hitbox, HitboxBehavior, Hsla, InspectorElementId,
    InteractiveElement, IntoElement, LayoutId, MouseButton, MouseDownEvent, MouseMoveEvent,
    MouseUpEvent, ParentElement, Pixels, Point, Render, Role, ScrollEvent, ShapedLine,
    SharedString, Size, StatefulInteractiveElement, StrikethroughStyle, Style, Styled,
    Subscription, Task, TextAlign, TextRun, UTF16Selection, UnderlineStyle, Window, WrappedLine,
    base::{
        TestSupportExt as _,
        actions::{SelectDown, SelectLeft, SelectRight, SelectUp},
        input::{
            Backspace, Copy, Cut, Delete, DeleteToBeginningOfLine, DeleteToEndOfLine,
            DeleteToNextWordEnd, DeleteToPreviousWordStart, Enter, Escape, Indent, IndentInline,
            MoveDown, MoveEnd, MoveHome, MoveLeft, MovePageDown, MovePageUp, MoveRight, MoveToEnd,
            MoveToEndOfLine, MoveToNextWord, MoveToPreviousWord, MoveToStart, MoveToStartOfLine,
            MoveUp, Outdent, OutdentInline, Paste, Redo, SelectAll, SelectToEnd, SelectToEndOfLine,
            SelectToNextWordEnd, SelectToPreviousWordStart, SelectToStart, SelectToStartOfLine,
            ShowCharacterPalette, Undo,
        },
    },
    component::ActiveTheme as _,
    div, fill, font, point, px, quad, relative, rgba, size,
};
use std::{
    borrow::Cow,
    collections::{VecDeque, hash_map::DefaultHasher},
    hash::{Hash, Hasher},
    mem,
    ops::Range,
    panic,
    rc::Rc,
    sync::Arc,
    time::{Duration, Instant},
};

// The palette is the web app's, as `0xRRGGBBAA`.
const BODY: u32 = 0xeef0f6ff;
const DIMMED: u32 = 0x636a7dff;
const PLACEHOLDER: u32 = 0x737b90ff;
const YELLOW: u32 = 0xffe600ff;
const CYAN: u32 = 0x00e5ffff;
const SELECTION: u32 = 0xffe6004d;
const QUOTE_TEXT: u32 = 0xc3c8d6ff;
const QUOTE_BAR: u32 = 0x00e5ffbf;
const CODE_BG: u32 = 0x00000059;
const HAIRLINE: u32 = 0xffffff17;
const INLINE_CODE_BG: u32 = 0xffffff12;
const CHIP_BG: u32 = 0x00e5ff24;
const TAG_BG: u32 = 0x0a0c12c7;

/// The stock input's key context: its bindings carry every platform's editing shortcuts.
const KEY_CONTEXT: &str = "Input";

const BODY_SIZE: f32 = 15.5;
const HEADING_SIZES: [f32; 3] = [21., 18., 16.5];
const CODE_SIZE: f32 = 13.;
const QUOTE_INDENT: f32 = 12.;
const CODE_PAD: f32 = 12.;
const PICTURE_GAP: f32 = 8.;
const PICTURE_PAD: f32 = 4.;
const PICTURE_MAX_HEIGHT: f32 = 220.;
/// Room kept between the caret's row and the edge of the view when scrolling to it.
const REVEAL_MARGIN: f32 = 6.;

const GLIDE_SECS: f32 = 0.12;
const GROW_SECS: f32 = 0.2;
const BLINK_REST: f32 = 0.6;
const BLINK_CYCLE: f32 = 1.15;
const BLINK_LOW: f32 = 0.12;
const COALESCE: Duration = Duration::from_secs(1);
const UNDO_LIMIT: usize = 400;

fn color(hex: u32) -> Hsla {
    rgba(hex).into()
}

// ---------------------------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditorEvent {
    Change,
    /// Enter without Shift, after `intercept` declined it.
    Submit,
    Focus,
    Blur,
}

#[derive(Clone)]
pub enum AtomKind {
    /// An inline pill in the text flow (mentions).
    Chip {
        icon: &'static str,
        note: SharedString,
    },
    /// A picture, shown as a block on its own row.
    Image {
        source: Arc<gpui::Image>,
        width: u32,
        height: u32,
    },
}

#[derive(Clone)]
pub struct Atom {
    pub id: SharedString,
    pub label: SharedString,
    pub range: Range<usize>,
    pub kind: AtomKind,
}

#[derive(Clone, Default)]
pub struct Document {
    pub text: String,
    pub atoms: Vec<Atom>,
}

type Intercept = Rc<dyn Fn(&str, &mut Window, &mut App) -> bool>;
type PasteHook = Rc<dyn Fn(&ClipboardItem, &mut Window, &mut App) -> bool>;
type AtomClick = Rc<dyn Fn(&Atom, &mut Window, &mut App)>;
/// Colours for stretches of the whole text, in order and without overlap.
type Highlighter = Rc<dyn Fn(&str) -> Vec<(Range<usize>, HighlightStyle)>>;

// ---------------------------------------------------------------------------------------------
// Markdown: what a line is, and how its characters are dressed
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Block {
    Paragraph,
    Heading(u8),
    List,
    Rule,
    /// An opening or closing ``` line.
    Fence,
    /// A line between two fences.
    Code,
}

/// The structure of one line. All ranges are byte offsets into the line.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct LineClass {
    block: Block,
    /// Quote depth, at most 4.
    quote: u8,
    /// End of the `> > ` prefix.
    quote_end: usize,
    /// The heading's `## ` or the list's bullet or number.
    mark: Range<usize>,
    /// A list item's `[ ]` or `[x]`.
    task: Range<usize>,
    /// Where inline text starts.
    content: usize,
}

impl LineClass {
    fn plain(block: Block) -> Self {
        Self {
            block,
            quote: 0,
            quote_end: 0,
            mark: 0..0,
            task: 0..0,
            content: 0,
        }
    }
}

/// Classifies `line`, given whether it starts inside a fenced block; also returns whether the
/// next line does.
fn classify(line: &str, in_code: bool) -> (LineClass, bool) {
    let trimmed = line.trim_start();
    let fence = trimmed.starts_with("```");
    if in_code {
        // Only a bare fence closes: "```rust" inside a block is code.
        return if fence && trimmed.trim_end().bytes().all(|b| b == b'`') {
            (LineClass::plain(Block::Fence), false)
        } else {
            (LineClass::plain(Block::Code), true)
        };
    }
    if fence && line.len() - trimmed.len() <= 3 {
        return (LineClass::plain(Block::Fence), true);
    }

    let bytes = line.as_bytes();
    let mut class = LineClass::plain(Block::Paragraph);
    let mut at = 0;
    while class.quote < 4 {
        let mut mark = at;
        while mark < bytes.len() && bytes[mark] == b' ' && mark - at < 3 {
            mark += 1;
        }
        if bytes.get(mark) != Some(&b'>') {
            break;
        }
        class.quote += 1;
        at = mark + 1;
        if bytes.get(at) == Some(&b' ') {
            at += 1;
        }
    }
    class.quote_end = at;
    class.content = at;
    let rest = &line[at..];

    let hashes = rest.bytes().take_while(|b| *b == b'#').count();
    if (1..=3).contains(&hashes)
        && rest.as_bytes().get(hashes) == Some(&b' ')
        && !rest[hashes + 1..].trim().is_empty()
    {
        class.block = Block::Heading(hashes as u8);
        class.mark = at..at + hashes + 1;
        class.content = at + hashes + 1;
        return (class, false);
    }

    let rule = rest.trim();
    if let Some(first) = rule.bytes().next()
        && matches!(first, b'-' | b'*' | b'_')
        && rule.bytes().all(|b| b == first || b == b' ')
        && rule.bytes().filter(|b| *b == first).count() >= 3
    {
        class.block = Block::Rule;
        return (class, false);
    }

    let indent = rest.bytes().take_while(|b| *b == b' ').count();
    let item = &rest.as_bytes()[indent..];
    let bullet = match item.first() {
        Some(b'-' | b'*' | b'+') => 1,
        Some(b'0'..=b'9') => {
            let digits = item.iter().take_while(|b| b.is_ascii_digit()).count();
            if digits <= 9 && matches!(item.get(digits), Some(b'.' | b')')) {
                digits + 1
            } else {
                0
            }
        }
        _ => 0,
    };
    if bullet > 0 && item.get(bullet) == Some(&b' ') {
        let mark = at + indent;
        class.block = Block::List;
        class.mark = mark..mark + bullet;
        class.content = mark + bullet + 1;
        let after = &line.as_bytes()[class.content..];
        if after.len() >= 3
            && after[0] == b'['
            && matches!(after[1], b' ' | b'x' | b'X')
            && after[2] == b']'
            && matches!(after.get(3), None | Some(b' '))
        {
            class.task = class.content..class.content + 3;
            class.content = (class.content + 4).min(line.len());
        }
    }
    (class, false)
}

// How one byte of a line is drawn. Inline styles nest, so they are flags.
const BOLD: u8 = 1;
const ITALIC: u8 = 1 << 1;
const STRIKE: u8 = 1 << 2;
const CODE: u8 = 1 << 3;
const LINK: u8 = 1 << 4;
/// A marker character: still shown, but dimmed.
const DIM: u8 = 1 << 5;
/// A list bullet, number or task box.
const MARK: u8 = 1 << 6;
/// Text an input method is still composing.
const COMPOSING: u8 = 1 << 7;

/// Dresses the inline Markdown of `line[from..]` into `flags`, one entry per byte. `opaque`
/// holds the atoms' ranges: their literal text is never read as Markdown.
fn dress_inline(line: &str, from: usize, opaque: &[Range<usize>], flags: &mut [u8]) {
    Inline {
        text: line.as_bytes(),
        opaque,
        flags,
    }
    .run(from, line.len(), 0);
}

struct Inline<'a> {
    text: &'a [u8],
    opaque: &'a [Range<usize>],
    flags: &'a mut [u8],
}

impl Inline<'_> {
    fn fill(&mut self, range: Range<usize>, style: u8) {
        self.flags[range].fill(style);
    }

    fn opaque_end(&self, at: usize) -> Option<usize> {
        self.opaque
            .iter()
            .find(|range| range.start <= at && at < range.end)
            .map(|range| range.end)
    }

    fn run_len(&self, at: usize, end: usize, byte: u8) -> usize {
        self.text[at..end]
            .iter()
            .take_while(|b| **b == byte)
            .count()
    }

    fn char_len(&self, at: usize, end: usize) -> usize {
        let mut len = 1;
        while at + len < end && self.text[at + len] & 0xc0 == 0x80 {
            len += 1;
        }
        len
    }

    fn run(&mut self, mut at: usize, end: usize, base: u8) {
        while at < end {
            if let Some(skip) = self.opaque_end(at) {
                let skip = skip.min(end);
                self.fill(at..skip, base);
                at = skip;
                continue;
            }
            let byte = self.text[at];
            match byte {
                b'\\' if at + 1 < end && self.text[at + 1].is_ascii_punctuation() => {
                    self.flags[at] = base | DIM;
                    self.flags[at + 1] = base;
                    at += 2;
                }
                b'`' => {
                    let ticks = self.run_len(at, end, b'`');
                    if let Some(close) = self.find_ticks(at + ticks, end, ticks) {
                        self.fill(at..at + ticks, base | CODE | DIM);
                        self.fill(at + ticks..close, base | CODE);
                        self.fill(close..close + ticks, base | CODE | DIM);
                        at = close + ticks;
                    } else {
                        self.fill(at..at + ticks, base);
                        at += ticks;
                    }
                }
                b'*' | b'_' | b'~' => {
                    let run = self.run_len(at, end, byte);
                    let (width, style) = match (byte, run) {
                        (b'~', 1) => (0, 0),
                        (b'~', _) => (2, STRIKE),
                        (_, 1) => (1, ITALIC),
                        _ => (2, BOLD),
                    };
                    let close = (width > 0 && self.opens(at, width, end))
                        .then(|| self.find_closer(at + width, end, byte, width))
                        .flatten();
                    if let Some(close) = close {
                        self.fill(at..at + width, base | DIM);
                        self.run(at + width, close, base | style);
                        self.fill(close..close + width, base | DIM);
                        at = close + width;
                    } else {
                        self.flags[at] = base;
                        at += 1;
                    }
                }
                b'[' => {
                    if let Some((label_end, url_end)) = self.find_link(at, end) {
                        self.flags[at] = base | DIM;
                        self.run(at + 1, label_end, base | LINK);
                        self.fill(label_end..url_end + 1, base | DIM);
                        at = url_end + 1;
                    } else {
                        self.flags[at] = base;
                        at += 1;
                    }
                }
                b'h' if self.url_starts(at, end) => {
                    let url_end = self.url_end(at, end);
                    self.fill(at..url_end, base | LINK);
                    at = url_end;
                }
                _ => {
                    let len = self.char_len(at, end);
                    self.fill(at..at + len, base);
                    at += len;
                }
            }
        }
    }

    /// Whether the delimiter at `at` can start a span: text must follow it, and an underscore
    /// inside a word (`snake_case`) is just an underscore.
    fn opens(&self, at: usize, width: usize, end: usize) -> bool {
        let after = at + width;
        if after >= end || self.text[after].is_ascii_whitespace() {
            return false;
        }
        self.text[at] != b'_' || at == 0 || !self.text[at - 1].is_ascii_alphanumeric()
    }

    /// The start of the delimiter closing a span that opened before `from`.
    fn find_closer(&self, from: usize, end: usize, byte: u8, width: usize) -> Option<usize> {
        let mut at = from;
        while at < end {
            if let Some(skip) = self.opaque_end(at) {
                at = skip;
                continue;
            }
            let here = self.text[at];
            if here == b'\\' {
                at += 2;
            } else if here == b'`' {
                let ticks = self.run_len(at, end, b'`');
                at = match self.find_ticks(at + ticks, end, ticks) {
                    Some(close) => close + ticks,
                    None => at + ticks,
                };
            } else if here == byte {
                let run = self.run_len(at, end, byte);
                // A longer run closes with its last characters ("***x***"), and a pair inside
                // an italic span belongs to a nested bold one.
                let fits = if width == 1 {
                    run % 2 == 1
                } else {
                    run >= width
                };
                let close = at + run - width;
                let word_after = close + width < self.text.len()
                    && self.text[close + width].is_ascii_alphanumeric();
                if fits
                    && at > from
                    && !self.text[at - 1].is_ascii_whitespace()
                    && !(byte == b'_' && word_after)
                {
                    return Some(close);
                }
                at += run;
            } else {
                at += 1;
            }
        }
        None
    }

    fn find_ticks(&self, from: usize, end: usize, ticks: usize) -> Option<usize> {
        let mut at = from;
        while at < end {
            if self.text[at] == b'`' {
                let run = self.run_len(at, end, b'`');
                if run == ticks {
                    return Some(at);
                }
                at += run;
            } else {
                at += 1;
            }
        }
        None
    }

    /// For `[label](url)` starting at `at`: the positions of `]` and of the closing `)`.
    fn find_link(&self, at: usize, end: usize) -> Option<(usize, usize)> {
        let mut depth = 0;
        let mut label_end = at + 1;
        loop {
            if label_end >= end {
                return None;
            }
            if let Some(skip) = self.opaque_end(label_end) {
                label_end = skip;
                continue;
            }
            match self.text[label_end] {
                b'\\' => label_end += 1,
                b'[' => depth += 1,
                b']' if depth == 0 => break,
                b']' => depth -= 1,
                _ => {}
            }
            label_end += 1;
        }
        if label_end == at + 1 || self.text.get(label_end + 1) != Some(&b'(') {
            return None;
        }
        let url = label_end + 2;
        let len = self.text[url..end]
            .iter()
            .position(|b| *b == b')' || b.is_ascii_whitespace())?;
        (len > 0 && self.text[url + len] == b')').then_some((label_end, url + len))
    }

    fn url_starts(&self, at: usize, end: usize) -> bool {
        let rest = &self.text[at..end];
        (rest.starts_with(b"https://") && rest.len() > 8
            || rest.starts_with(b"http://") && rest.len() > 7)
            && (at == 0 || !self.text[at - 1].is_ascii_alphanumeric())
    }

    fn url_end(&self, at: usize, end: usize) -> usize {
        let mut url_end = at;
        while url_end < end
            && !self.text[url_end].is_ascii_whitespace()
            && !matches!(self.text[url_end], b'<' | b'>' | b'"')
            && self.opaque_end(url_end).is_none()
        {
            url_end += 1;
        }
        // Punctuation that ends the sentence is not part of the address.
        while url_end > at {
            let last = self.text[url_end - 1];
            let unbalanced = last == b')' && !self.text[at..url_end - 1].contains(&b'(');
            if matches!(
                last,
                b'.' | b',' | b';' | b':' | b'!' | b'?' | b'\'' | b'*' | b'_' | b'~' | b']'
            ) || unbalanced
            {
                url_end -= 1;
            } else {
                break;
            }
        }
        url_end
    }
}

// ---------------------------------------------------------------------------------------------
// The buffer: text, atoms, selection and history, with no toolkit in it
// ---------------------------------------------------------------------------------------------

/// Joins a base character with what attaches to it, so the caret never lands inside an accented
/// letter, a flag or a joined emoji. A full segmenter is not among the dependencies.
fn extends_cluster(c: char) -> bool {
    matches!(
        c as u32,
        0x300..=0x36f
            | 0x1ab0..=0x1aff
            | 0x1dc0..=0x1dff
            | 0x20d0..=0x20ff
            | 0xfe00..=0xfe0f
            | 0xfe20..=0xfe2f
            | 0x1f3fb..=0x1f3ff
            | 0xe0020..=0xe007f
            | 0x200d
    )
}

fn is_regional(c: char) -> bool {
    matches!(c as u32, 0x1f1e6..=0x1f1ff)
}

fn next_cluster(text: &str, at: usize) -> usize {
    let mut chars = text[at..].chars();
    let Some(first) = chars.next() else {
        return text.len();
    };
    let mut end = at + first.len_utf8();
    let mut previous = first;
    let mut flag_half = is_regional(first);
    for c in chars {
        let joins = extends_cluster(c) || previous == '\u{200d}' || (flag_half && is_regional(c));
        if !joins {
            break;
        }
        flag_half = false;
        end += c.len_utf8();
        previous = c;
    }
    end
}

fn previous_cluster(text: &str, at: usize) -> usize {
    let step_back = |at: usize| text[..at].chars().next_back().map(|c| at - c.len_utf8());
    let Some(mut start) = step_back(at) else {
        return 0;
    };
    // A cluster is short; the bound keeps a run of joiners from making this quadratic.
    for _ in 0..16 {
        match step_back(start) {
            Some(before) if next_cluster(text, before) >= at => start = before,
            _ => break,
        }
    }
    start
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CharClass {
    Space,
    Word,
    Punctuation,
}

fn char_class(c: char) -> CharClass {
    if c.is_whitespace() {
        CharClass::Space
    } else if c.is_alphanumeric() || c == '_' {
        CharClass::Word
    } else {
        CharClass::Punctuation
    }
}

fn is_image(atom: &Atom) -> bool {
    matches!(atom.kind, AtomKind::Image { .. })
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum EditKind {
    Typing,
    /// An input method replacing its own preedit.
    Compose,
    Erase,
    Other,
}

struct NewAtom {
    id: SharedString,
    label: SharedString,
    kind: AtomKind,
}

/// One undo step: `removed` was replaced by `inserted` at `at`. The atoms are kept whole on
/// both sides, which is what keeps their ranges right however the step was coalesced.
struct Step {
    at: usize,
    removed: String,
    inserted: String,
    atoms_before: Vec<Atom>,
    atoms_after: Vec<Atom>,
    selection_before: (usize, usize),
    selection_after: (usize, usize),
    kind: EditKind,
    time: Instant,
}

#[derive(Default)]
struct Buffer {
    text: String,
    /// Sorted by position, never overlapping, never empty.
    atoms: Vec<Atom>,
    anchor: usize,
    head: usize,
    undo: VecDeque<Step>,
    redo: Vec<Step>,
}

impl Buffer {
    fn atom_starting(&self, at: usize) -> Option<&Atom> {
        let index = self.atoms.partition_point(|atom| atom.range.start < at);
        self.atoms.get(index).filter(|atom| atom.range.start == at)
    }

    fn atom_ending(&self, at: usize) -> Option<&Atom> {
        let index = self.atoms.partition_point(|atom| atom.range.end < at);
        self.atoms.get(index).filter(|atom| atom.range.end == at)
    }

    /// The atom `at` is strictly inside of.
    fn atom_around(&self, at: usize) -> Option<&Atom> {
        let index = self.atoms.partition_point(|atom| atom.range.end <= at);
        self.atoms.get(index).filter(|atom| atom.range.start < at)
    }

    /// Moves `at` to a position the caret may take: a character boundary outside every atom.
    fn fix(&self, at: usize, forward: bool) -> usize {
        let mut at = at.min(self.text.len());
        if let Some(atom) = self.atom_around(at) {
            return if forward {
                atom.range.end
            } else {
                atom.range.start
            };
        }
        while !self.text.is_char_boundary(at) {
            at = if forward { at + 1 } else { at - 1 };
        }
        at
    }

    fn cover(&self, range: Range<usize>) -> Range<usize> {
        let start = self.fix(range.start.min(range.end), false);
        start..self.fix(range.end.max(range.start), true).max(start)
    }

    fn selection(&self) -> Range<usize> {
        self.anchor.min(self.head)..self.anchor.max(self.head)
    }

    fn left(&self, at: usize) -> usize {
        match self.atom_ending(at) {
            Some(atom) => atom.range.start,
            None => previous_cluster(&self.text, at),
        }
    }

    fn right(&self, at: usize) -> usize {
        match self.atom_starting(at) {
            Some(atom) => atom.range.end,
            None => next_cluster(&self.text, at),
        }
    }

    fn char_before(&self, at: usize) -> Option<char> {
        self.text[..at].chars().next_back()
    }

    fn char_after(&self, at: usize) -> Option<char> {
        self.text[at..].chars().next()
    }

    fn word_left(&self, mut at: usize) -> usize {
        while self.atom_ending(at).is_none()
            && let Some(c) = self.char_before(at).filter(|c| c.is_whitespace())
        {
            at -= c.len_utf8();
        }
        if let Some(atom) = self.atom_ending(at) {
            return atom.range.start;
        }
        let Some(class) = self.char_before(at).map(char_class) else {
            return at;
        };
        while self.atom_ending(at).is_none()
            && let Some(c) = self.char_before(at).filter(|c| char_class(*c) == class)
        {
            at -= c.len_utf8();
        }
        at
    }

    fn word_right(&self, mut at: usize) -> usize {
        while self.atom_starting(at).is_none()
            && let Some(c) = self.char_after(at).filter(|c| c.is_whitespace())
        {
            at += c.len_utf8();
        }
        if let Some(atom) = self.atom_starting(at) {
            return atom.range.end;
        }
        let Some(class) = self.char_after(at).map(char_class) else {
            return at;
        };
        while self.atom_starting(at).is_none()
            && let Some(c) = self.char_after(at).filter(|c| char_class(*c) == class)
        {
            at += c.len_utf8();
        }
        at
    }

    /// What a double click at `at` selects.
    fn word_at(&self, at: usize) -> Range<usize> {
        if let Some(atom) = self.atom_starting(at).or(self.atom_around(at)) {
            return atom.range.clone();
        }
        let in_line = |c: &char| *c != '\n';
        let Some(class) = self
            .char_after(at)
            .filter(in_line)
            .or(self.char_before(at).filter(in_line))
            .map(char_class)
        else {
            return at..at;
        };
        let same = |c: &char| *c != '\n' && char_class(*c) == class;
        let (mut start, mut end) = (at, at);
        while self.atom_ending(start).is_none()
            && let Some(c) = self.char_before(start).filter(same)
        {
            start -= c.len_utf8();
        }
        while self.atom_starting(end).is_none()
            && let Some(c) = self.char_after(end).filter(same)
        {
            end += c.len_utf8();
        }
        start..end
    }

    fn line_at(&self, at: usize) -> Range<usize> {
        let start = self.text[..at].rfind('\n').map_or(0, |index| index + 1);
        let end = self.text[at..]
            .find('\n')
            .map_or(self.text.len(), |index| at + index);
        start..end
    }

    fn breaks_before(&self, at: usize) -> bool {
        at == 0 || self.text.as_bytes()[at - 1] == b'\n'
    }

    fn breaks_after(&self, at: usize) -> bool {
        at == self.text.len() || self.text.as_bytes()[at] == b'\n'
    }

    /// Replaces `range` with `text` (which becomes an atom when `atom` is given), leaves the
    /// caret after it and records the step. Returns whether the text changed.
    ///
    /// A picture owns its row: line breaks are added around the edit where it would otherwise
    /// put text and a picture on one line.
    fn edit(
        &mut self,
        range: Range<usize>,
        text: &str,
        atom: Option<NewAtom>,
        kind: EditKind,
        now: Instant,
    ) -> bool {
        let range = self.cover(range);
        let picture_before = self.atom_ending(range.start).is_some_and(is_image);
        let picture_after = self.atom_starting(range.end).is_some_and(is_image);
        let (break_before, break_after) = (
            self.breaks_before(range.start),
            self.breaks_after(range.end),
        );
        let (lead, trail) = if atom.as_ref().is_some_and(|atom| is_image_kind(&atom.kind)) {
            (
                !(break_before || picture_before),
                !(break_after || picture_after),
            )
        } else if !text.is_empty() {
            (
                picture_before && !text.starts_with('\n'),
                picture_after && !text.ends_with('\n'),
            )
        } else {
            // A deletion must not pull text onto a picture's row either.
            let joins = picture_before && !(break_after || picture_after)
                || picture_after && !(break_before || picture_before);
            (false, joins)
        };

        let mut inserted = String::with_capacity(text.len() + 2);
        if lead {
            inserted.push('\n');
        }
        inserted.push_str(text);
        if trail {
            inserted.push('\n');
        }
        let atom = atom.filter(|_| !text.is_empty());
        let caret = range.start + lead as usize + text.len();
        if atom.is_none() && self.text[range.clone()] == inserted {
            self.anchor = caret;
            self.head = caret;
            return false;
        }

        let selection_before = (self.anchor, self.head);
        let merge = self.merge_kind(&range, &inserted, atom.is_some(), kind, now);
        let atoms_before = if merge.is_none() {
            self.atoms.clone()
        } else {
            Vec::new()
        };
        let removed = self.text[range.clone()].to_string();
        self.text.replace_range(range.clone(), &inserted);
        self.atoms
            .retain(|atom| atom.range.end <= range.start || atom.range.start >= range.end);
        let grown = inserted.len();
        for atom in &mut self.atoms {
            if atom.range.start >= range.end {
                atom.range.start = atom.range.start - range.len() + grown;
                atom.range.end = atom.range.end - range.len() + grown;
            }
        }
        if let Some(atom) = atom {
            let start = range.start + lead as usize;
            let index = self.atoms.partition_point(|atom| atom.range.end <= start);
            self.atoms.insert(
                index,
                Atom {
                    id: atom.id,
                    label: atom.label,
                    range: start..start + text.len(),
                    kind: atom.kind,
                },
            );
        }
        self.anchor = caret;
        self.head = caret;

        let last = self.undo.back_mut().filter(|_| merge.is_some());
        match (merge, last) {
            (Some(merge), Some(last)) => {
                match merge {
                    Merge::Append => last.inserted.push_str(&inserted),
                    Merge::Within => {
                        let start = range.start - last.at;
                        last.inserted
                            .replace_range(start..start + range.len(), &inserted);
                    }
                    Merge::EraseBack => {
                        last.removed.insert_str(0, &removed);
                        last.at = range.start;
                    }
                    Merge::EraseForward => last.removed.push_str(&removed),
                }
                last.atoms_after = self.atoms.clone();
                last.selection_after = (caret, caret);
                last.time = now;
            }
            _ => {
                self.undo.push_back(Step {
                    at: range.start,
                    removed,
                    inserted,
                    atoms_before,
                    atoms_after: self.atoms.clone(),
                    selection_before,
                    selection_after: (caret, caret),
                    kind,
                    time: now,
                });
                if self.undo.len() > UNDO_LIMIT {
                    self.undo.pop_front();
                }
            }
        }
        self.redo.clear();
        true
    }

    /// Whether an edit continues the last step instead of starting one: typing on, an input
    /// method rewriting its preedit, or a run of Backspace or Delete.
    fn merge_kind(
        &self,
        range: &Range<usize>,
        inserted: &str,
        atom: bool,
        kind: EditKind,
        now: Instant,
    ) -> Option<Merge> {
        let last = self.undo.back()?;
        if atom || last.kind != kind {
            return None;
        }
        let last_end = last.at + last.inserted.len();
        let recent = now.saturating_duration_since(last.time) <= COALESCE;
        match kind {
            EditKind::Typing
                if recent
                    && range.is_empty()
                    && range.start == last_end
                    && !inserted.contains('\n') =>
            {
                Some(Merge::Append)
            }
            EditKind::Compose if range.start >= last.at && range.end <= last_end => {
                Some(Merge::Within)
            }
            EditKind::Erase if recent && inserted.is_empty() && last.inserted.is_empty() => {
                if range.end == last.at {
                    Some(Merge::EraseBack)
                } else if range.start == last.at {
                    Some(Merge::EraseForward)
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    /// Ends the current run of typing: the next edit starts its own undo step.
    fn seal(&mut self) {
        let Some(last) = self.undo.back_mut() else {
            return;
        };
        last.kind = EditKind::Other;
        // A composition that was cancelled leaves a step that changed nothing.
        let before = last.atoms_before.iter().map(|atom| &atom.id);
        if last.removed == last.inserted && before.eq(last.atoms_after.iter().map(|atom| &atom.id))
        {
            self.undo.pop_back();
        }
    }

    fn undo(&mut self) -> bool {
        let Some(mut step) = self.undo.pop_back() else {
            return false;
        };
        step.kind = EditKind::Other;
        self.text
            .replace_range(step.at..step.at + step.inserted.len(), &step.removed);
        self.atoms.clone_from(&step.atoms_before);
        (self.anchor, self.head) = step.selection_before;
        self.redo.push(step);
        true
    }

    fn redo(&mut self) -> bool {
        let Some(step) = self.redo.pop() else {
            return false;
        };
        self.text
            .replace_range(step.at..step.at + step.removed.len(), &step.inserted);
        self.atoms.clone_from(&step.atoms_after);
        (self.anchor, self.head) = step.selection_after;
        self.undo.push_back(step);
        true
    }

    fn erase_back(&mut self, now: Instant) -> bool {
        let range = match self.selection() {
            range if range.is_empty() => self.left(self.head)..self.head,
            range => range,
        };
        self.edit(range, "", None, EditKind::Erase, now)
    }

    fn erase_forward(&mut self, now: Instant) -> bool {
        let mut range = self.selection();
        if range.is_empty() {
            range.end = self.right(self.head);
            // At the end of a line of text above a picture, the break cannot go (the picture
            // keeps its row), so Delete takes the picture with it.
            if self.text.as_bytes().get(self.head) == Some(&b'\n')
                && !self.breaks_before(self.head)
                && !self.atom_ending(self.head).is_some_and(is_image)
                && let Some(picture) = self.atom_starting(self.head + 1).filter(|a| is_image(a))
            {
                range.end = picture.range.end;
            }
        }
        let head = range.start;
        let changed = self.edit(range, "", None, EditKind::Erase, now);
        self.anchor = head;
        self.head = head;
        changed
    }

    /// Replaces everything, keeping only atoms that still describe the text, and gives every
    /// picture its own row.
    fn load(&mut self, document: Document) {
        *self = Buffer {
            text: document.text,
            ..Buffer::default()
        };
        let mut atoms = document.atoms;
        atoms.sort_by_key(|atom| atom.range.start);
        let mut end = 0;
        for atom in atoms {
            let range = atom.range.clone();
            if range.start >= end
                && range.start < range.end
                && range.end <= self.text.len()
                && self.text.is_char_boundary(range.start)
                && self.text.is_char_boundary(range.end)
                // An atom is one line of text; a break inside would split it across rows.
                && !self.text[range.clone()].contains('\n')
            {
                end = range.end;
                self.atoms.push(atom);
            }
        }
        for index in (0..self.atoms.len()).rev() {
            if !is_image(&self.atoms[index]) {
                continue;
            }
            let range = self.atoms[index].range.clone();
            if !self.breaks_after(range.end) && !self.atom_starting(range.end).is_some_and(is_image)
            {
                self.insert_break(range.end);
            }
            if !self.breaks_before(range.start)
                && !self.atom_ending(range.start).is_some_and(is_image)
            {
                self.insert_break(range.start);
            }
        }
        self.anchor = self.text.len();
        self.head = self.text.len();
    }

    fn insert_break(&mut self, at: usize) {
        self.text.insert(at, '\n');
        for atom in &mut self.atoms {
            if atom.range.start >= at {
                atom.range.start += 1;
                atom.range.end += 1;
            }
        }
    }
}

fn is_image_kind(kind: &AtomKind) -> bool {
    matches!(kind, AtomKind::Image { .. })
}

#[derive(Clone, Copy)]
enum Merge {
    Append,
    Within,
    EraseBack,
    EraseForward,
}

fn utf16_to_offset(text: &str, target: usize) -> usize {
    let mut units = 0;
    for (index, c) in text.char_indices() {
        if units >= target {
            return index;
        }
        units += c.len_utf16();
    }
    text.len()
}

fn offset_to_utf16(text: &str, offset: usize) -> usize {
    text[..offset].chars().map(char::len_utf16).sum()
}

/// Line endings as the buffer keeps them.
fn normalize(text: &str) -> Cow<'_, str> {
    if text.contains('\r') {
        Cow::Owned(text.replace("\r\n", "\n").replace('\r', "\n"))
    } else {
        Cow::Borrowed(text)
    }
}

// ---------------------------------------------------------------------------------------------
// Motion: easing, tweens and the caret's blink
// ---------------------------------------------------------------------------------------------

/// CSS `cubic-bezier(x1, y1, x2, y2)` at `x`.
fn bezier(x1: f32, y1: f32, x2: f32, y2: f32, x: f32) -> f32 {
    if x <= 0. {
        return 0.;
    }
    if x >= 1. {
        return 1.;
    }
    let (cx, cy) = (3. * x1, 3. * y1);
    let (bx, by) = (3. * (x2 - x1) - cx, 3. * (y2 - y1) - cy);
    let (ax, ay) = (1. - cx - bx, 1. - cy - by);
    let mut t = x;
    for _ in 0..8 {
        let error = ((ax * t + bx) * t + cx) * t - x;
        let slope = (3. * ax * t + 2. * bx) * t + cx;
        if slope.abs() < 1e-6 {
            break;
        }
        t = (t - error / slope).clamp(0., 1.);
    }
    ((ay * t + by) * t + cy) * t
}

fn ease_glide(t: f32) -> f32 {
    bezier(0.2, 0.8, 0.2, 1., t)
}

fn ease_css(t: f32) -> f32 {
    bezier(0.25, 0.1, 0.25, 1., t)
}

fn linear(t: f32) -> f32 {
    t
}

/// A value on its way to a target. Sampled against the clock when painted, so nothing runs
/// between frames and a finished tween costs nothing.
#[derive(Clone, Copy)]
struct Tween {
    from: f32,
    to: f32,
    start: Option<Instant>,
    secs: f32,
    curve: fn(f32) -> f32,
}

impl Tween {
    fn new(value: f32, secs: f32, curve: fn(f32) -> f32) -> Self {
        Self {
            from: value,
            to: value,
            start: None,
            secs,
            curve,
        }
    }

    fn progress(&self, now: Instant) -> f32 {
        match self.start {
            Some(start) => (now.saturating_duration_since(start).as_secs_f32() / self.secs).min(1.),
            None => 1.,
        }
    }

    fn value(&self, now: Instant) -> f32 {
        let progress = self.progress(now);
        if progress >= 1. {
            self.to
        } else {
            self.from + (self.to - self.from) * (self.curve)(progress)
        }
    }

    fn active(&self, now: Instant) -> bool {
        self.progress(now) < 1.
    }

    fn retarget(&mut self, to: f32, now: Instant) {
        if (to - self.to).abs() > 0.01 {
            self.from = self.value(now);
            self.to = to;
            self.start = Some(now);
        }
    }

    fn jump(&mut self, to: f32) {
        self.from = to;
        self.to = to;
        self.start = None;
    }

    fn shift(&mut self, by: f32) {
        self.from += by;
        self.to += by;
    }
}

/// The caret's opacity `since` it last moved, and whether it is changing at that moment:
/// solid while resting, then opaque for 45% of each cycle, down to dim by 60%, dim until 90%.
fn blink(since: f32) -> (f32, bool) {
    if since < BLINK_REST {
        return (1., false);
    }
    let phase = ((since - BLINK_REST) / BLINK_CYCLE).fract();
    if phase < 0.45 {
        (1., false)
    } else if phase < 0.6 {
        (1. + (BLINK_LOW - 1.) * (phase - 0.45) / 0.15, true)
    } else if phase < 0.9 {
        (BLINK_LOW, false)
    } else {
        (BLINK_LOW + (1. - BLINK_LOW) * (phase - 0.9) / 0.1, true)
    }
}

/// How long after `since` the blink next starts to fade. Between fades the opacity is constant
/// and no frame is needed, so a timer sleeps until then.
fn next_fade(since: f32) -> f32 {
    let elapsed = since - BLINK_REST;
    let cycle = (elapsed / BLINK_CYCLE).floor().max(0.);
    let phase = (elapsed / BLINK_CYCLE - cycle).max(0.);
    let next = if phase < 0.45 {
        0.45
    } else if phase < 0.9 {
        0.9
    } else {
        1.45
    };
    ((cycle + next) * BLINK_CYCLE - elapsed).max(0.004)
}

// ---------------------------------------------------------------------------------------------
// Layout: one shaped, wrapped block per logical line
// ---------------------------------------------------------------------------------------------

/// One visual row of a wrapped line, in bytes of the text that was shaped.
struct Row {
    start: usize,
    end: usize,
    /// Where the row starts in the unwrapped line.
    x0: f32,
}

/// A chip stands in the shaped text as its label, not as its literal: where each one is, in
/// the line's source text and in the shaped text.
struct ChipSpan {
    source: Range<usize>,
    shaped: Range<usize>,
    icon: Option<SharedString>,
}

struct TextBody {
    shaped: WrappedLine,
    len: usize,
    rows: Vec<Row>,
    chips: Vec<ChipSpan>,
    row_height: f32,
    indent: f32,
    /// The height of the text itself, which the caret takes.
    text_height: f32,
    font_size: f32,
}

impl TextBody {
    fn to_shaped(&self, source: usize) -> usize {
        let mut shift = 0;
        for chip in &self.chips {
            if chip.source.end <= source {
                shift += chip.shaped.len() as isize - chip.source.len() as isize;
            } else {
                if chip.source.start < source {
                    return chip.shaped.end;
                }
                break;
            }
        }
        ((source as isize + shift) as usize).min(self.len)
    }

    fn to_source(&self, shaped: usize) -> usize {
        let mut shift = 0;
        for chip in &self.chips {
            if chip.shaped.end <= shaped {
                shift += chip.source.len() as isize - chip.shaped.len() as isize;
            } else {
                if chip.shaped.start < shaped {
                    return chip.source.end;
                }
                break;
            }
        }
        (shaped as isize + shift) as usize
    }

    /// The row a position is on. The end of a wrapped row and the start of the next are the
    /// same position; `upstream` picks the former.
    fn row_of(&self, shaped: usize, upstream: bool) -> usize {
        let row = self
            .rows
            .partition_point(|row| row.start <= shaped)
            .saturating_sub(1);
        if upstream && row > 0 && self.rows[row].start == shaped {
            row - 1
        } else {
            row
        }
    }

    fn unwrapped_x(&self, shaped: usize) -> f32 {
        f32::from(self.shaped.unwrapped_layout.x_for_index(shaped))
    }

    fn x(&self, shaped: usize, row: usize) -> f32 {
        self.indent + self.unwrapped_x(shaped) - self.rows[row].x0
    }

    fn shaped_at(&self, row: usize, x: f32) -> usize {
        let bounds = &self.rows[row];
        let x = x - self.indent + bounds.x0;
        let at = self
            .shaped
            .unwrapped_layout
            .closest_index_for_x(px(x))
            .clamp(bounds.start, bounds.end);
        match self
            .chips
            .iter()
            .find(|chip| chip.shaped.start < at && at < chip.shaped.end)
        {
            Some(chip) => {
                let middle =
                    (self.unwrapped_x(chip.shaped.start) + self.unwrapped_x(chip.shaped.end)) / 2.;
                if x < middle {
                    chip.shaped.start
                } else {
                    chip.shaped.end
                }
            }
            None => at,
        }
    }
}

struct Picture {
    atom: Atom,
    /// The atom's range within the line.
    source: Range<usize>,
    row: usize,
    x: f32,
    y: f32,
    width: f32,
    height: f32,
    tag: ShapedLine,
}

struct PictureBody {
    items: Vec<Picture>,
    /// Top and height of each row, from the top of the line.
    rows: Vec<(f32, f32)>,
}

impl PictureBody {
    /// The row and x of the caret at `source`, which is always the edge of a picture.
    fn slot(&self, source: usize, upstream: bool) -> (usize, f32) {
        let after = |picture: &Picture| (picture.row, picture.x + picture.width + PICTURE_GAP / 2.);
        match self
            .items
            .iter()
            .position(|picture| picture.source.start == source)
        {
            Some(index) => {
                let picture = &self.items[index];
                match index.checked_sub(1).map(|index| &self.items[index]) {
                    Some(previous) if upstream && previous.row != picture.row => after(previous),
                    // Before the first picture of a row there is no gap to stand in.
                    _ => (picture.row, (picture.x - PICTURE_GAP / 2.).max(1.)),
                }
            }
            None => self.items.last().map_or((0, 1.), after),
        }
    }

    fn row_at(&self, y: f32) -> usize {
        self.rows
            .partition_point(|(top, _)| *top <= y)
            .saturating_sub(1)
    }

    fn source_at(&self, row: usize, x: f32) -> (usize, bool) {
        let mut last = None;
        for (index, picture) in self.items.iter().enumerate() {
            if picture.row != row {
                continue;
            }
            if x < picture.x + picture.width / 2. {
                return (picture.source.start, false);
            }
            last = Some(index);
        }
        match last {
            // Past the last picture of a row that wraps: the end of this row, not the start
            // of the next.
            Some(index) => (self.items[index].source.end, index + 1 < self.items.len()),
            None => (0, false),
        }
    }
}

enum Body {
    Text(TextBody),
    Pictures(PictureBody),
}

struct Line {
    /// Everything the shaping depended on; an equal key means the line can be kept.
    key: u64,
    block: Block,
    quote: u8,
    len: usize,
    height: f32,
    /// Whether the line opens or closes a fenced block, for its rounded corners.
    opens: bool,
    closes: bool,
    body: Body,
}

impl Line {
    fn rows(&self) -> usize {
        match &self.body {
            Body::Text(text) => text.rows.len(),
            Body::Pictures(pictures) => pictures.rows.len(),
        }
    }
}

/// What the first pass over the text learns about a line, before any shaping.
struct LineMeta {
    range: Range<usize>,
    atoms: Range<usize>,
    /// The highlights that touch the line, as indices into the layout's list.
    tints: Range<usize>,
    class: LineClass,
    pictures: bool,
    key: u64,
    opens: bool,
    closes: bool,
}

#[derive(Default)]
struct Layout {
    lines: Vec<Line>,
    /// The offset each line starts at, and its top.
    starts: Vec<usize>,
    tops: Vec<f32>,
    height: f32,
    width: f32,
    dirty: bool,
    /// Kept between passes so a relayout does not allocate it again.
    metas: Vec<LineMeta>,
    /// What the highlighter made of the text this layout is for.
    tints: Vec<(Range<usize>, HighlightStyle)>,
}

/// A paint-only view of the rows that just left the editor. Retains their
/// shaping, chip geometry and decoded picture sources, but no input handlers.
pub(super) struct LiftedRows {
    layout: Layout,
    bounds: Bounds<Pixels>,
    scroll: f32,
}

impl LiftedRows {
    pub(super) fn paint(
        &self,
        target: Point<Pixels>,
        progress: f32,
        window: &mut Window,
        cx: &mut App,
    ) {
        let mut bounds = self.bounds;
        // Clear the empty field's first line on the first frame, even when
        // the submission and paint happened in the same clock tick.
        let from = bounds.origin;
        bounds.origin = from + (target - from) * progress;
        bounds.origin.y = bounds.origin.y.min(from.y - px(24.)).max(target.y);
        window.with_content_mask(Some(ContentMask { bounds }), |window| {
            self.layout
                .paint_rows(bounds, self.scroll, 0..0, window, cx);
        });
    }
}

impl Layout {
    fn paint_rows(
        &self,
        bounds: Bounds<Pixels>,
        scroll: f32,
        selection: Range<usize>,
        window: &mut Window,
        cx: &mut App,
    ) {
        let first = self
            .tops
            .partition_point(|top| *top <= scroll)
            .saturating_sub(1);
        for index in first..self.lines.len() {
            let y = px(self.tops[index] - scroll);
            if y > bounds.size.height {
                break;
            }
            let line = &self.lines[index];
            let start = self.starts[index];
            // The part of the line that is selected, and whether its line break is.
            let selected = (!selection.is_empty()
                && selection.start <= start + line.len
                && selection.end >= start)
                .then(|| {
                    (
                        selection.start.max(start) - start
                            ..selection.end.min(start + line.len) - start,
                        selection.end > start + line.len,
                    )
                });
            let at = bounds.origin + point(px(0.), y);
            match &line.body {
                Body::Text(text) => {
                    RichEditor::paint_text(self.width, line, text, at, selected, window, cx)
                }
                Body::Pictures(pictures) => {
                    RichEditor::paint_pictures(pictures, at, selected, window, cx)
                }
            }
        }
    }
}

/// Where the caret stands for an offset.
struct Place {
    line: usize,
    row: usize,
    x: f32,
    row_top: f32,
    row_height: f32,
    caret_top: f32,
    caret_height: f32,
}

#[derive(Clone, Copy)]
enum Motion {
    Left,
    Right,
    Up,
    Down,
    WordLeft,
    WordRight,
    RowStart,
    RowEnd,
    PageUp,
    PageDown,
    DocumentStart,
    DocumentEnd,
}

#[derive(Clone, Copy, PartialEq)]
enum DragUnit {
    Character,
    Word,
    Line,
}

struct Drag {
    /// What the press selected; the drag extends from it.
    origin: Range<usize>,
    unit: DragUnit,
}

// ---------------------------------------------------------------------------------------------
// The editor
// ---------------------------------------------------------------------------------------------

pub struct RichEditor {
    focus: FocusHandle,
    buffer: Buffer,
    /// The input method's preedit.
    marked: Option<Range<usize>>,
    /// At a wrap, whether the caret belongs to the end of the upper row.
    upstream: bool,
    /// The x that Up and Down try to keep.
    goal_x: Option<f32>,

    placeholder: SharedString,
    placeholder_line: Option<ShapedLine>,
    name: SharedString,
    min_rows: usize,
    max_rows: usize,
    markdown: bool,
    family: SharedString,
    mono: SharedString,
    font_size: f32,
    line_height: f32,
    /// Bumped when anything every line's shaping depends on changes.
    style_generation: u64,
    body_text_height: f32,

    layout: Layout,
    scroll: f32,
    /// Scroll the caret into view at the next layout.
    reveal: bool,
    bounds: Bounds<Pixels>,

    caret_x: Tween,
    caret_y: Tween,
    caret_height: Tween,
    caret_alpha: Tween,
    caret_placed: bool,
    /// The next placement of the caret jumps instead of gliding.
    jump: bool,
    blink_since: Instant,
    blink_timer: Option<Task<()>>,
    height: Tween,
    sized: bool,
    /// The width changed since the caret was last placed.
    resized: bool,
    /// The last measure took a width the layout offered rather than fixed, and whether such
    /// offers have turned out wrong.
    width_offered: bool,
    distrust_offer: bool,
    /// Where the input method's panel was last told the caret is.
    ime_anchor: Option<(Point<Pixels>, [f32; 3])>,

    drag: Option<Drag>,
    pressed_picture: Option<SharedString>,

    intercept: Option<Intercept>,
    paste_hook: Option<PasteHook>,
    atom_click: Option<AtomClick>,
    highlighter: Option<Highlighter>,
    _subscriptions: [Subscription; 2],
}

impl EventEmitter<EditorEvent> for RichEditor {}

impl Focusable for RichEditor {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl RichEditor {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle();
        let subscriptions = [
            cx.on_focus(&focus, window, |this, _, cx| {
                this.jump = true;
                this.touch(cx);
                cx.emit(EditorEvent::Focus);
            }),
            cx.on_blur(&focus, window, |this, _, cx| {
                // What was being composed stays as typed.
                if this.marked.take().is_some() {
                    this.layout.dirty = true;
                }
                this.buffer.seal();
                this.drag = None;
                this.blink_timer = None;
                cx.emit(EditorEvent::Blur);
                cx.notify();
            }),
        ];
        let now = Instant::now();
        Self {
            focus,
            buffer: Buffer::default(),
            marked: None,
            upstream: false,
            goal_x: None,
            placeholder: SharedString::default(),
            placeholder_line: None,
            name: SharedString::default(),
            min_rows: 1,
            max_rows: 8,
            markdown: true,
            family: ".SystemUIFont".into(),
            mono: cx.theme().mono_font_family.clone(),
            font_size: BODY_SIZE,
            line_height: 24.,
            style_generation: 0,
            body_text_height: 0.,
            layout: Layout {
                dirty: true,
                ..Layout::default()
            },
            scroll: 0.,
            reveal: false,
            bounds: Bounds::default(),
            caret_x: Tween::new(0., GLIDE_SECS, ease_glide),
            caret_y: Tween::new(0., GLIDE_SECS, ease_glide),
            caret_height: Tween::new(0., GLIDE_SECS, ease_css),
            caret_alpha: Tween::new(0., GLIDE_SECS, linear),
            caret_placed: false,
            jump: true,
            blink_since: now,
            blink_timer: None,
            height: Tween::new(0., GROW_SECS, ease_glide),
            sized: false,
            resized: false,
            width_offered: false,
            distrust_offer: false,
            ime_anchor: None,
            drag: None,
            pressed_picture: None,
            intercept: None,
            paste_hook: None,
            atom_click: None,
            highlighter: None,
            _subscriptions: subscriptions,
        }
    }

    pub fn placeholder(mut self, text: impl Into<SharedString>) -> Self {
        self.placeholder = text.into();
        self.placeholder_line = None;
        self
    }

    /// Replaces the hint shown while the editor is empty.
    pub fn set_placeholder(&mut self, text: impl Into<SharedString>, cx: &mut Context<Self>) {
        self.placeholder = text.into();
        self.placeholder_line = None;
        cx.notify();
    }

    /// What assistive tools call the field.
    pub fn name(mut self, text: impl Into<SharedString>) -> Self {
        self.name = text.into();
        self
    }

    /// Auto-grow bounds, in body lines; past `max` the editor scrolls.
    pub fn rows(mut self, min: usize, max: usize) -> Self {
        self.min_rows = min.max(1);
        self.max_rows = max.max(self.min_rows);
        self
    }

    /// `false` shows the text plain, with no Markdown dressing.
    pub fn markdown(mut self, on: bool) -> Self {
        self.markdown = on;
        self.restyle();
        self
    }

    pub fn font(
        mut self,
        family: impl Into<SharedString>,
        size: Pixels,
        line_height: Pixels,
    ) -> Self {
        self.family = family.into();
        self.font_size = f32::from(size);
        self.line_height = f32::from(line_height);
        self.restyle();
        self
    }

    /// Colours plain text (`markdown(false)`) as it is typed. `f` gets the whole text and
    /// returns the stretches to colour, in order and without overlap; only a stretch's
    /// `color` and `background_color` are used, so the text keeps its metrics. A line is
    /// shaped again only when its own text or its own colours change.
    pub fn highlighter(
        mut self,
        f: impl Fn(&str) -> Vec<(Range<usize>, HighlightStyle)> + 'static,
    ) -> Self {
        self.highlighter = Some(Rc::new(f));
        self.restyle();
        self
    }

    /// The family for code; the theme's monospace font unless set.
    pub fn mono_font(mut self, family: impl Into<SharedString>) -> Self {
        self.mono = family.into();
        self.restyle();
        self
    }

    fn restyle(&mut self) {
        self.style_generation += 1;
        self.placeholder_line = None;
        self.layout.dirty = true;
    }

    /// The raw source, markers and atom literals included.
    pub fn text(&self) -> &str {
        &self.buffer.text
    }

    pub fn is_empty(&self) -> bool {
        self.buffer.text.is_empty()
    }

    /// Byte offset of the selection head.
    pub fn cursor(&self) -> usize {
        self.buffer.head
    }

    pub fn atoms(&self) -> &[Atom] {
        &self.buffer.atoms
    }

    /// Empty the field without cloning its contents or restarting its height tween.
    pub(super) fn lift(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> (Document, LiftedRows) {
        self.relayout(window);
        let rows = LiftedRows {
            layout: mem::take(&mut self.layout),
            bounds: self.bounds,
            scroll: self.scroll,
        };
        self.layout.width = rows.layout.width;
        let document = Document {
            text: mem::take(&mut self.buffer.text),
            atoms: mem::take(&mut self.buffer.atoms),
        };
        self.set_document(Document::default(), window, cx);
        (document, rows)
    }

    pub fn document(&self) -> Document {
        Document {
            text: self.buffer.text.clone(),
            atoms: self.buffer.atoms.clone(),
        }
    }

    /// Replaces everything: the caret goes to the end without gliding and the undo history is
    /// cleared.
    pub fn set_document(&mut self, doc: Document, window: &mut Window, cx: &mut Context<Self>) {
        let mut doc = doc;
        if doc.text.contains('\r') {
            // Every "\r\n" becomes one byte: the atoms behind it move up with the text.
            let lost = |at: usize| {
                doc.text
                    .get(..at)
                    .map_or(0, |before| before.matches("\r\n").count())
            };
            for atom in &mut doc.atoms {
                atom.range = atom.range.start - lost(atom.range.start)
                    ..atom.range.end - lost(atom.range.end);
            }
            doc.text = normalize(&doc.text).into_owned();
        }
        self.buffer.load(doc);
        self.marked = None;
        self.jump = true;
        self.scroll = 0.;
        window.notify_text_input_changed(&self.focus);
        self.edited(true, cx);
    }

    pub fn set_text(
        &mut self,
        text: impl Into<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let document = Document {
            text: text.into(),
            atoms: Vec::new(),
        };
        self.set_document(document, window, cx);
    }

    /// Replaces the selection; undoable.
    pub fn insert(&mut self, text: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.replace_range(self.buffer.selection(), text, window, cx);
    }

    pub fn replace_range(
        &mut self,
        range: Range<usize>,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.marked = None;
        window.notify_text_input_changed(&self.focus);
        self.apply(range, &normalize(text), None, EditKind::Other, cx);
    }

    /// Inserts an atomic span whose literal `text` (e.g. "[Image 1]" or "@rionya") is what
    /// `text()` contains. `range: None` replaces the selection.
    #[allow(clippy::too_many_arguments)]
    pub fn insert_atom(
        &mut self,
        range: Option<Range<usize>>,
        id: impl Into<SharedString>,
        text: &str,
        label: impl Into<SharedString>,
        kind: AtomKind,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let atom = NewAtom {
            id: id.into(),
            label: label.into(),
            kind,
        };
        let range = range.unwrap_or(self.buffer.selection());
        self.marked = None;
        window.notify_text_input_changed(&self.focus);
        // An atom is one line of text: a break inside it would split it across rows.
        let text = normalize(text).replace('\n', " ");
        self.apply(range, &text, Some(atom), EditKind::Other, cx);
    }

    pub fn select(&mut self, range: Range<usize>, cx: &mut Context<Self>) {
        let range = self.buffer.cover(range);
        self.buffer.anchor = range.start;
        self.buffer.head = range.end;
        self.buffer.seal();
        self.moved(cx);
    }

    pub fn focus(&self, window: &mut Window, cx: &mut App) {
        window.focus(&self.focus, cx);
    }

    /// Where the caret would stand before the character at `offset`, in window coordinates, as
    /// of the last layout. A host hangs a popover from its text with this.
    pub fn spot(&self, offset: usize) -> Option<Bounds<Pixels>> {
        let place = self.place(offset.min(self.buffer.text.len()), false)?;
        let origin = self.bounds.origin;
        Some(Bounds::new(
            point(
                origin.x + px(place.x),
                origin.y + px(place.caret_top - self.scroll),
            ),
            size(px(1.), px(place.caret_height)),
        ))
    }

    /// The current (animated) outer height.
    pub fn height(&self) -> Pixels {
        px(self.height.value(Instant::now()))
    }

    /// Offered "up" "down" "tab" "enter" "escape" (unmodified) before the editor acts on them;
    /// return true to consume. Called outside any update of the editor, so it may update it.
    pub fn intercept(&mut self, f: impl Fn(&str, &mut Window, &mut App) -> bool + 'static) {
        self.intercept = Some(Rc::new(f));
    }

    /// Offered every paste before text is inserted; return true when the host consumed it
    /// (images, file paths).
    pub fn on_paste(
        &mut self,
        f: impl Fn(&ClipboardItem, &mut Window, &mut App) -> bool + 'static,
    ) {
        self.paste_hook = Some(Rc::new(f));
    }

    pub fn on_atom_click(&mut self, f: impl Fn(&Atom, &mut Window, &mut App) + 'static) {
        self.atom_click = Some(Rc::new(f));
    }

    // -- editing ------------------------------------------------------------------------------

    fn apply(
        &mut self,
        range: Range<usize>,
        text: &str,
        atom: Option<NewAtom>,
        kind: EditKind,
        cx: &mut Context<Self>,
    ) {
        let changed = self.buffer.edit(range, text, atom, kind, Instant::now());
        self.edited(changed, cx);
    }

    fn edited(&mut self, changed: bool, cx: &mut Context<Self>) {
        if changed {
            self.layout.dirty = true;
            cx.emit(EditorEvent::Change);
        }
        self.moved(cx);
    }

    /// The caret or selection changed by something other than Up or Down.
    fn moved(&mut self, cx: &mut Context<Self>) {
        self.upstream = false;
        self.goal_x = None;
        self.touch(cx);
    }

    /// Brings the caret into view, solid, and schedules a repaint.
    fn touch(&mut self, cx: &mut Context<Self>) {
        self.reveal = true;
        self.blink_since = Instant::now();
        if self.blink_timer.is_some() {
            self.arm_blink(cx);
        }
        cx.notify();
    }

    /// The blink holds a constant opacity for most of its cycle; this timer wakes the editor
    /// when the next fade starts, and the fade itself runs on animation frames.
    fn arm_blink(&mut self, cx: &mut Context<Self>) {
        let since = self.blink_since;
        self.blink_timer = Some(cx.spawn(async move |this, cx| {
            loop {
                let wait = next_fade(since.elapsed().as_secs_f32());
                cx.background_executor()
                    .timer(Duration::from_secs_f32(wait))
                    .await;
                if this.update(cx, |_, cx| cx.notify()).is_err() {
                    break;
                }
            }
        }));
    }

    fn unmark(&mut self) {
        if self.marked.take().is_some() {
            self.layout.dirty = true;
        }
        self.buffer.seal();
    }

    fn go(&mut self, motion: Motion, extend: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.unmark();
        let selection = self.buffer.selection();
        let vertical = matches!(
            motion,
            Motion::Up | Motion::Down | Motion::PageUp | Motion::PageDown
        );
        let (head, upstream) = match motion {
            // Without Shift, an arrow first collapses a selection to its edge.
            Motion::Left if !extend && !selection.is_empty() => (selection.start, false),
            Motion::Right if !extend && !selection.is_empty() => (selection.end, false),
            _ => self.target(motion, window),
        };
        self.buffer.head = head;
        if !extend {
            self.buffer.anchor = head;
        }
        let goal_x = self.goal_x;
        self.moved(cx);
        self.upstream = upstream;
        if vertical {
            self.goal_x = goal_x;
        }
    }

    /// Where `motion` takes the head, and whether that is the end of a wrapped row.
    fn target(&mut self, motion: Motion, window: &mut Window) -> (usize, bool) {
        let head = self.buffer.head;
        match motion {
            Motion::Left => (self.buffer.left(head), false),
            Motion::Right => (self.buffer.right(head), false),
            Motion::WordLeft => (self.buffer.word_left(head), false),
            Motion::WordRight => (self.buffer.word_right(head), false),
            Motion::DocumentStart => (0, false),
            Motion::DocumentEnd => (self.buffer.text.len(), false),
            Motion::RowStart | Motion::RowEnd => {
                self.relayout(window);
                let Some(place) = self.place(head, self.upstream) else {
                    let line = self.buffer.line_at(head);
                    return if matches!(motion, Motion::RowStart) {
                        (line.start, false)
                    } else {
                        (line.end, false)
                    };
                };
                let range = self.row_range(place.line, place.row);
                if matches!(motion, Motion::RowStart) {
                    (range.start, false)
                } else {
                    let wraps = place.row + 1 < self.layout.lines[place.line].rows();
                    (range.end, wraps)
                }
            }
            Motion::Up | Motion::Down | Motion::PageUp | Motion::PageDown => {
                self.relayout(window);
                let Some(place) = self.place(head, self.upstream) else {
                    return (head, false);
                };
                let x = *self.goal_x.get_or_insert(place.x);
                let lines = self.layout.lines.len();
                match motion {
                    Motion::Up if place.row > 0 => self.offset_in_row(place.line, place.row - 1, x),
                    Motion::Up if place.line > 0 => {
                        let line = place.line - 1;
                        self.offset_in_row(line, self.layout.lines[line].rows() - 1, x)
                    }
                    Motion::Up => (0, false),
                    Motion::Down if place.row + 1 < self.layout.lines[place.line].rows() => {
                        self.offset_in_row(place.line, place.row + 1, x)
                    }
                    Motion::Down if place.line + 1 < lines => {
                        self.offset_in_row(place.line + 1, 0, x)
                    }
                    Motion::Down => (self.buffer.text.len(), false),
                    _ => {
                        let page = f32::from(self.bounds.size.height).max(self.line_height);
                        let middle = place.row_top + place.row_height / 2.;
                        let y = if matches!(motion, Motion::PageUp) {
                            middle - page
                        } else {
                            middle + page
                        };
                        if y < 0. {
                            (0, false)
                        } else if y >= self.layout.height {
                            (self.buffer.text.len(), false)
                        } else {
                            self.hit(x, y).unwrap_or((head, false))
                        }
                    }
                }
            }
        }
    }

    /// Deletes the selection, or from the caret to where `motion` would take it.
    fn erase(&mut self, motion: Motion, window: &mut Window, cx: &mut Context<Self>) {
        self.unmark();
        let now = Instant::now();
        let changed = if !self.buffer.selection().is_empty() || matches!(motion, Motion::Left) {
            self.buffer.erase_back(now)
        } else if matches!(motion, Motion::Right) {
            self.buffer.erase_forward(now)
        } else {
            let head = self.buffer.head;
            let (target, _) = self.target(motion, window);
            if target == head {
                // Already at the row's edge: take the character past it, like a text box.
                if matches!(motion, Motion::RowStart) {
                    self.buffer.erase_back(now)
                } else {
                    self.buffer.erase_forward(now)
                }
            } else {
                let range = head.min(target)..head.max(target);
                let changed = self
                    .buffer
                    .edit(range.clone(), "", None, EditKind::Other, now);
                if target > head {
                    self.buffer.anchor = range.start;
                    self.buffer.head = range.start;
                }
                changed
            }
        };
        self.edited(changed, cx);
    }

    fn select_all(&mut self, cx: &mut Context<Self>) {
        self.unmark();
        self.buffer.anchor = 0;
        self.buffer.head = self.buffer.text.len();
        self.moved(cx);
        // Selecting everything should not scroll a long message to its end.
        self.reveal = false;
    }

    fn copy(&mut self, cx: &mut Context<Self>) -> bool {
        let range = self.buffer.selection();
        if range.is_empty() {
            return false;
        }
        cx.write_to_clipboard(ClipboardItem::new_string(
            self.buffer.text[range].to_string(),
        ));
        true
    }

    fn cut(&mut self, cx: &mut Context<Self>) {
        if self.copy(cx) {
            self.unmark();
            let range = self.buffer.selection();
            self.apply(range, "", None, EditKind::Other, cx);
        }
    }

    fn paste_text(&mut self, text: &str, cx: &mut Context<Self>) {
        self.unmark();
        let range = self.buffer.selection();
        self.apply(range, &normalize(text), None, EditKind::Other, cx);
    }

    fn undo(&mut self, cx: &mut Context<Self>) {
        self.marked = None;
        let changed = self.buffer.undo();
        self.edited(changed, cx);
    }

    fn redo(&mut self, cx: &mut Context<Self>) {
        self.marked = None;
        let changed = self.buffer.redo();
        self.edited(changed, cx);
    }

    fn newline(&mut self, cx: &mut Context<Self>) {
        self.unmark();
        let range = self.buffer.selection();
        self.apply(range, "\n", None, EditKind::Other, cx);
    }

    /// The block the caret's line is, as last laid out.
    fn block_at_caret(&mut self, window: &mut Window) -> Block {
        self.relayout(window);
        let line = self
            .layout
            .starts
            .partition_point(|start| *start <= self.buffer.head)
            .saturating_sub(1);
        self.layout
            .lines
            .get(line)
            .map_or(Block::Paragraph, |line| line.block)
    }

    /// Tab: two spaces inside a fenced block, one level deeper for a list item, and nothing in
    /// prose, where a tab character would only be invisible noise in a message.
    fn indent(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.unmark();
        match self.block_at_caret(window) {
            Block::Code => {
                let range = self.buffer.selection();
                self.apply(range, "  ", None, EditKind::Other, cx);
            }
            Block::List => {
                let (anchor, head) = (self.buffer.anchor, self.buffer.head);
                let start = self.buffer.line_at(head).start;
                self.apply(start..start, "  ", None, EditKind::Other, cx);
                self.buffer.anchor = anchor + 2;
                self.buffer.head = head + 2;
            }
            _ => {}
        }
    }

    fn outdent(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.unmark();
        if !matches!(self.block_at_caret(window), Block::Code | Block::List) {
            return;
        }
        let (anchor, head) = (self.buffer.anchor, self.buffer.head);
        let line = self.buffer.line_at(head);
        let spaces = self.buffer.text[line.clone()]
            .bytes()
            .take(2)
            .take_while(|b| *b == b' ')
            .count();
        if spaces > 0 {
            self.apply(
                line.start..line.start + spaces,
                "",
                None,
                EditKind::Other,
                cx,
            );
            let shift = |at: usize| at.saturating_sub(spaces).max(line.start);
            self.buffer.anchor = shift(anchor);
            self.buffer.head = shift(head);
        }
    }

    // -- layout -------------------------------------------------------------------------------

    fn set_width(&mut self, width: f32) -> bool {
        if (width - self.layout.width).abs() < 0.01 {
            return false;
        }
        self.layout.width = width;
        self.layout.dirty = true;
        self.placeholder_line = None;
        self.resized = true;
        true
    }

    fn scale(&self) -> f32 {
        self.font_size / BODY_SIZE
    }

    /// Lays the text out again if it, the width or the style changed. Lines whose key is
    /// unchanged at the start and at the end of the text keep their shaping, so an edit
    /// reshapes only the lines it touched.
    fn relayout(&mut self, window: &Window) {
        if !self.layout.dirty || self.layout.width <= 0. {
            return;
        }
        self.layout.dirty = false;
        let system = window.text_system();
        let body_font = system.resolve_font(&font(self.family.clone()));
        let size = px(self.font_size);
        self.body_text_height = f32::from(system.ascent(body_font, size))
            + f32::from(system.descent(body_font, size)).abs();

        let mut lines = mem::take(&mut self.layout.lines);
        let mut metas = mem::take(&mut self.layout.metas);
        metas.clear();
        self.layout.tints = match &self.highlighter {
            Some(highlight) if !self.markdown => highlight(&self.buffer.text),
            _ => Vec::new(),
        };
        let tints = &self.layout.tints;
        let mut tint = 0;
        let atoms = &self.buffer.atoms;
        let (mut start, mut atom, mut in_code) = (0, 0, false);
        for line in self.buffer.text.split('\n') {
            let end = start + line.len();
            let first_atom = atom;
            while atom < atoms.len() && atoms[atom].range.start < end {
                atom += 1;
            }
            // A highlight may run over several lines, so it stays for the next one.
            while tint < tints.len() && tints[tint].0.end <= start {
                tint += 1;
            }
            let line_tints = tint..tint
                + tints[tint..]
                    .iter()
                    .take_while(|(range, _)| range.start < end)
                    .count();
            let line_atoms = &atoms[first_atom..atom];
            let pictures = !line.is_empty()
                && line_atoms.iter().all(is_image)
                && line_atoms
                    .iter()
                    .map(|atom| atom.range.len())
                    .sum::<usize>()
                    == line.len();
            let was_in_code = in_code;
            let class = if pictures || !self.markdown {
                LineClass::plain(Block::Paragraph)
            } else {
                let (class, next) = classify(line, in_code);
                in_code = next;
                class
            };
            let fence = class.block == Block::Fence;
            metas.push(LineMeta {
                key: self.line_key(
                    line,
                    &class,
                    pictures,
                    line_atoms,
                    &tints[line_tints.clone()],
                    start,
                ),
                range: start..end,
                atoms: first_atom..atom,
                tints: line_tints,
                pictures,
                opens: fence && !was_in_code,
                closes: fence && was_in_code,
                class,
            });
            start = end + 1;
        }
        // A block left open runs to the end of the text.
        if in_code && let Some(last) = metas.last_mut() {
            last.closes = true;
        }

        let kept_before = lines
            .iter()
            .zip(&metas)
            .take_while(|(line, meta)| line.key == meta.key)
            .count();
        let kept_after = lines[kept_before..]
            .iter()
            .rev()
            .zip(metas[kept_before..].iter().rev())
            .take_while(|(line, meta)| line.key == meta.key)
            .count();
        let tail = lines.split_off(lines.len() - kept_after);
        lines.truncate(kept_before);
        for meta in &metas[kept_before..metas.len() - kept_after] {
            lines.push(self.shape(meta, window));
        }
        lines.extend(tail);

        let layout = &mut self.layout;
        layout.starts.clear();
        layout.tops.clear();
        let mut top = 0.;
        for (line, meta) in lines.iter_mut().zip(&metas) {
            line.opens = meta.opens;
            line.closes = meta.closes;
            layout.starts.push(meta.range.start);
            layout.tops.push(top);
            top += line.height;
        }
        layout.height = top;
        layout.lines = lines;
        layout.metas = metas;
    }

    fn line_key(
        &self,
        line: &str,
        class: &LineClass,
        pictures: bool,
        atoms: &[Atom],
        tints: &[(Range<usize>, HighlightStyle)],
        start: usize,
    ) -> u64 {
        let mut hasher = DefaultHasher::new();
        line.hash(&mut hasher);
        // Relative to the line, so text typed above it does not reshape it.
        for (range, style) in tints {
            (range.start.saturating_sub(start), range.end - start).hash(&mut hasher);
            style.hash(&mut hasher);
        }
        class.hash(&mut hasher);
        pictures.hash(&mut hasher);
        self.layout.width.to_bits().hash(&mut hasher);
        self.style_generation.hash(&mut hasher);
        for atom in atoms {
            atom.id.hash(&mut hasher);
            atom.label.hash(&mut hasher);
            (atom.range.start - start, atom.range.len()).hash(&mut hasher);
            if let AtomKind::Image {
                source,
                width,
                height,
            } = &atom.kind
            {
                (source.id(), width, height).hash(&mut hasher);
            }
        }
        if let Some(marked) = &self.marked
            && marked.start <= start + line.len()
            && marked.end >= start
        {
            (marked.start.saturating_sub(start), marked.end - start).hash(&mut hasher);
        }
        hasher.finish()
    }

    fn shape(&self, meta: &LineMeta, window: &Window) -> Line {
        let line = &self.buffer.text[meta.range.clone()];
        let atoms = &self.buffer.atoms[meta.atoms.clone()];
        let (body, height) = if meta.pictures {
            self.shape_pictures(atoms, meta.range.start, window)
        } else {
            let tints = &self.layout.tints[meta.tints.clone()];
            self.shape_text(line, &meta.class, atoms, tints, meta.range.start, window)
        };
        Line {
            key: meta.key,
            block: meta.class.block,
            quote: meta.class.quote,
            len: line.len(),
            height,
            opens: meta.opens,
            closes: meta.closes,
            body,
        }
    }

    fn shape_text(
        &self,
        line: &str,
        class: &LineClass,
        atoms: &[Atom],
        tints: &[(Range<usize>, HighlightStyle)],
        start: usize,
        window: &Window,
    ) -> (Body, f32) {
        let scale = self.scale();
        let code = matches!(class.block, Block::Fence | Block::Code);
        let (font_size, row_height) = match class.block {
            // Headings sit on a line 1.3 times their size.
            Block::Heading(level) => {
                let size = HEADING_SIZES[level as usize - 1] * scale;
                (size, size * 1.3)
            }
            Block::Fence | Block::Code => {
                let size = CODE_SIZE * scale;
                (size, (size * 1.55).round())
            }
            _ => (self.font_size, self.line_height),
        };
        let mut indent = class.quote as f32 * QUOTE_INDENT;
        let mut wrap = self.layout.width - indent;
        if code {
            indent += CODE_PAD;
            wrap -= 2. * CODE_PAD;
        }
        let context = RunContext {
            mono: code,
            bold: matches!(class.block, Block::Heading(_)),
            color: if class.quote > 0 { QUOTE_TEXT } else { BODY },
            tints,
            start,
        };

        let mut flags = vec![0u8; line.len()];
        if self.markdown {
            match class.block {
                Block::Fence | Block::Rule => flags.fill(DIM),
                Block::Code => {}
                _ => {
                    let opaque: Vec<Range<usize>> = atoms
                        .iter()
                        .map(|atom| atom.range.start - start..atom.range.end - start)
                        .collect();
                    dress_inline(line, class.content, &opaque, &mut flags);
                    flags[..class.quote_end].fill(DIM);
                    let mark = if class.block == Block::List {
                        MARK
                    } else {
                        DIM
                    };
                    flags[class.mark.clone()].fill(mark);
                    flags[class.task.clone()].fill(MARK);
                }
            }
        }
        if let Some(marked) = &self.marked {
            let from = marked.start.clamp(start, start + line.len()) - start;
            let to = marked.end.clamp(start, start + line.len()) - start;
            for flag in &mut flags[from..to] {
                *flag |= COMPOSING;
            }
        }

        // The shaped text is the source with each atom's literal swapped for its label.
        let mut shaped = String::with_capacity(line.len() + 8);
        let mut runs: Vec<TextRun> = Vec::new();
        let mut chips = Vec::new();
        let mut at = 0;
        for atom in atoms {
            let source = atom.range.start - start..(atom.range.end - start).min(line.len());
            self.push_runs(at..source.start, &flags, &context, &mut runs);
            shaped.push_str(&line[at..source.start]);
            let from = shaped.len();
            // No-break spaces pad the pill and keep the label on one row.
            shaped.push('\u{a0}');
            let (icon, note) = match &atom.kind {
                AtomKind::Chip { icon, note } => {
                    // One em of unbroken space for the icon; the whole span
                    // still occupies a single stop for hit testing and edits.
                    shaped.push_str("\u{a0}\u{a0}\u{a0}\u{a0}");
                    (Some(format!("icons/{icon}.svg").into()), note.as_ref())
                }
                AtomKind::Image { .. } => (None, ""),
            };
            shaped.extend(
                atom.label
                    .chars()
                    .map(|c| if c == ' ' { '\u{a0}' } else { c }),
            );
            shaped.push('\u{a0}');
            let mut run = self.run(shaped.len() - from, 0, &context);
            run.color = color(CYAN);
            runs.push(run);
            if !note.is_empty() {
                let start = shaped.len();
                shaped.extend(note.chars().map(|c| if c == ' ' { '\u{a0}' } else { c }));
                shaped.push('\u{a0}');
                let mut detail = self.run(shaped.len() - start, 0, &context);
                detail.color = color(0x8dc6cfce);
                runs.push(detail);
            }
            chips.push(ChipSpan {
                source: source.clone(),
                shaped: from..shaped.len(),
                icon,
            });
            at = source.end;
        }
        self.push_runs(at..line.len(), &flags, &context, &mut runs);
        shaped.push_str(&line[at..]);

        let len = shaped.len();
        let system = window.text_system();
        let wrapped = system
            .shape_text(
                shaped.into(),
                px(font_size),
                &runs,
                Some(px(wrap.max(40.))),
                None,
            )
            .ok()
            .and_then(|lines| lines.into_iter().next())
            .unwrap_or_default();

        let unwrapped = &wrapped.unwrapped_layout;
        let mut rows = Vec::with_capacity(wrapped.wrap_boundaries.len() + 1);
        let (mut row_start, mut x0) = (0, 0.);
        for boundary in &wrapped.wrap_boundaries {
            let glyph = &unwrapped.runs[boundary.run_ix].glyphs[boundary.glyph_ix];
            rows.push(Row {
                start: row_start,
                end: glyph.index,
                x0,
            });
            row_start = glyph.index;
            x0 = f32::from(glyph.position.x);
        }
        rows.push(Row {
            start: row_start,
            end: len,
            x0,
        });

        let base = self.run(0, 0, &context).font;
        let font_id = system.resolve_font(&base);
        let text_height = f32::from(system.ascent(font_id, px(font_size)))
            + f32::from(system.descent(font_id, px(font_size))).abs();
        let height = rows.len() as f32 * row_height;
        let body = TextBody {
            shaped: wrapped,
            len,
            rows,
            chips,
            row_height,
            indent,
            text_height,
            font_size,
        };
        (Body::Text(body), height)
    }

    /// Appends one run per stretch of equally dressed bytes of the line's `range`.
    fn push_runs(
        &self,
        range: Range<usize>,
        flags: &[u8],
        context: &RunContext,
        runs: &mut Vec<TextRun>,
    ) {
        let mut tints = context.tints.iter().peekable();
        let mut at = range.start;
        while at < range.end {
            let style = flags[at];
            let mut end = at
                + flags[at..range.end]
                    .iter()
                    .take_while(|flag| **flag == style)
                    .count();
            // A highlight ends the run where it starts and where it stops.
            let offset = context.start + at;
            while tints.next_if(|(tint, _)| tint.end <= offset).is_some() {}
            let tint = tints.peek().and_then(|(tint, tone)| {
                let covers = tint.start <= offset;
                let edge = if covers { tint.end } else { tint.start };
                end = end.min(edge - context.start);
                covers.then_some(tone)
            });
            let mut run = self.run(end - at, style, context);
            if let Some(tone) = tint {
                if let Some(ink) = tone.color {
                    run.color = ink;
                    if let Some(line) = &mut run.underline {
                        line.color = Some(ink);
                    }
                }
                run.background_color = tone.background_color.or(run.background_color);
            }
            runs.push(run);
            at = end;
        }
    }

    fn run(&self, len: usize, flags: u8, context: &RunContext) -> TextRun {
        let code = flags & CODE != 0;
        let mut face: Font = font(if context.mono || code {
            self.mono.clone()
        } else {
            self.family.clone()
        });
        if context.bold || flags & BOLD != 0 {
            face.weight = FontWeight::BOLD;
        }
        if flags & ITALIC != 0 {
            face.style = FontStyle::Italic;
        }
        let ink = color(if flags & DIM != 0 {
            DIMMED
        } else if flags & MARK != 0 {
            YELLOW
        } else if flags & LINK != 0 {
            CYAN
        } else {
            context.color
        });
        TextRun {
            len,
            font: face,
            color: ink,
            background_color: (code && !context.mono).then(|| color(INLINE_CODE_BG)),
            underline: (flags & COMPOSING != 0).then(|| UnderlineStyle {
                thickness: px(1.),
                color: Some(ink),
                wavy: false,
            }),
            strikethrough: (flags & STRIKE != 0).then(|| StrikethroughStyle {
                thickness: px(1.),
                color: Some(ink),
            }),
        }
    }

    /// Pictures flow side by side and wrap; each is scaled down, never up, to half the width
    /// and a fixed height.
    fn shape_pictures(&self, atoms: &[Atom], start: usize, window: &Window) -> (Body, f32) {
        let width = self.layout.width;
        let max_width = ((width - PICTURE_GAP) / 2.).max(24.);
        let mut items: Vec<Picture> = Vec::with_capacity(atoms.len());
        let mut rows: Vec<(f32, f32)> = vec![(PICTURE_PAD, 0.)];
        let mut x = 0.;
        for atom in atoms {
            let AtomKind::Image {
                width: natural_width,
                height: natural_height,
                ..
            } = &atom.kind
            else {
                continue;
            };
            let (natural_width, natural_height) = (
                (*natural_width).max(1) as f32,
                (*natural_height).max(1) as f32,
            );
            let scale = (max_width / natural_width)
                .min(PICTURE_MAX_HEIGHT / natural_height)
                .min(1.);
            let (picture_width, picture_height) = (natural_width * scale, natural_height * scale);
            if x > 0. && x + picture_width > width + 0.5 {
                let (top, height) = rows[rows.len() - 1];
                rows.push((top + height + PICTURE_GAP, 0.));
                x = 0.;
            }
            let row = rows.len() - 1;
            rows[row].1 = rows[row].1.max(picture_height);
            let tag_run = TextRun {
                len: atom.label.len(),
                font: font(self.family.clone()),
                color: color(BODY),
                background_color: None,
                underline: None,
                strikethrough: None,
            };
            items.push(Picture {
                atom: atom.clone(),
                source: atom.range.start - start..atom.range.end - start,
                row,
                x,
                y: 0.,
                width: picture_width,
                height: picture_height,
                tag: window
                    .text_system()
                    .shape_line(atom.label.clone(), px(11.), &[tag_run], None),
            });
            x += picture_width + PICTURE_GAP;
        }
        // Pictures of different heights stand on the row's bottom edge, like text on a baseline.
        for picture in &mut items {
            let (top, height) = rows[picture.row];
            picture.y = top + height - picture.height;
        }
        let (top, height) = rows[rows.len() - 1];
        (
            Body::Pictures(PictureBody { items, rows }),
            top + height + PICTURE_PAD,
        )
    }

    fn line_index(&self, offset: usize) -> usize {
        self.layout
            .starts
            .partition_point(|start| *start <= offset)
            .saturating_sub(1)
    }

    fn place(&self, offset: usize, upstream: bool) -> Option<Place> {
        let layout = &self.layout;
        let index = self.line_index(offset);
        let line = layout.lines.get(index)?;
        let top = layout.tops[index];
        let local = offset.saturating_sub(layout.starts[index]).min(line.len);
        Some(match &line.body {
            Body::Text(text) => {
                let shaped = text.to_shaped(local);
                let row = text.row_of(shaped, upstream);
                let row_top = top + row as f32 * text.row_height;
                // On an empty line there is no text to measure: the caret takes the line.
                let caret_height = if text.len == 0 {
                    text.row_height
                } else {
                    text.text_height.min(text.row_height)
                };
                Place {
                    line: index,
                    row,
                    x: text.x(shaped, row),
                    row_top,
                    row_height: text.row_height,
                    caret_top: row_top + (text.row_height - caret_height) / 2.,
                    caret_height,
                }
            }
            Body::Pictures(pictures) => {
                let (row, x) = pictures.slot(local, upstream);
                let (row_top, row_height) = pictures.rows[row];
                let caret_height = self.body_text_height.min(row_height);
                Place {
                    line: index,
                    row,
                    x,
                    row_top: top + row_top,
                    row_height,
                    caret_top: top + row_top + row_height - caret_height,
                    caret_height,
                }
            }
        })
    }

    /// The offsets a visual row spans.
    fn row_range(&self, line: usize, row: usize) -> Range<usize> {
        let start = self.layout.starts[line];
        match &self.layout.lines[line].body {
            Body::Text(text) => {
                let row = &text.rows[row];
                start + text.to_source(row.start)..start + text.to_source(row.end)
            }
            Body::Pictures(pictures) => {
                let mut in_row = pictures.items.iter().filter(|picture| picture.row == row);
                let first = in_row.next().map_or(0..0, |picture| picture.source.clone());
                let last = in_row
                    .next_back()
                    .map_or(first.end, |picture| picture.source.end);
                start + first.start..start + last
            }
        }
    }

    /// The offset nearest to `x` on a visual row, and whether it is the end of a wrapped row.
    fn offset_in_row(&self, line: usize, row: usize, x: f32) -> (usize, bool) {
        let start = self.layout.starts[line];
        match &self.layout.lines[line].body {
            Body::Text(text) => {
                let row = row.min(text.rows.len() - 1);
                let shaped = text.shaped_at(row, x);
                let upstream = shaped == text.rows[row].end && row + 1 < text.rows.len();
                (start + text.to_source(shaped), upstream)
            }
            Body::Pictures(pictures) => {
                let (source, upstream) = pictures.source_at(row.min(pictures.rows.len() - 1), x);
                (start + source, upstream)
            }
        }
    }

    /// The offset at a point in content coordinates.
    fn hit(&self, x: f32, y: f32) -> Option<(usize, bool)> {
        let layout = &self.layout;
        if layout.lines.is_empty() {
            return None;
        }
        let index = layout
            .tops
            .partition_point(|top| *top <= y)
            .saturating_sub(1);
        let local = y - layout.tops[index];
        let row = match &layout.lines[index].body {
            Body::Text(text) => (local / text.row_height).max(0.) as usize,
            Body::Pictures(pictures) => pictures.row_at(local),
        };
        Some(self.offset_in_row(index, row, x))
    }

    fn picture_at(&self, x: f32, y: f32) -> Option<&Picture> {
        let layout = &self.layout;
        let index = layout
            .tops
            .partition_point(|top| *top <= y)
            .checked_sub(1)?;
        let Body::Pictures(pictures) = &layout.lines.get(index)?.body else {
            return None;
        };
        let y = y - layout.tops[index];
        pictures.items.iter().find(|picture| {
            (picture.x..picture.x + picture.width).contains(&x)
                && (picture.y..picture.y + picture.height).contains(&y)
        })
    }

    /// A window position in content coordinates.
    fn local(&self, position: Point<Pixels>, bounds: Bounds<Pixels>) -> (f32, f32) {
        (
            f32::from(position.x - bounds.origin.x),
            f32::from(position.y - bounds.origin.y) + self.scroll,
        )
    }

    // -- frame --------------------------------------------------------------------------------

    /// The size the element takes: the content's height between the row bounds, eased.
    fn measure(
        &mut self,
        known: Option<f32>,
        offered: Option<f32>,
        window: &Window,
    ) -> Size<Pixels> {
        let width = known.or(offered.filter(|_| !self.distrust_offer));
        self.width_offered = known.is_none() && width.is_some();
        if let Some(width) = width {
            self.set_width(width);
        }
        self.relayout(window);
        let now = Instant::now();
        let content = if self.layout.lines.is_empty() {
            self.line_height
        } else {
            self.layout.height
        };
        let target = content.clamp(
            self.min_rows as f32 * self.line_height,
            self.max_rows as f32 * self.line_height,
        );
        if self.sized {
            self.height.retarget(target, now);
        } else if width.is_some() {
            self.height.jump(target);
            self.sized = true;
        }
        size(
            px(width.unwrap_or(self.layout.width)),
            px(self.height.value(now)),
        )
    }

    fn prepaint(&mut self, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let now = Instant::now();
        // The layout offered one width and then gave another: from now on only the painted
        // width counts, or every frame would wrap the text twice.
        if self.set_width(f32::from(bounds.size.width)) && self.width_offered {
            self.distrust_offer = true;
        }
        let resized = mem::take(&mut self.resized);
        self.relayout(window);
        self.bounds = bounds;

        // While the box grows, the view is already counted at its final height: the new row is
        // revealed by the growth instead of scrolling in and back out.
        let mut view = f32::from(bounds.size.height);
        if self.height.active(now) {
            view = view.max(self.height.to);
        }
        let place = self.place(self.buffer.head, self.upstream);
        if mem::take(&mut self.reveal)
            && let Some(place) = &place
        {
            let top = place.row_top - REVEAL_MARGIN;
            let bottom = place.row_top + place.row_height + REVEAL_MARGIN;
            if top < self.scroll {
                self.scroll = top;
            } else if bottom > self.scroll + view {
                self.scroll = bottom - view;
            }
        }
        self.scroll = self.scroll.clamp(0., (self.layout.height - view).max(0.));

        let focused = self.focus.is_focused(window);
        let shown = focused && self.buffer.anchor == self.buffer.head;
        if let Some(place) = place {
            let target = [
                place.x - 1.,
                place.caret_top - self.scroll,
                place.caret_height,
            ];
            // A caret nobody saw move has nowhere to glide from.
            let hidden = self.caret_alpha.value(now) < 0.01;
            if mem::take(&mut self.jump) || resized || hidden || !self.caret_placed {
                self.caret_x.jump(target[0]);
                self.caret_y.jump(target[1]);
                self.caret_height.jump(target[2]);
                self.caret_placed = true;
            } else {
                self.caret_x.retarget(target[0], now);
                self.caret_y.retarget(target[1], now);
                self.caret_height.retarget(target[2], now);
            }
        }
        self.caret_alpha.retarget(if shown { 1. } else { 0. }, now);
        if shown && self.blink_timer.is_none() {
            self.blink_since = now;
            self.arm_blink(cx);
        } else if !shown {
            self.blink_timer = None;
        }

        // The input method's panel opens at the caret; tell it when that moves.
        if focused {
            let anchor = (
                bounds.origin,
                [self.caret_x.to, self.caret_y.to, self.caret_height.to],
            );
            if self.ime_anchor.replace(anchor) != Some(anchor) {
                window.invalidate_character_coordinates();
            }
        } else {
            self.ime_anchor = None;
        }
    }

    fn paint(&mut self, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let now = Instant::now();
        let origin_x = f32::from(bounds.origin.x);
        let selection = self.buffer.selection();

        if self.buffer.text.is_empty() && self.placeholder_line.is_none() {
            let run = TextRun {
                len: self.placeholder.len(),
                font: font(self.family.clone()),
                color: color(PLACEHOLDER),
                background_color: None,
                underline: None,
                strikethrough: None,
            };
            self.placeholder_line = Some(window.text_system().shape_line(
                self.placeholder.clone(),
                px(self.font_size),
                &[run],
                None,
            ));
        }

        window.with_content_mask(Some(ContentMask { bounds }), |window| {
            if self.buffer.text.is_empty()
                && let Some(placeholder) = &self.placeholder_line
            {
                let _ = placeholder.paint(
                    bounds.origin,
                    px(self.line_height),
                    TextAlign::Left,
                    None,
                    window,
                    cx,
                );
            }
            self.layout
                .paint_rows(bounds, self.scroll, selection, window, cx);
        });

        let (blink_alpha, blink_fading) = if self.caret_alpha.to > 0. {
            blink(
                now.saturating_duration_since(self.blink_since)
                    .as_secs_f32(),
            )
        } else {
            (1., false)
        };
        let alpha = self.caret_alpha.value(now) * blink_alpha;
        if alpha > 0.004 && self.caret_placed {
            let caret = Bounds::new(
                point(
                    px(origin_x + self.caret_x.value(now)),
                    bounds.origin.y + px(self.caret_y.value(now)),
                ),
                size(px(2.), px(self.caret_height.value(now))),
            );
            // The glow reaches past the text's edge; only a caret scrolled out of view is cut.
            if caret.intersects(&bounds) {
                let mask = ContentMask {
                    bounds: bounds.dilate(px(28.)),
                };
                window.with_content_mask(Some(mask), |window| {
                    let yellow = color(YELLOW);
                    let glow = |blur: f32, opacity: f32| BoxShadow {
                        color: yellow.opacity(opacity * alpha),
                        offset: point(px(0.), px(0.)),
                        blur_radius: px(blur),
                        spread_radius: px(0.),
                        inset: false,
                    };
                    window.paint_drop_shadows(
                        caret,
                        Corners::all(px(1.)),
                        &[glow(8., 1.), glow(20., 0.65)],
                    );
                    window.paint_quad(fill(caret, yellow.opacity(alpha)).corner_radii(px(1.)));
                });
            }
        }

        // Frames are asked for only while something on screen is between two states.
        if self.caret_x.active(now)
            || self.caret_y.active(now)
            || self.caret_height.active(now)
            || self.caret_alpha.active(now)
            || self.height.active(now)
            || blink_fading
        {
            window.request_animation_frame();
        }
    }

    fn paint_text(
        width: f32,
        line: &Line,
        text: &TextBody,
        at: Point<Pixels>,
        selected: Option<(Range<usize>, bool)>,
        window: &mut Window,
        cx: &mut App,
    ) {
        let width = px(width);
        if matches!(line.block, Block::Fence | Block::Code) {
            let radius = |on: bool| if on { px(12.) } else { px(0.) };
            let edge = |on: bool| if on { px(1.) } else { px(0.) };
            window.paint_quad(quad(
                Bounds::new(at, size(width, px(line.height))),
                Corners {
                    top_left: radius(line.opens),
                    top_right: radius(line.opens),
                    bottom_right: radius(line.closes),
                    bottom_left: radius(line.closes),
                },
                color(CODE_BG),
                Edges {
                    top: edge(line.opens),
                    right: px(1.),
                    bottom: edge(line.closes),
                    left: px(1.),
                },
                color(HAIRLINE),
                Default::default(),
            ));
        }
        for level in 0..line.quote {
            window.paint_quad(fill(
                Bounds::new(
                    at + point(px(level as f32 * QUOTE_INDENT), px(0.)),
                    size(px(3.), px(line.height)),
                ),
                color(QUOTE_BAR),
            ));
        }

        let row_height = px(text.row_height);
        let text_at = at + point(px(text.indent), px(0.));
        let _ =
            text.shaped
                .paint_background(text_at, row_height, TextAlign::Left, None, window, cx);
        for chip in &text.chips {
            let row = text.row_of(chip.shaped.start, false);
            let left = text.x(chip.shaped.start, row);
            let right =
                left + text.unwrapped_x(chip.shaped.end) - text.unwrapped_x(chip.shaped.start);
            let height = (text.font_size * 1.4).min(text.row_height - 2.);
            let top = row as f32 * text.row_height + (text.row_height - height) / 2.;
            window.paint_quad(
                fill(
                    Bounds::new(
                        at + point(px(left + 1.), px(top)),
                        size(px(right - left - 2.), px(height)),
                    ),
                    color(CHIP_BG),
                )
                .corner_radii(px(6.)),
            );
            if let Some(path) = &chip.icon {
                let side = px(text.font_size * 0.85);
                let origin = at + point(px(left + 5.), px(top) + (px(height) - side) / 2.);
                let _ = window.paint_svg(
                    Bounds::new(origin, size(side, side)),
                    path.clone(),
                    None,
                    gpui::TransformationMatrix::unit(),
                    color(CYAN),
                    cx,
                );
            }
        }
        if let Some((range, with_break)) = selected {
            let from = text.to_shaped(range.start);
            let to = text.to_shaped(range.end);
            for (index, row) in text.rows.iter().enumerate() {
                let last = index + 1 == text.rows.len();
                let (start, end) = (from.max(row.start), to.min(row.end));
                // A selected line break shows as a sliver past the end of the line.
                let tail = if with_break && last { 6. } else { 0. };
                if start > end || (start == end && tail == 0.) {
                    continue;
                }
                let left = text.x(start, index);
                let right = text.x(end, index) + tail;
                window.paint_quad(fill(
                    Bounds::new(
                        at + point(px(left), row_height * index as f32),
                        size(px(right - left), row_height),
                    ),
                    color(SELECTION),
                ));
            }
        }
        let _ = text
            .shaped
            .paint(text_at, row_height, TextAlign::Left, None, window, cx);
    }

    fn paint_pictures(
        pictures: &PictureBody,
        at: Point<Pixels>,
        selected: Option<(Range<usize>, bool)>,
        window: &mut Window,
        cx: &mut App,
    ) {
        for picture in &pictures.items {
            let AtomKind::Image { source, .. } = &picture.atom.kind else {
                continue;
            };
            let frame = Bounds::new(
                at + point(px(picture.x), px(picture.y)),
                size(px(picture.width), px(picture.height)),
            );
            let corners = Corners::all(px(14.).min(frame.size.height / 2.));
            // Decoding is asynchronous: until it lands the frame alone holds the place.
            match source.clone().use_render_image(window, cx) {
                Some(image) => {
                    let _ = window.paint_image(frame, frame, corners, image, 0, false);
                }
                None => window.paint_quad(fill(frame, color(INLINE_CODE_BG)).corner_radii(corners)),
            }
            let chosen = selected.as_ref().is_some_and(|(range, _)| {
                range.start <= picture.source.start && picture.source.end <= range.end
            });
            window.paint_quad(quad(
                frame,
                corners,
                if chosen {
                    color(SELECTION)
                } else {
                    gpui::transparent_black()
                },
                px(1.),
                color(if chosen { YELLOW } else { HAIRLINE }),
                Default::default(),
            ));

            let tag_size = size(picture.tag.width() + px(14.), px(19.));
            if tag_size.width + px(12.) <= frame.size.width && frame.size.height >= px(32.) {
                let tag = Bounds::new(
                    point(
                        frame.right() - tag_size.width - px(6.),
                        frame.top() + px(6.),
                    ),
                    tag_size,
                );
                window.paint_quad(fill(tag, color(TAG_BG)).corner_radii(px(8.)));
                let _ = picture.tag.paint(
                    tag.origin + point(px(7.), px(0.)),
                    tag_size.height,
                    TextAlign::Left,
                    None,
                    window,
                    cx,
                );
            }
        }
    }

    // -- pointer ------------------------------------------------------------------------------

    fn mouse_down(
        &mut self,
        event: &MouseDownEvent,
        bounds: Bounds<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        window.focus(&self.focus, cx);
        self.unmark();
        self.relayout(window);
        let (x, y) = self.local(event.position, bounds);
        let (offset, upstream) = self.hit(x, y).unwrap_or((0, false));
        self.pressed_picture = self.picture_at(x, y).map(|picture| picture.atom.id.clone());
        let (origin, unit) = match event.click_count {
            0 | 1 => (offset..offset, DragUnit::Character),
            2 => (self.buffer.word_at(offset), DragUnit::Word),
            _ => (self.buffer.line_at(offset), DragUnit::Line),
        };
        if unit == DragUnit::Character && event.modifiers.shift {
            self.buffer.head = offset;
        } else {
            self.buffer.anchor = origin.start;
            self.buffer.head = origin.end;
        }
        let origin = if event.modifiers.shift {
            self.buffer.anchor..self.buffer.anchor
        } else {
            origin
        };
        self.drag = Some(Drag { origin, unit });
        self.moved(cx);
        self.upstream = upstream && unit == DragUnit::Character;
    }

    fn mouse_drag(
        &mut self,
        position: Point<Pixels>,
        bounds: Bounds<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(drag) = &self.drag else {
            return;
        };
        let (origin, unit) = (drag.origin.clone(), drag.unit);
        self.relayout(window);
        let (x, y) = self.local(position, bounds);
        let Some((offset, upstream)) = self.hit(x, y.clamp(0., (self.layout.height - 1.).max(0.)))
        else {
            return;
        };
        let reach = match unit {
            DragUnit::Character => offset..offset,
            DragUnit::Word => self.buffer.word_at(offset),
            DragUnit::Line => self.buffer.line_at(offset),
        };
        let (anchor, head) = if offset < origin.start {
            (origin.end, reach.start)
        } else {
            (origin.start, reach.end.max(origin.end))
        };
        if (anchor, head) != (self.buffer.anchor, self.buffer.head) {
            self.buffer.anchor = anchor;
            self.buffer.head = head;
            self.moved(cx);
            self.upstream = upstream && unit == DragUnit::Character;
        }
    }

    /// Ends a press. Returns the picture that was clicked, with the host's handler for it.
    fn mouse_up(
        &mut self,
        position: Point<Pixels>,
        bounds: Bounds<Pixels>,
    ) -> Option<(Atom, AtomClick)> {
        self.drag = None;
        let pressed = self.pressed_picture.take()?;
        if self.buffer.anchor != self.buffer.head {
            return None;
        }
        let (x, y) = self.local(position, bounds);
        if self.picture_at(x, y)?.atom.id != pressed {
            return None;
        }
        // The copy in the layout keeps the range it was shaped with; the buffer's is current.
        let atom = self.buffer.atoms.iter().find(|atom| atom.id == pressed)?;
        Some((atom.clone(), self.atom_click.clone()?))
    }

    /// Keep a long prompt's wheel gesture in the editor, even when the caret
    /// reaches an edge. If the prompt fits, scroll the terminal around it.
    fn scroll_by(&mut self, delta: f32, cx: &mut Context<Self>) -> bool {
        let view = f32::from(self.bounds.size.height);
        let max = (self.layout.height - view).max(0.);
        let scroll = (self.scroll - delta).clamp(0., max);
        if (scroll - self.scroll).abs() < 0.01 {
            return max > 0.;
        }
        // The caret rides with the text instead of gliding after it.
        self.caret_y.shift(self.scroll - scroll);
        self.scroll = scroll;
        cx.notify();
        true
    }

    fn range_from_utf16(&self, range: &Range<usize>) -> Range<usize> {
        let text = &self.buffer.text;
        utf16_to_offset(text, range.start)..utf16_to_offset(text, range.end)
    }

    fn range_to_utf16(&self, range: &Range<usize>) -> Range<usize> {
        let text = &self.buffer.text;
        offset_to_utf16(text, range.start)..offset_to_utf16(text, range.end)
    }
}

struct RunContext<'a> {
    mono: bool,
    bold: bool,
    color: u32,
    /// The highlights that touch the line, and where the line starts in the text they index.
    tints: &'a [(Range<usize>, HighlightStyle)],
    start: usize,
}

// ---------------------------------------------------------------------------------------------
// Text input: typing and input methods
// ---------------------------------------------------------------------------------------------

impl EntityInputHandler for RichEditor {
    fn text_for_range(
        &mut self,
        range_utf16: Range<usize>,
        adjusted_range: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        let range = self.range_from_utf16(&range_utf16);
        adjusted_range.replace(self.range_to_utf16(&range));
        Some(self.buffer.text[range].to_string())
    }

    fn selected_text_range(
        &mut self,
        _: bool,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: self.range_to_utf16(&self.buffer.selection()),
            reversed: self.buffer.head < self.buffer.anchor,
        })
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        self.marked.as_ref().map(|range| self.range_to_utf16(range))
    }

    fn unmark_text(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        if self.marked.is_some() {
            self.unmark();
            cx.notify();
        }
    }

    fn paste(&mut self, item: ClipboardItem, window: &mut Window, cx: &mut Context<Self>) {
        // The platform calls this inside an update of the editor, and the host's hook may
        // update it too: offer the paste once this update is over.
        let editor = cx.entity();
        window.defer(cx, move |window, cx| paste_item(&editor, item, window, cx));
    }

    fn replace_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        text: &str,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let composing = self.marked.is_some();
        let range = range_utf16
            .map(|range| self.range_from_utf16(&range))
            .or(self.marked.take())
            .unwrap_or(self.buffer.selection());
        let kind = if composing {
            EditKind::Compose
        } else {
            EditKind::Typing
        };
        self.apply(range, &normalize(text), None, kind, cx);
        if composing {
            // The preedit is committed; the line loses its underline even if the text is equal.
            self.layout.dirty = true;
            self.buffer.seal();
        }
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        new_selected_range_utf16: Option<Range<usize>>,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = range_utf16
            .map(|range| self.range_from_utf16(&range))
            .or(self.marked.clone())
            .unwrap_or(self.buffer.selection());
        let range = self.buffer.cover(range);
        if self.marked.is_none() {
            // A preedit is one undo step of its own, apart from the typing before it.
            self.buffer.seal();
        }
        let text = normalize(new_text);
        self.apply(range.clone(), &text, None, EditKind::Compose, cx);
        // The edit may have put a line break before the text (next to a picture).
        let start = self.buffer.head - text.len();
        self.marked = (!text.is_empty()).then(|| start..start + text.len());
        if let Some(selected) = new_selected_range_utf16 {
            self.buffer.anchor = start + utf16_to_offset(&text, selected.start);
            self.buffer.head = start + utf16_to_offset(&text, selected.end);
        }
        self.layout.dirty = true;
    }

    fn bounds_for_range(
        &mut self,
        range_utf16: Range<usize>,
        element_bounds: Bounds<Pixels>,
        window: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        self.relayout(window);
        let range = self.range_from_utf16(&range_utf16);
        let start = self.place(range.start, false)?;
        let end = self
            .place(range.end, true)
            .filter(|end| end.line == start.line && end.row == start.row);
        let right = end.map_or(start.x, |end| end.x).max(start.x + 1.);
        // The row's full height, so the panel opens under the line.
        Some(Bounds::new(
            element_bounds.origin + point(px(start.x), px(start.row_top - self.scroll)),
            size(px(right - start.x), px(start.row_height)),
        ))
    }

    fn character_index_for_point(
        &mut self,
        point: Point<Pixels>,
        window: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<usize> {
        self.relayout(window);
        let (x, y) = self.local(point, self.bounds);
        let (offset, _) = self.hit(x, y)?;
        Some(offset_to_utf16(&self.buffer.text, offset))
    }

    fn set_selected_text_range(
        &mut self,
        range_utf16: Range<usize>,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = self.buffer.cover(self.range_from_utf16(&range_utf16));
        self.buffer.anchor = range.start;
        self.buffer.head = range.end;
        self.moved(cx);
    }

    fn text_length_utf16(&mut self, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        Some(offset_to_utf16(&self.buffer.text, self.buffer.text.len()))
    }

    fn accepts_text_input(&self, window: &mut Window, _: &mut Context<Self>) -> bool {
        self.focus.is_focused(window)
    }
}

// ---------------------------------------------------------------------------------------------
// View and element
// ---------------------------------------------------------------------------------------------

/// Offers a key to the host. This runs outside any update of the editor, so the host's
/// handler is free to edit it.
fn offer(editor: &Entity<RichEditor>, key: &str, window: &mut Window, cx: &mut App) -> bool {
    let intercept = editor.read(cx).intercept.clone();
    intercept.is_some_and(|intercept| intercept(key, window, cx))
}

fn paste_item(editor: &Entity<RichEditor>, item: ClipboardItem, window: &mut Window, cx: &mut App) {
    let hook = editor.read(cx).paste_hook.clone();
    if hook.is_some_and(|hook| hook(&item, window, cx)) {
        return;
    }
    if let Some(text) = item.text() {
        editor.update(cx, |editor, cx| editor.paste_text(&text, cx));
    }
}

impl Render for RichEditor {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let editor = cx.entity();
        // A key the host may take first: offered, then handled here.
        macro_rules! offered {
            ($action:ty, $key:literal, $then:expr) => {{
                let editor = editor.clone();
                move |_: &$action, window: &mut Window, cx: &mut App| {
                    if !offer(&editor, $key, window, cx) {
                        let then: fn(&mut Self, &mut Window, &mut Context<Self>) = $then;
                        editor.update(cx, |editor, cx| then(editor, window, cx));
                    }
                }
            }};
        }
        macro_rules! go {
            ($action:ty, $motion:expr, $extend:expr) => {
                cx.listener(|editor, _: &$action, window, cx| {
                    editor.go($motion, $extend, window, cx)
                })
            };
        }
        macro_rules! erase {
            ($action:ty, $motion:expr) => {
                cx.listener(|editor, _: &$action, window, cx| editor.erase($motion, window, cx))
            };
        }
        div()
            .id(("rich-editor", cx.entity_id()))
            .role(Role::MultilineTextInput)
            .aria_label(self.name.clone())
            // Lets UI tests and the driver find the editor by role and label; it must come
            // before the focus binding to see it.
            .test_support()
            .w_full()
            .key_context(KEY_CONTEXT)
            .track_focus(&self.focus)
            .on_action(offered!(MoveUp, "up", |editor, window, cx| {
                editor.go(Motion::Up, false, window, cx)
            }))
            .on_action(offered!(MoveDown, "down", |editor, window, cx| {
                editor.go(Motion::Down, false, window, cx)
            }))
            .on_action(offered!(IndentInline, "tab", |editor, window, cx| {
                editor.indent(window, cx)
            }))
            .on_action(offered!(Escape, "escape", |_, _, cx| cx.propagate()))
            .on_action({
                let editor = editor.clone();
                move |enter: &Enter, window: &mut Window, cx: &mut App| {
                    if enter.shift {
                        editor.update(cx, |editor, cx| editor.newline(cx));
                    } else if enter.secondary || !offer(&editor, "enter", window, cx) {
                        editor.update(cx, |editor, cx| {
                            editor.unmark();
                            cx.emit(EditorEvent::Submit);
                        });
                    }
                }
            })
            .on_action({
                let editor = editor.clone();
                move |_: &Paste, window: &mut Window, cx: &mut App| {
                    if let Some(item) = cx.read_from_clipboard() {
                        paste_item(&editor, item, window, cx);
                    }
                }
            })
            .on_action(go!(MoveLeft, Motion::Left, false))
            .on_action(go!(MoveRight, Motion::Right, false))
            .on_action(go!(MoveToPreviousWord, Motion::WordLeft, false))
            .on_action(go!(MoveToNextWord, Motion::WordRight, false))
            .on_action(go!(MoveHome, Motion::RowStart, false))
            .on_action(go!(MoveEnd, Motion::RowEnd, false))
            .on_action(go!(MoveToStartOfLine, Motion::RowStart, false))
            .on_action(go!(MoveToEndOfLine, Motion::RowEnd, false))
            .on_action(go!(MoveToStart, Motion::DocumentStart, false))
            .on_action(go!(MoveToEnd, Motion::DocumentEnd, false))
            .on_action(go!(MovePageUp, Motion::PageUp, false))
            .on_action(go!(MovePageDown, Motion::PageDown, false))
            .on_action(go!(SelectLeft, Motion::Left, true))
            .on_action(go!(SelectRight, Motion::Right, true))
            .on_action(go!(SelectUp, Motion::Up, true))
            .on_action(go!(SelectDown, Motion::Down, true))
            .on_action(go!(SelectToPreviousWordStart, Motion::WordLeft, true))
            .on_action(go!(SelectToNextWordEnd, Motion::WordRight, true))
            .on_action(go!(SelectToStartOfLine, Motion::RowStart, true))
            .on_action(go!(SelectToEndOfLine, Motion::RowEnd, true))
            .on_action(go!(SelectToStart, Motion::DocumentStart, true))
            .on_action(go!(SelectToEnd, Motion::DocumentEnd, true))
            .on_action(erase!(Backspace, Motion::Left))
            .on_action(erase!(Delete, Motion::Right))
            .on_action(erase!(DeleteToPreviousWordStart, Motion::WordLeft))
            .on_action(erase!(DeleteToNextWordEnd, Motion::WordRight))
            .on_action(erase!(DeleteToBeginningOfLine, Motion::RowStart))
            .on_action(erase!(DeleteToEndOfLine, Motion::RowEnd))
            .on_action(cx.listener(|editor, _: &SelectAll, _, cx| editor.select_all(cx)))
            .on_action(cx.listener(|editor, _: &Copy, _, cx| {
                // With nothing selected here, the copy is for text selected elsewhere in
                // the window, such as terminal output above the prompt.
                if !editor.copy(cx) {
                    cx.propagate();
                }
            }))
            .on_action(cx.listener(|editor, _: &Cut, _, cx| editor.cut(cx)))
            .on_action(cx.listener(|editor, _: &Undo, _, cx| editor.undo(cx)))
            .on_action(cx.listener(|editor, _: &Redo, _, cx| editor.redo(cx)))
            .on_action(cx.listener(|editor, _: &Indent, window, cx| editor.indent(window, cx)))
            .on_action(cx.listener(|editor, _: &Outdent, window, cx| editor.outdent(window, cx)))
            .on_action(
                cx.listener(|editor, _: &OutdentInline, window, cx| editor.outdent(window, cx)),
            )
            .on_action(|_: &ShowCharacterPalette, window, _| window.show_character_palette())
            .child(EditorElement { editor })
    }
}

struct EditorElement {
    editor: Entity<RichEditor>,
}

impl Element for EditorElement {
    type RequestLayoutState = ();
    type PrepaintState = Hitbox;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        _: &mut App,
    ) -> (LayoutId, ()) {
        let mut style = Style::default();
        style.size.width = relative(1.).into();
        let editor = self.editor.clone();
        // The height follows from the width, which only the layout pass knows: wrap, then
        // report the height, in the same frame.
        let layout = window.request_measured_layout(style, move |known, available, window, cx| {
            let offered = match available.width {
                AvailableSpace::Definite(width) => Some(f32::from(width)),
                _ => None,
            };
            let known = known.width.map(f32::from);
            editor.update(cx, |editor, _| editor.measure(known, offered, window))
        });
        (layout, ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) -> Hitbox {
        self.editor
            .update(cx, |editor, cx| editor.prepaint(bounds, window, cx));
        window.insert_hitbox(bounds, HitboxBehavior::Normal)
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        hitbox: &mut Hitbox,
        window: &mut Window,
        cx: &mut App,
    ) {
        let focus = self.editor.read(cx).focus.clone();
        window.handle_input(
            &focus,
            ElementInputHandler::new(bounds, self.editor.clone()),
            cx,
        );
        window.set_cursor_style(CursorStyle::IBeam, hitbox);
        self.editor
            .update(cx, |editor, cx| editor.paint(bounds, window, cx));

        window.on_mouse_event({
            let editor = self.editor.clone();
            let hitbox = hitbox.clone();
            move |event: &MouseDownEvent, phase, window, cx| {
                if phase == DispatchPhase::Bubble
                    && event.button == MouseButton::Left
                    && hitbox.is_hovered(window)
                {
                    editor.update(cx, |editor, cx| {
                        editor.mouse_down(event, bounds, window, cx)
                    });
                }
            }
        });
        window.on_mouse_event({
            let editor = self.editor.clone();
            move |event: &MouseMoveEvent, phase, window, cx| {
                if phase == DispatchPhase::Bubble
                    && event.pressed_button == Some(MouseButton::Left)
                    && editor.read(cx).drag.is_some()
                {
                    editor.update(cx, |editor, cx| {
                        editor.mouse_drag(event.position, bounds, window, cx)
                    });
                }
            }
        });
        window.on_mouse_event({
            let editor = self.editor.clone();
            move |event: &MouseUpEvent, phase, window, cx| {
                if phase == DispatchPhase::Bubble
                    && event.button == MouseButton::Left
                    && editor.read(cx).drag.is_some()
                {
                    let clicked =
                        editor.update(cx, |editor, _| editor.mouse_up(event.position, bounds));
                    if let Some((atom, handler)) = clicked {
                        handler(&atom, window, cx);
                    }
                }
            }
        });
        window.on_mouse_event({
            let editor = self.editor.clone();
            let hitbox = hitbox.clone();
            move |event: &ScrollEvent, phase, window, cx| {
                if phase == DispatchPhase::Bubble && hitbox.should_handle_scroll(window) {
                    let line_height = px(editor.read(cx).line_height);
                    let delta = f32::from(event.delta.pixel_delta(line_height).y);
                    if editor.update(cx, |editor, cx| editor.scroll_by(delta, cx)) {
                        cx.stop_propagation();
                    }
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------------------------
// Tests: the Markdown classifier and the atom bookkeeping, which need no window
// ---------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn block(line: &str) -> Block {
        classify(line, false).0.block
    }

    /// The line split where its dressing changes, each piece with its flags.
    fn dressed(line: &str) -> Vec<(&str, u8)> {
        let mut flags = vec![0; line.len()];
        dress_inline(line, 0, &[], &mut flags);
        let mut pieces = Vec::new();
        let mut at = 0;
        while at < line.len() {
            let len = flags[at..]
                .iter()
                .take_while(|flag| **flag == flags[at])
                .count();
            pieces.push((&line[at..at + len], flags[at]));
            at += len;
        }
        pieces
    }

    #[test]
    fn a_heading_needs_a_space_and_a_character() {
        assert_eq!(block("#"), Block::Paragraph);
        assert_eq!(block("# "), Block::Paragraph);
        assert_eq!(block("#Title"), Block::Paragraph);
        assert_eq!(block("# T"), Block::Heading(1));
        assert_eq!(block("## Title"), Block::Heading(2));
        assert_eq!(block("### Title"), Block::Heading(3));
        assert_eq!(block("#### Title"), Block::Paragraph);
        let (class, _) = classify("## Title", false);
        assert_eq!((class.mark, class.content), (0..3, 3));
    }

    #[test]
    fn fences_open_and_close_a_block() {
        let (open, inside) = classify("```rust", false);
        assert_eq!((open.block, inside), (Block::Fence, true));
        let (code, inside) = classify("# not a heading", true);
        assert_eq!((code.block, inside), (Block::Code, true));
        // A fence with a language does not close the block it is in.
        assert_eq!(
            classify("```rust", true),
            (LineClass::plain(Block::Code), true)
        );
        let (close, inside) = classify("```", true);
        assert_eq!((close.block, inside), (Block::Fence, false));
    }

    #[test]
    fn quotes_nest_to_four_and_keep_their_content() {
        let (class, _) = classify("> quoted", false);
        assert_eq!(
            (class.quote, class.quote_end, class.block),
            (1, 2, Block::Paragraph)
        );
        let (class, _) = classify("> > ## deep", false);
        assert_eq!(
            (class.quote, class.block, class.mark),
            (2, Block::Heading(2), 4..7)
        );
        let (class, _) = classify(">>>>>> six", false);
        assert_eq!(class.quote, 4);
    }

    #[test]
    fn lists_rules_and_task_boxes() {
        for line in [
            "- item",
            "* item",
            "+ item",
            "1. item",
            "12) item",
            "  - nested",
        ] {
            assert_eq!(block(line), Block::List, "{line}");
        }
        for line in ["-item", "1.item", "-", "1x. item"] {
            assert_ne!(block(line), Block::List, "{line}");
        }
        for line in ["---", "***", "___", "- - -"] {
            assert_eq!(block(line), Block::Rule, "{line}");
        }
        assert_eq!(block("--"), Block::Paragraph);
        let (class, _) = classify("- [x] done", false);
        assert_eq!((class.mark, class.task, class.content), (0..1, 2..5, 6));
        let (class, _) = classify("3. [ ] todo", false);
        assert_eq!((class.mark, class.task, class.content), (0..2, 3..6, 7));
        let (class, _) = classify("- [link](https://a.b)", false);
        assert_eq!(class.task, 0..0);
    }

    #[test]
    fn inline_markers_stay_and_are_dimmed() {
        assert_eq!(
            dressed("a **b** c"),
            [("a ", 0), ("**", DIM), ("b", BOLD), ("**", DIM), (" c", 0)]
        );
        assert_eq!(
            dressed("*i* _j_"),
            [
                ("*", DIM),
                ("i", ITALIC),
                ("*", DIM),
                (" ", 0),
                ("_", DIM),
                ("j", ITALIC),
                ("_", DIM)
            ]
        );
        assert_eq!(dressed("~~s~~"), [("~~", DIM), ("s", STRIKE), ("~~", DIM)]);
        assert_eq!(
            dressed("`x*y*`"),
            [("`", CODE | DIM), ("x*y*", CODE), ("`", CODE | DIM)]
        );
        assert_eq!(
            dressed("\\*no\\*"),
            [("\\", DIM), ("*no", 0), ("\\", DIM), ("*", 0)]
        );
    }

    #[test]
    fn inline_styles_nest() {
        assert_eq!(
            dressed("**a *b* c**"),
            [
                ("**", DIM),
                ("a ", BOLD),
                ("*", BOLD | DIM),
                ("b", BOLD | ITALIC),
                ("*", BOLD | DIM),
                (" c", BOLD),
                ("**", DIM)
            ]
        );
        assert_eq!(
            dressed("***x***"),
            [
                ("**", DIM),
                ("*", BOLD | DIM),
                ("x", BOLD | ITALIC),
                ("*", BOLD | DIM),
                ("**", DIM)
            ]
        );
        assert_eq!(
            dressed("*a **b** c*"),
            [
                ("*", DIM),
                ("a ", ITALIC),
                ("**", ITALIC | DIM),
                ("b", ITALIC | BOLD),
                ("**", ITALIC | DIM),
                (" c", ITALIC),
                ("*", DIM)
            ]
        );
    }

    #[test]
    fn unpaired_markers_are_plain_text() {
        assert_eq!(dressed("2 * 3 * 4"), [("2 * 3 * 4", 0)]);
        assert_eq!(dressed("snake_case_name"), [("snake_case_name", 0)]);
        assert_eq!(dressed("**open"), [("**open", 0)]);
        assert_eq!(dressed("a ` b"), [("a ` b", 0)]);
    }

    #[test]
    fn links_and_bare_urls() {
        assert_eq!(
            dressed("[t](https://a.b) x"),
            [("[", DIM), ("t", LINK), ("](https://a.b)", DIM), (" x", 0)]
        );
        assert_eq!(
            dressed("see https://a.b/c_d."),
            [("see ", 0), ("https://a.b/c_d", LINK), (".", 0)]
        );
        assert_eq!(dressed("[not a link] (x)"), [("[not a link] (x)", 0)]);
    }

    #[test]
    fn atom_literals_are_not_markdown() {
        let line = "*a [Image 1] b*";
        let mut flags = vec![0; line.len()];
        dress_inline(line, 0, &[3..12], &mut flags);
        assert_eq!(flags[0], DIM);
        assert!(flags[3..12].iter().all(|flag| *flag == ITALIC));
        assert_eq!(flags[14], DIM);

        let line = "_x @a_b y_";
        let mut flags = vec![0; line.len()];
        dress_inline(line, 0, &[3..7], &mut flags);
        assert_eq!((flags[0], flags[5], flags[9]), (DIM, ITALIC, DIM));
    }

    fn chip() -> Option<NewAtom> {
        Some(NewAtom {
            id: "chip".into(),
            label: "rionya".into(),
            kind: AtomKind::Chip {
                icon: "monitor",
                note: SharedString::default(),
            },
        })
    }

    fn picture(id: &str) -> Option<NewAtom> {
        Some(NewAtom {
            id: id.to_string().into(),
            label: "Image".into(),
            kind: AtomKind::Image {
                source: Arc::new(gpui::Image::empty()),
                width: 10,
                height: 10,
            },
        })
    }

    fn buffer(text: &str) -> Buffer {
        let mut buffer = Buffer::default();
        buffer.load(Document {
            text: text.into(),
            atoms: Vec::new(),
        });
        buffer
    }

    fn ranges(buffer: &Buffer) -> Vec<Range<usize>> {
        buffer.atoms.iter().map(|atom| atom.range.clone()).collect()
    }

    /// Every atom's range must cover exactly the literal it was inserted with.
    fn literals(buffer: &Buffer) -> Vec<&str> {
        buffer
            .atoms
            .iter()
            .map(|atom| &buffer.text[atom.range.clone()])
            .collect()
    }

    #[test]
    fn atoms_follow_edits_around_them() {
        let now = Instant::now();
        let mut buffer = buffer("hi  there");
        buffer.edit(3..3, "@rionya", chip(), EditKind::Other, now);
        assert_eq!(buffer.text, "hi @rionya there");
        assert_eq!(ranges(&buffer), [3..10]);
        assert_eq!(buffer.head, 10);

        buffer.edit(0..0, ">> ", None, EditKind::Other, now);
        assert_eq!(ranges(&buffer), [6..13]);
        buffer.edit(14..19, "you", None, EditKind::Other, now);
        assert_eq!(ranges(&buffer), [6..13]);
        // Typing at either edge stays outside the atom.
        buffer.edit(6..6, "x", None, EditKind::Other, now);
        buffer.edit(14..14, "y", None, EditKind::Other, now);
        assert_eq!(buffer.text, ">> hi x@rionyay you");
        assert_eq!(literals(&buffer), ["@rionya"]);
    }

    #[test]
    fn an_atom_is_one_character_to_the_caret() {
        let now = Instant::now();
        let mut buffer = buffer("a b");
        buffer.edit(2..2, "@rionya", chip(), EditKind::Other, now);
        assert_eq!(buffer.left(9), 2);
        assert_eq!(buffer.right(2), 9);
        assert_eq!(buffer.word_left(9), 2);
        assert_eq!(buffer.word_at(5), 2..9);
        // A position inside snaps out, a range across it grows to cover it.
        assert_eq!((buffer.fix(5, false), buffer.fix(5, true)), (2, 9));
        assert_eq!(buffer.cover(1..4), 1..9);

        buffer.head = 9;
        buffer.anchor = 9;
        assert!(buffer.erase_back(now));
        assert_eq!(buffer.text, "a b");
        assert!(buffer.atoms.is_empty());
    }

    #[test]
    fn undo_and_redo_restore_atoms_with_their_ranges() {
        let now = Instant::now();
        let mut buffer = buffer("say ");
        buffer.edit(4..4, "@rionya", chip(), EditKind::Other, now);
        buffer.edit(0..0, "well, ", None, EditKind::Other, now);
        buffer.edit(6..17, "", None, EditKind::Other, now);
        assert_eq!(buffer.text, "well, ");
        assert!(buffer.atoms.is_empty());

        assert!(buffer.undo());
        assert_eq!(buffer.text, "well, say @rionya");
        assert_eq!(
            (ranges(&buffer), literals(&buffer)),
            (vec![10..17], vec!["@rionya"])
        );
        assert!(buffer.undo());
        assert_eq!(ranges(&buffer), [4..11]);
        assert!(buffer.undo());
        assert_eq!(buffer.text, "say ");
        assert!(buffer.atoms.is_empty());
        assert!(!buffer.undo());

        assert!(buffer.redo());
        assert!(buffer.redo());
        assert_eq!(
            (buffer.text.as_str(), ranges(&buffer)),
            ("well, say @rionya", vec![10..17])
        );
        assert!(buffer.redo());
        assert!(buffer.atoms.is_empty());
        assert!(!buffer.redo());
    }

    #[test]
    fn typing_coalesces_within_a_second_only() {
        let start = Instant::now();
        let mut buffer = buffer("");
        for (index, letter) in ["a", "b", "c"].into_iter().enumerate() {
            let at = start + Duration::from_millis(300 * index as u64);
            buffer.edit(index..index, letter, None, EditKind::Typing, at);
        }
        let late = start + Duration::from_secs(5);
        buffer.edit(3..3, "d", None, EditKind::Typing, late);
        assert_eq!(buffer.undo.len(), 2);
        buffer.undo();
        assert_eq!(buffer.text, "abc");
        buffer.undo();
        assert_eq!(buffer.text, "");
        buffer.redo();
        assert_eq!((buffer.text.as_str(), buffer.head), ("abc", 3));

        // Moving the caret ends the run even when the next key comes at once.
        buffer.seal();
        buffer.edit(3..3, "e", None, EditKind::Typing, late);
        buffer.undo();
        assert_eq!(buffer.text, "abc");
    }

    #[test]
    fn a_run_of_backspaces_is_one_step() {
        let now = Instant::now();
        let mut buffer = buffer("hello @");
        buffer.edit(7..7, "rionya", chip(), EditKind::Other, now);
        buffer.seal();
        for _ in 0..3 {
            buffer.erase_back(now);
        }
        assert_eq!(buffer.text, "hello");
        buffer.undo();
        assert_eq!(
            (buffer.text.as_str(), ranges(&buffer)),
            ("hello @rionya", vec![7..13])
        );
    }

    #[test]
    fn a_composition_is_one_step() {
        let now = Instant::now();
        let mut buffer = buffer("x");
        buffer.edit(1..1, "k", None, EditKind::Compose, now);
        buffer.edit(1..2, "か", None, EditKind::Compose, now);
        buffer.edit(1..4, "かん", None, EditKind::Compose, now);
        buffer.edit(1..7, "漢", None, EditKind::Compose, now);
        assert_eq!((buffer.text.as_str(), buffer.undo.len()), ("x漢", 1));
        buffer.undo();
        assert_eq!(buffer.text, "x");

        // A cancelled composition leaves no step behind.
        buffer.edit(1..1, "n", None, EditKind::Compose, now);
        buffer.edit(1..2, "", None, EditKind::Compose, now);
        buffer.seal();
        assert_eq!((buffer.text.as_str(), buffer.undo.len()), ("x", 0));
    }

    #[test]
    fn turning_typed_text_into_an_atom_is_a_step() {
        let now = Instant::now();
        let mut buffer = buffer("hi @rionya");
        buffer.edit(3..10, "@rionya", chip(), EditKind::Other, now);
        buffer.seal();
        assert_eq!(
            (buffer.text.as_str(), ranges(&buffer)),
            ("hi @rionya", vec![3..10])
        );
        assert!(buffer.undo());
        assert_eq!(buffer.text, "hi @rionya");
        assert!(buffer.atoms.is_empty());
    }

    #[test]
    fn a_picture_takes_a_row_of_its_own() {
        let now = Instant::now();
        let mut buffer = buffer("hello world");
        buffer.edit(5..5, "[Image 1]", picture("one"), EditKind::Other, now);
        assert_eq!(buffer.text, "hello\n[Image 1]\n world");
        assert_eq!((ranges(&buffer), buffer.head), (vec![6..15], 15));
        // A second picture joins the first on its row.
        buffer.edit(15..15, "[Image 2]", picture("two"), EditKind::Other, now);
        assert_eq!(buffer.text, "hello\n[Image 1][Image 2]\n world");
        assert_eq!(literals(&buffer), ["[Image 1]", "[Image 2]"]);
        // Typing next to a picture starts a line instead.
        buffer.edit(24..24, "x", None, EditKind::Typing, now);
        assert_eq!(
            (buffer.text.as_str(), buffer.head),
            ("hello\n[Image 1][Image 2]\nx\n world", 26)
        );
        buffer.edit(6..6, "y", None, EditKind::Typing, now);
        assert_eq!(
            (buffer.text.as_str(), buffer.head),
            ("hello\ny\n[Image 1][Image 2]\nx\n world", 7)
        );
        assert_eq!(literals(&buffer), ["[Image 1]", "[Image 2]"]);
    }

    #[test]
    fn deleting_never_joins_text_and_picture() {
        let now = Instant::now();
        let mut buffer = buffer("abc");
        buffer.edit(3..3, "[Image 1]", picture("one"), EditKind::Other, now);
        buffer.edit(13..13, "def", None, EditKind::Other, now);
        assert_eq!(buffer.text, "abc\n[Image 1]\ndef");
        let steps = buffer.undo.len();

        // Backspace at the start of the picture's row only moves the caret up.
        (buffer.anchor, buffer.head) = (4, 4);
        assert!(!buffer.erase_back(now));
        assert_eq!(
            (buffer.text.as_str(), buffer.head, buffer.undo.len()),
            ("abc\n[Image 1]\ndef", 3, steps)
        );
        // Backspace at the start of the text below stops behind the picture, then removes it.
        (buffer.anchor, buffer.head) = (14, 14);
        assert!(!buffer.erase_back(now));
        assert_eq!(buffer.head, 13);
        assert!(buffer.erase_back(now));
        assert_eq!(
            (buffer.text.as_str(), buffer.atoms.len()),
            ("abc\n\ndef", 0)
        );
        buffer.undo();
        assert_eq!(
            (buffer.text.as_str(), ranges(&buffer)),
            ("abc\n[Image 1]\ndef", vec![4..13])
        );

        // Delete at the end of the text above takes the picture, not just the break.
        (buffer.anchor, buffer.head) = (3, 3);
        assert!(buffer.erase_forward(now));
        assert_eq!(
            (buffer.text.as_str(), buffer.head, buffer.atoms.len()),
            ("abc\ndef", 3, 0)
        );
    }

    #[test]
    fn loading_drops_stale_atoms_and_separates_pictures() {
        let atom = |range: Range<usize>, kind: Option<NewAtom>| Atom {
            id: "id".into(),
            label: "label".into(),
            range,
            kind: kind.unwrap().kind,
        };
        let mut buffer = Buffer::default();
        buffer.load(Document {
            text: "a[Image 1]b @x".into(),
            atoms: vec![
                atom(12..14, chip()),
                atom(1..10, picture("one")),
                atom(9..13, chip()),
                atom(20..30, chip()),
            ],
        });
        assert_eq!(buffer.text, "a\n[Image 1]\nb @x");
        assert_eq!(literals(&buffer), ["[Image 1]", "@x"]);
        assert_eq!(buffer.head, buffer.text.len());

        // An atom cannot span a line break.
        buffer.load(Document {
            text: "a\nb".into(),
            atoms: vec![atom(0..3, chip())],
        });
        assert!(buffer.atoms.is_empty());
    }

    #[test]
    fn clusters_and_words() {
        let text = "e\u{301}🇯🇵👍🏽x";
        assert_eq!(next_cluster(text, 0), 3);
        assert_eq!(next_cluster(text, 3), 11);
        assert_eq!(next_cluster(text, 11), 19);
        assert_eq!(previous_cluster(text, 19), 11);
        assert_eq!(previous_cluster(text, 11), 3);
        assert_eq!(previous_cluster(text, 3), 0);

        let buffer = buffer("one two, three\nfour");
        assert_eq!(buffer.word_right(0), 3);
        assert_eq!(buffer.word_right(3), 7);
        assert_eq!(buffer.word_left(14), 9);
        assert_eq!(buffer.word_left(15), 9);
        assert_eq!(buffer.word_at(5), 4..7);
        assert_eq!(buffer.word_at(7), 7..8);
        assert_eq!(buffer.line_at(16), 15..19);
    }

    #[test]
    fn utf16_offsets_round_trip() {
        let text = "a😀é";
        assert_eq!(offset_to_utf16(text, 5), 3);
        assert_eq!(utf16_to_offset(text, 3), 5);
        assert_eq!(utf16_to_offset(text, 99), text.len());
        assert_eq!(normalize("a\r\nb\rc"), "a\nb\nc");
    }

    #[test]
    fn the_blink_is_still_between_its_fades() {
        assert_eq!(blink(0.3), (1., false));
        assert_eq!(blink(BLINK_REST + 0.2 * BLINK_CYCLE), (1., false));
        let (opacity, fading) = blink(BLINK_REST + 0.5 * BLINK_CYCLE);
        assert!(fading && opacity < 1. && opacity > BLINK_LOW);
        assert_eq!(blink(BLINK_REST + 0.75 * BLINK_CYCLE), (BLINK_LOW, false));
        assert!(blink(BLINK_REST + 1.95 * BLINK_CYCLE).1);

        // The timer sleeps to the start of each fade.
        let close = |a: f32, b: f32| (a - b).abs() < 1e-3;
        assert!(close(next_fade(0.), BLINK_REST + 0.45 * BLINK_CYCLE));
        assert!(close(
            next_fade(BLINK_REST + 0.5 * BLINK_CYCLE),
            0.4 * BLINK_CYCLE
        ));
        assert!(close(
            next_fade(BLINK_REST + 0.95 * BLINK_CYCLE),
            0.5 * BLINK_CYCLE
        ));
    }

    #[test]
    fn easing_runs_from_zero_to_one() {
        for curve in [ease_glide, ease_css] {
            assert_eq!((curve(0.), curve(1.)), (0., 1.));
            let mut last = 0.;
            for step in 1..=20 {
                let value = curve(step as f32 / 20.);
                assert!(value >= last && value <= 1.0001);
                last = value;
            }
        }
        // The glide is front-loaded: most of the way there in a third of the time.
        assert!(ease_glide(0.33) > 0.7);
    }
}
