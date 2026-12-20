//! Colour for code and logs: one tokenizer for Torque Script (and the shell
//! lines it accepts), one for JSON, and the `%ROOT%` stand-in that replaces
//! the long path of the working root wherever a log is shown.
use crate::style::*;
use gpui::{base::SelectableText, component::tooltip::Tooltip, *};
use std::{borrow::Cow, ops::Range};

/// How the working root is written in Torque Script, and shown in logs.
pub const ROOT: &str = "%ROOT%";

const KEYWORDS: [&str; 14] = [
    "if", "then", "elif", "else", "fi", "for", "in", "while", "until", "do", "done", "break",
    "continue", "exit",
];
const BUILTINS: [&str; 20] = [
    "cd", "pwd", "ls", "echo", "cat", "write", "append", "mkdir", "rm", "cp", "mv", "touch",
    "which", "env", "export", "set", "test", "true", "false", "sleep",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// The program a simple command runs.
    Command,
    /// A command Torque Script translates for the device.
    Builtin,
    Keyword,
    Flag,
    String,
    Variable,
    Operator,
    Comment,
    Number,
    Path,
    /// `NAME=` in front of a value.
    Assign,
    /// `%ROOT%`.
    Root,
    /// JSON only: an object key, `true`/`false`/`null`, and brackets and commas.
    Key,
    Literal,
    Punct,
}

impl Kind {
    pub fn color(self) -> u32 {
        match self {
            Kind::Command => ACCENT,
            Kind::Builtin => MINT,
            Kind::Keyword | Kind::Operator | Kind::Literal => 0xff6fae,
            Kind::Flag => AMBER,
            Kind::String => 0x9de8c0,
            Kind::Variable | Kind::Assign => 0xc9a8ff,
            Kind::Comment | Kind::Punct => FAINT,
            Kind::Number => 0xff8f6b,
            Kind::Path | Kind::Key => 0x8fc7ff,
            Kind::Root => CYAN,
        }
    }
    /// `%ROOT%` sits on a tint, so it reads as something put there for a path
    /// rather than text that was printed.
    pub fn style(self) -> HighlightStyle {
        HighlightStyle {
            color: Some(rgb(self.color()).into()),
            background_color: (self == Kind::Root).then(|| rgba((CYAN << 8) | 0x24).into()),
            ..Default::default()
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Torque Script
// ---------------------------------------------------------------------------------------------

/// What ends the stretch of script being read.
#[derive(Clone, Copy, PartialEq)]
enum End {
    Input,
    /// The `)` of a `$(…)`.
    Paren,
    /// The closing backtick.
    Tick,
}

struct Lexer<'a> {
    src: &'a str,
    bytes: &'a [u8],
    at: usize,
    /// Inside backticks, where the next backtick closes instead of opening.
    tick: bool,
    /// Plain stretches of a word are pushed without a kind until the whole
    /// word is known.
    out: Vec<(Range<usize>, Option<Kind>)>,
}

fn name_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// The length of `NAME=` or `NAME+=` at the start of `word`.
fn assignment(word: &str) -> Option<usize> {
    let bytes = word.as_bytes();
    if !bytes.first()?.is_ascii_alphabetic() && bytes[0] != b'_' {
        return None;
    }
    let name = bytes.iter().take_while(|b| name_byte(**b)).count();
    match bytes.get(name..)? {
        [b'=', ..] => Some(name + 1),
        [b'+', b'=', ..] => Some(name + 2),
        _ => None,
    }
}

fn number(word: &str) -> bool {
    let digits = word.bytes().filter(u8::is_ascii_digit).count();
    let dots = word.bytes().filter(|b| *b == b'.').count();
    digits > 0
        && dots <= 1
        && digits + dots == word.len()
        && !word.starts_with('.')
        && !word.ends_with('.')
}

fn path(word: &str) -> bool {
    if matches!(word, "." | "..") || word.starts_with('~') || word.contains(['/', '\\']) {
        return true;
    }
    // A bare file name: something, a dot, a short extension with a letter in it.
    word.rsplit_once('.').is_some_and(|(stem, extension)| {
        !stem.is_empty()
            && !stem.ends_with('.')
            && (1..=5).contains(&extension.len())
            && extension.bytes().all(|b| b.is_ascii_alphanumeric())
            && extension.bytes().any(|b| b.is_ascii_alphabetic())
    })
}

impl Lexer<'_> {
    fn peek(&self, ahead: usize) -> Option<u8> {
        self.bytes.get(self.at + ahead).copied()
    }
    fn push(&mut self, range: Range<usize>, kind: Kind) {
        if !range.is_empty() {
            self.out.push((range, Some(kind)));
        }
    }
    fn take(&mut self, len: usize, kind: Kind) {
        let end = (self.at + len).min(self.bytes.len());
        self.push(self.at..end, kind);
        self.at = end;
    }
    /// Gives every plain stretch from `from` on the kind of the word it is in.
    fn paint(&mut self, from: usize, kind: Kind) {
        for (_, slot) in &mut self.out[from..] {
            slot.get_or_insert(kind);
        }
    }
    /// The length of a `<` or `>` redirection starting `ahead` bytes on:
    /// `>`, `>>`, `<<<`, `>|`, and a descriptor after it as in `>&2`.
    fn angle(&self, ahead: usize) -> usize {
        let at = self.at + ahead;
        let b = self.bytes[at];
        let get = |i: usize| self.bytes.get(i).copied();
        let mut len = 1;
        if get(at + 1) == Some(b) {
            len = if b == b'<' && get(at + 2) == Some(b) {
                3
            } else {
                2
            };
        } else if b == b'>' && get(at + 1) == Some(b'|') {
            len = 2;
        }
        if get(at + len) == Some(b'&') {
            let target = self.bytes[at + len + 1..]
                .iter()
                .take_while(|b| b.is_ascii_digit() || **b == b'-')
                .count();
            if target > 0 {
                len += 1 + target;
            }
        }
        len
    }

    fn script(&mut self, end: End) {
        // Whether the next word names what to run.
        let mut command = true;
        // After `for`: 1 while its variable is due, 2 while `in` is.
        let mut naming = 0u8;
        let mut depth = 0usize;
        while let Some(b) = self.peek(0) {
            match b {
                b' ' | b'\t' | b'\r' => self.at += 1,
                b'\n' => {
                    self.at += 1;
                    command = true;
                    naming = 0;
                }
                b'\\' if self.peek(1) == Some(b'\n') => self.at += 2,
                b'#' => {
                    let line = self.src[self.at..]
                        .find('\n')
                        .unwrap_or(self.src.len() - self.at);
                    self.take(line, Kind::Comment);
                }
                b'`' if end == End::Tick => return,
                b')' if end == End::Paren && depth == 0 => return,
                b'(' => {
                    self.take(1, Kind::Operator);
                    depth += 1;
                    command = true;
                }
                b')' => {
                    self.take(1, Kind::Operator);
                    depth = depth.saturating_sub(1);
                    command = false;
                }
                b'<' | b'>' => self.take(self.angle(0), Kind::Operator),
                b';' | b'|' | b'&' => {
                    let next = self.peek(1);
                    if b == b'&' && next == Some(b'>') {
                        // `&>file` sends both streams to a file: a redirection.
                        self.take(1 + self.angle(1), Kind::Operator);
                        continue;
                    }
                    let double = next == Some(b) || (b == b'|' && next == Some(b'&'));
                    self.take(if double { 2 } else { 1 }, Kind::Operator);
                    command = true;
                    naming = 0;
                }
                _ => {
                    let digits = self.bytes[self.at..]
                        .iter()
                        .take_while(|b| b.is_ascii_digit())
                        .count();
                    if digits > 0 && matches!(self.peek(digits), Some(b'<' | b'>')) {
                        self.take(digits + self.angle(digits), Kind::Operator);
                    } else {
                        command = self.word(command, &mut naming);
                    }
                }
            }
        }
    }

    /// Reads one word and returns whether the word after it is a command name.
    fn word(&mut self, command: bool, naming: &mut u8) -> bool {
        let start = self.at;
        let first = self.out.len();
        let mut plain = start;
        while let Some(b) = self.peek(0) {
            let opens = match b {
                b' ' | b'\t' | b'\r' | b'\n' | b';' | b'|' | b'&' | b'<' | b'>' | b'(' | b')' => {
                    break;
                }
                b'`' if self.tick => break,
                b'\\' => {
                    self.at = (self.at + 2).min(self.bytes.len());
                    continue;
                }
                b'\'' | b'"' | b'`' => true,
                b'$' => self.expands(),
                _ => false,
            };
            if !opens {
                self.at += 1;
                continue;
            }
            if plain < self.at {
                self.out.push((plain..self.at, None));
            }
            match b {
                b'\'' => {
                    let close = self.src[self.at + 1..].find('\'');
                    let len = close.map_or(self.bytes.len() - self.at, |close| close + 2);
                    self.take(len, Kind::String);
                }
                b'"' => self.double(),
                b'`' => self.ticks(),
                _ => self.dollar(),
            }
            plain = self.at;
        }
        if plain < self.at {
            self.out.push((plain..self.at, None));
        }
        let text = &self.src[start..self.at];
        let whole = self.out.len() == first + 1 && self.out[first].1.is_none();
        // The plain stretch the word opens with, if it opens with one.
        let lead = self.out[first..]
            .first()
            .filter(|(range, kind)| kind.is_none() && range.start == start)
            .map(|(range, _)| range.clone());

        if *naming == 1 {
            *naming = 2;
            self.paint(first, Kind::Variable);
            return false;
        }
        if std::mem::take(naming) == 2 && text == "in" {
            self.paint(first, Kind::Keyword);
            return false;
        }
        if command && whole {
            if matches!(text, "!" | "{" | "}") {
                self.paint(first, Kind::Operator);
                return text != "}";
            }
            if KEYWORDS.contains(&text) {
                self.paint(first, Kind::Keyword);
                if text == "for" {
                    *naming = 1;
                }
                return matches!(
                    text,
                    "if" | "elif" | "while" | "until" | "then" | "else" | "do"
                );
            }
        }
        if let Some(lead) = &lead {
            let head = &self.src[lead.clone()];
            // `-x` and `--long`, up to the `=` a value follows; `NAME=` anywhere.
            let cut = if !command && head.len() > 1 && head.starts_with('-') {
                Some((head.find('=').unwrap_or(head.len()), Kind::Flag))
            } else {
                assignment(head).map(|len| (len, Kind::Assign))
            };
            if let Some((len, kind)) = cut {
                self.out[first] = (lead.start..lead.start + len, Some(kind));
                let mut rest = first + 1;
                if len < head.len() {
                    // The `=` after a flag belongs to neither side.
                    let skip = usize::from(kind == Kind::Flag);
                    if len + skip < head.len() {
                        self.out
                            .insert(rest, (lead.start + len + skip..lead.end, None));
                    }
                } else if kind == Kind::Flag {
                    rest = self.out.len();
                }
                self.values(rest);
                // A command still follows `NAME=value` in front of it.
                return command && kind == Kind::Assign;
            }
        }
        if command {
            let builtin = whole && BUILTINS.contains(&text);
            self.paint(
                first,
                if builtin {
                    Kind::Builtin
                } else {
                    Kind::Command
                },
            );
            return false;
        }
        self.values(first);
        false
    }

    /// Decides what the plain stretches of an argument are: a number or a path
    /// when it is all there is, a path when the pieces around quotes and
    /// variables have separators in them.
    fn values(&mut self, from: usize) {
        let src = self.src;
        let kind = match &self.out[from..] {
            [(range, None)] => {
                let text = &src[range.clone()];
                if number(text) {
                    Some(Kind::Number)
                } else if path(text) {
                    Some(Kind::Path)
                } else {
                    None
                }
            }
            parts => parts
                .iter()
                .any(|(range, kind)| kind.is_none() && src[range.clone()].contains(['/', '\\']))
                .then_some(Kind::Path),
        };
        if let Some(kind) = kind {
            self.paint(from, kind);
        }
    }

    /// Whether the `$` here starts a variable or a substitution.
    fn expands(&self) -> bool {
        self.peek(1).is_some_and(|b| {
            name_byte(b) || matches!(b, b'(' | b'{' | b'?' | b'#' | b'@' | b'*' | b'!' | b'$')
        })
    }

    fn dollar(&mut self) {
        match (self.peek(1), self.peek(2)) {
            (Some(b'('), Some(b'(')) => {
                self.take(3, Kind::Variable);
                self.arithmetic();
            }
            (Some(b'('), _) => {
                self.take(2, Kind::Variable);
                let tick = std::mem::take(&mut self.tick);
                self.script(End::Paren);
                self.tick = tick;
                if self.peek(0) == Some(b')') {
                    self.take(1, Kind::Variable);
                }
            }
            (Some(b'{'), _) => {
                let mut depth = 0usize;
                let mut len = self.bytes.len() - self.at;
                for (i, b) in self.bytes[self.at..].iter().enumerate() {
                    match b {
                        b'{' => depth += 1,
                        b'}' if depth == 1 => {
                            len = i + 1;
                            break;
                        }
                        b'}' => depth -= 1,
                        _ => {}
                    }
                }
                self.take(len, Kind::Variable);
            }
            (Some(b), _) if b.is_ascii_alphabetic() || b == b'_' => {
                let name = self.bytes[self.at + 1..]
                    .iter()
                    .take_while(|b| name_byte(**b))
                    .count();
                self.take(1 + name, Kind::Variable);
            }
            // `$?`, `$1`, `$@` and their like.
            _ => self.take(2, Kind::Variable),
        }
    }

    /// The inside of `$((…))`, through its closing `))`.
    fn arithmetic(&mut self) {
        let mut depth = 0usize;
        while let Some(b) = self.peek(0) {
            match b {
                b')' if depth == 0 && self.peek(1) == Some(b')') => {
                    return self.take(2, Kind::Variable);
                }
                b'(' => {
                    depth += 1;
                    self.take(1, Kind::Operator);
                }
                b')' => {
                    depth = depth.saturating_sub(1);
                    self.take(1, Kind::Operator);
                }
                b'$' if self.expands() => self.dollar(),
                b if b.is_ascii_digit() => {
                    let len = self.bytes[self.at..]
                        .iter()
                        .take_while(|b| b.is_ascii_alphanumeric() || **b == b'.')
                        .count();
                    self.take(len, Kind::Number);
                }
                b if name_byte(b) => {
                    let len = self.bytes[self.at..]
                        .iter()
                        .take_while(|b| name_byte(**b))
                        .count();
                    self.take(len, Kind::Variable);
                }
                b if b.is_ascii_punctuation() => self.take(1, Kind::Operator),
                _ => self.at += 1,
            }
        }
    }

    /// A double-quoted string: text, with the variables and substitutions in
    /// it coloured as what they are.
    fn double(&mut self) {
        let mut from = self.at;
        self.at += 1;
        while let Some(b) = self.peek(0) {
            match b {
                b'"' => {
                    self.at += 1;
                    break;
                }
                b'\\' => self.at = (self.at + 2).min(self.bytes.len()),
                b'`' if self.tick => break,
                b'$' | b'`' if b == b'`' || self.expands() => {
                    self.push(from..self.at, Kind::String);
                    if b == b'`' {
                        self.ticks();
                    } else {
                        self.dollar();
                    }
                    from = self.at;
                }
                _ => self.at += 1,
            }
        }
        self.push(from..self.at, Kind::String);
    }

    fn ticks(&mut self) {
        self.take(1, Kind::Variable);
        let tick = std::mem::replace(&mut self.tick, true);
        self.script(End::Tick);
        self.tick = tick;
        if self.peek(0) == Some(b'`') {
            self.take(1, Kind::Variable);
        }
    }
}

/// The coloured stretches of Torque Script, in order; anything not listed is
/// plain text. Never fails: an unfinished quote or substitution runs to the end.
pub fn shell(source: &str) -> Vec<(Range<usize>, Kind)> {
    let mut lexer = Lexer {
        src: source,
        bytes: source.as_bytes(),
        at: 0,
        tick: false,
        out: Vec::new(),
    };
    lexer.script(End::Input);
    let tokens = lexer
        .out
        .into_iter()
        .filter_map(|(range, kind)| Some((range, kind?)))
        .collect();
    with_roots(source, tokens)
}

// ---------------------------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------------------------

/// The coloured stretches of JSON. Lenient, since tool input may be cut short.
pub fn json(source: &str) -> Vec<(Range<usize>, Kind)> {
    let bytes = source.as_bytes();
    let mut out = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        let start = at;
        match bytes[at] {
            b'"' => {
                at += 1;
                while at < bytes.len() && bytes[at] != b'"' {
                    at += if bytes[at] == b'\\' { 2 } else { 1 };
                }
                at = (at + 1).min(bytes.len());
                let key = bytes[at..].iter().find(|b| !b.is_ascii_whitespace()) == Some(&b':');
                out.push((start..at, if key { Kind::Key } else { Kind::String }));
            }
            b'-' | b'0'..=b'9' => {
                at += 1;
                while at < bytes.len()
                    && matches!(bytes[at], b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-')
                {
                    at += 1;
                }
                out.push((start..at, Kind::Number));
            }
            b'{' | b'}' | b'[' | b']' | b',' | b':' => {
                at += 1;
                out.push((start..at, Kind::Punct));
            }
            b if b.is_ascii_alphabetic() => {
                while at < bytes.len() && bytes[at].is_ascii_alphabetic() {
                    at += 1;
                }
                if matches!(&source[start..at], "true" | "false" | "null") {
                    out.push((start..at, Kind::Literal));
                }
            }
            _ => at += 1,
        }
    }
    with_roots(source, out)
}

// ---------------------------------------------------------------------------------------------
// %ROOT%
// ---------------------------------------------------------------------------------------------

/// Where `%ROOT%` stands in the shown text, and the path it replaced.
#[derive(Debug, PartialEq)]
pub struct Mark {
    pub shown: Range<usize>,
    pub real: Range<usize>,
}

/// Text with the working root swapped for `%ROOT%`.
pub struct Rooted<'a> {
    pub text: Cow<'a, str>,
    pub marks: Vec<Mark>,
}

/// Where the spelling `root` of the working root ends, if it starts at `at`.
/// The path must stand on its own: `/tmp/x` is not in `/tmp/xy` or `a/tmp/x`.
fn root_at(text: &[u8], at: usize, root: &str) -> Option<usize> {
    let root = root.trim_end_matches(['/', '\\']).as_bytes();
    // A root as short as `/` or `C:` would swallow every path there is.
    if root.len() < 3 {
        return None;
    }
    let part = |b: u8| name_byte(b) || b == b'-' || b >= 0x80;
    if at > 0 && (part(text[at - 1]) || text[at - 1] == b'.') {
        return None;
    }
    // Windows spells one path many ways: either slash, any case, and in JSON
    // every backslash twice.
    let windows = root.contains(&b'\\') || root[1] == b':';
    let mut end = at;
    for &want in root {
        let have = *text.get(end)?;
        if windows && matches!(want, b'/' | b'\\') {
            match have {
                b'/' => end += 1,
                b'\\' if text.get(end + 1) == Some(&b'\\') => end += 2,
                b'\\' => end += 1,
                _ => return None,
            }
        } else if have == want || (windows && have.eq_ignore_ascii_case(&want)) {
            end += 1;
        } else {
            return None;
        }
    }
    match (text.get(end), text.get(end + 1)) {
        (Some(&next), _) if part(next) => None,
        // `root.bak` is another folder; `root.` ends a sentence.
        (Some(b'.'), Some(&after)) if part(after) || after == b'.' => None,
        _ => Some(end),
    }
}

/// Replaces every spelling of the working root in `text` with `%ROOT%`.
/// `roots` is the list the engine sends; the longest that fits wins.
pub fn unroot<'a>(text: &'a str, roots: &[String]) -> Rooted<'a> {
    let bytes = text.as_bytes();
    let mut shown = String::new();
    let mut marks = Vec::new();
    let (mut kept, mut at) = (0, 0);
    while at < bytes.len() && !roots.is_empty() {
        let Some(end) = roots
            .iter()
            .filter_map(|root| root_at(bytes, at, root))
            .max()
        else {
            at += 1;
            continue;
        };
        shown.push_str(&text[kept..at]);
        let from = shown.len();
        shown.push_str(ROOT);
        marks.push(Mark {
            shown: from..shown.len(),
            real: at..end,
        });
        (kept, at) = (end, end);
    }
    if marks.is_empty() {
        return Rooted {
            text: Cow::Borrowed(text),
            marks,
        };
    }
    shown.push_str(&text[kept..]);
    Rooted {
        text: Cow::Owned(shown),
        marks,
    }
}

/// Lays `%ROOT%` over `tokens` wherever `text` has it, cutting the token it
/// lands in, so it looks the same inside a string, a path or plain output.
fn with_roots(text: &str, tokens: Vec<(Range<usize>, Kind)>) -> Vec<(Range<usize>, Kind)> {
    if !text.contains(ROOT) {
        return tokens;
    }
    let mut out = Vec::with_capacity(tokens.len() + 2);
    let mut tokens = tokens.into_iter();
    // The token being cut: what is left of it after the last root.
    let mut held: Option<(Range<usize>, Kind)> = None;
    for (at, _) in text.match_indices(ROOT) {
        let root = at..at + ROOT.len();
        while let Some((range, kind)) = held.take().or_else(|| tokens.next()) {
            if range.start >= root.end {
                held = Some((range, kind));
                break;
            }
            if range.start < root.start {
                out.push((range.start..range.end.min(root.start), kind));
            }
            if range.end > root.end {
                held = Some((root.end..range.end, kind));
                break;
            }
        }
        out.push((root, Kind::Root));
    }
    out.extend(held);
    out.extend(tokens);
    out
}

// ---------------------------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------------------------

fn styles(tokens: Vec<(Range<usize>, Kind)>) -> Vec<(Range<usize>, HighlightStyle)> {
    tokens
        .into_iter()
        .map(|(range, kind)| (range, kind.style()))
        .collect()
}

/// Colours for the terminal prompt as it is typed.
pub fn prompt(text: &str) -> Vec<(Range<usize>, HighlightStyle)> {
    styles(shell(text))
}

/// Text ready to show: the root replaced, the colours worked out. It takes
/// the font, size and base colour of the element it is put in.
#[derive(Clone)]
pub struct Code {
    pub(super) text: SharedString,
    pub(super) styles: Vec<(Range<usize>, HighlightStyle)>,
    /// The path the first `%ROOT%` replaced, for the tooltip.
    real: Option<SharedString>,
}

impl Code {
    fn new(source: &str, roots: &[String], tokens: fn(&str) -> Vec<(Range<usize>, Kind)>) -> Self {
        let rooted = unroot(source, roots);
        Self {
            styles: styles(tokens(&rooted.text)),
            real: rooted
                .marks
                .first()
                .map(|mark| SharedString::new(&source[mark.real.clone()])),
            text: SharedString::new(rooted.text.as_ref()),
        }
    }
    /// Torque Script or a shell line.
    pub fn shell(source: &str, roots: &[String]) -> Self {
        Self::new(source, roots, shell)
    }
    pub fn json(source: &str, roots: &[String]) -> Self {
        Self::new(source, roots, json)
    }
    /// Text as it is: nothing coloured but the root.
    pub fn plain(source: &str, roots: &[String]) -> Self {
        Self::new(source, roots, |text| with_roots(text, Vec::new()))
    }
    /// What a script printed. The line Torque puts first to say which shell
    /// ran it is dimmed: it is a note about the output, not part of it.
    pub fn log(source: &str, roots: &[String]) -> Self {
        Self::new(source, roots, |text| {
            let note = text
                .starts_with("torque: ")
                .then(|| (0..text.find('\n').unwrap_or(text.len()), Kind::Comment));
            with_roots(text, note.into_iter().collect())
        })
    }
    /// For a line that is part of a control: no selection, no tooltip.
    pub fn styled(self) -> StyledText {
        StyledText::new(self.text).with_highlights(self.styles)
    }
    /// Text the mouse can select and copy. Hovering text that has a `%ROOT%`
    /// in it says which path that is.
    pub fn element(self, id: impl Into<SharedString>) -> AnyElement {
        let id: SharedString = id.into();
        let text = SelectableText::new(id.clone(), self.text)
            .highlights(self.styles)
            .selection_color(rgba((ACCENT << 8) | 0x4d).into());
        let Some(real) = self.real else {
            return text.into_any_element();
        };
        div()
            .id(SharedString::from(format!("{id}-root")))
            .w_full()
            .tooltip(move |w, cx| Tooltip::new(format!("{ROOT} is {real}")).build(w, cx))
            .child(text)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    // Named one by one: the toolkit's glob would bring its own `#[test]` along.
    use super::{Kind, Kind::*, Mark, json, shell, unroot};
    use std::borrow::Cow;

    // `String` is a kind of token in here.
    type Text = std::string::String;

    fn lex(source: &str) -> Vec<(&str, Kind)> {
        shell(source)
            .into_iter()
            .map(|(range, kind)| (&source[range], kind))
            .collect()
    }
    fn roots(list: &[&str]) -> Vec<Text> {
        list.iter().map(|root| (*root).to_owned()).collect()
    }
    fn shown(text: &str, list: &[&str]) -> Text {
        unroot(text, &roots(list)).text.into_owned()
    }

    #[test]
    fn the_first_word_of_each_command_is_its_name() {
        assert_eq!(
            lex("npm run test | grep -v ok && ls src"),
            vec![
                ("npm", Command),
                ("|", Operator),
                ("grep", Command),
                ("-v", Flag),
                ("&&", Operator),
                ("ls", Builtin),
            ]
        );
        assert_eq!(
            lex("./build.sh; /usr/bin/env node"),
            vec![
                ("./build.sh", Command),
                (";", Operator),
                ("/usr/bin/env", Command),
            ]
        );
    }

    #[test]
    fn flags_values_and_paths() {
        assert_eq!(
            lex("head -n 20 --lines=3 src/main.rs notes.txt ~ . word v1.2.3"),
            vec![
                ("head", Command),
                ("-n", Flag),
                ("20", Number),
                ("--lines", Flag),
                ("3", Number),
                ("src/main.rs", Path),
                ("notes.txt", Path),
                ("~", Path),
                (".", Path),
            ]
        );
        assert_eq!(
            lex(".\\scripts\\build.cmd --out=dist/app -"),
            vec![
                (".\\scripts\\build.cmd", Command),
                ("--out", Flag),
                ("dist/app", Path),
            ]
        );
    }

    #[test]
    fn reserved_words_frame_the_commands_inside_them() {
        assert_eq!(
            lex("for f in a b; do echo $f; done"),
            vec![
                ("for", Keyword),
                ("f", Variable),
                ("in", Keyword),
                (";", Operator),
                ("do", Keyword),
                ("echo", Builtin),
                ("$f", Variable),
                (";", Operator),
                ("done", Keyword),
            ]
        );
        assert_eq!(
            lex("if test -f x\nthen exit 1\nelse make\nfi"),
            vec![
                ("if", Keyword),
                ("test", Builtin),
                ("-f", Flag),
                ("then", Keyword),
                ("exit", Keyword),
                ("1", Number),
                ("else", Keyword),
                ("make", Command),
                ("fi", Keyword),
            ]
        );
        // Only where a command could start: here they are arguments.
        assert_eq!(lex("echo if in done"), vec![("echo", Builtin)]);
    }

    #[test]
    fn strings_keep_their_variables_and_substitutions() {
        assert_eq!(
            lex(r#"echo 'a $B' "c $D ${E:-x} $(pwd) f""#),
            vec![
                ("echo", Builtin),
                ("'a $B'", String),
                ("\"c ", String),
                ("$D", Variable),
                (" ", String),
                ("${E:-x}", Variable),
                (" ", String),
                ("$(", Variable),
                ("pwd", Builtin),
                (")", Variable),
                (" f\"", String),
            ]
        );
        // Unfinished quotes run to the end rather than failing.
        assert_eq!(
            lex("echo \"half"),
            vec![("echo", Builtin), ("\"half", String)]
        );
        assert_eq!(
            lex(r#"echo "a \" b""#),
            vec![("echo", Builtin), (r#""a \" b""#, String)]
        );
    }

    #[test]
    fn substitutions_and_arithmetic() {
        assert_eq!(
            lex("n=$((count + 2)) dir=`pwd` make -j$(nproc)"),
            vec![
                ("n=", Assign),
                ("$((", Variable),
                ("count", Variable),
                ("+", Operator),
                ("2", Number),
                ("))", Variable),
                ("dir=", Assign),
                ("`", Variable),
                ("pwd", Builtin),
                ("`", Variable),
                ("make", Command),
                ("-j", Flag),
                ("$(", Variable),
                ("nproc", Command),
                (")", Variable),
            ]
        );
        assert_eq!(
            lex("echo $? $1 $HOME/bin"),
            vec![
                ("echo", Builtin),
                ("$?", Variable),
                ("$1", Variable),
                ("$HOME", Variable),
                ("/bin", Path),
            ]
        );
    }

    #[test]
    fn redirections_do_not_start_a_command() {
        assert_eq!(
            lex("make > out.log 2>&1 &"),
            vec![
                ("make", Command),
                (">", Operator),
                ("out.log", Path),
                ("2>&1", Operator),
                ("&", Operator),
            ]
        );
        assert_eq!(
            lex("cat < in.txt >> all 2> /dev/null || true"),
            vec![
                ("cat", Builtin),
                ("<", Operator),
                ("in.txt", Path),
                (">>", Operator),
                ("2>", Operator),
                ("/dev/null", Path),
                ("||", Operator),
                ("true", Builtin),
            ]
        );
    }

    #[test]
    fn assignments_and_comments() {
        assert_eq!(
            lex("PORT=8080 NAME=\"a b\" node server.js # start it\nexport A=b"),
            vec![
                ("PORT=", Assign),
                ("8080", Number),
                ("NAME=", Assign),
                ("\"a b\"", String),
                ("node", Command),
                ("server.js", Path),
                ("# start it", Comment),
                ("export", Builtin),
                ("A=", Assign),
            ]
        );
        // A `#` inside a word is part of it.
        assert_eq!(lex("echo a#b"), vec![("echo", Builtin)]);
    }

    #[test]
    fn the_root_is_its_own_kind_wherever_it_stands() {
        assert_eq!(
            lex("cd %ROOT% && cat \"%ROOT%/a b\" %ROOT%/src/x.rs"),
            vec![
                ("cd", Builtin),
                ("%ROOT%", Root),
                ("&&", Operator),
                ("cat", Builtin),
                ("\"", String),
                ("%ROOT%", Root),
                ("/a b\"", String),
                ("%ROOT%", Root),
                ("/src/x.rs", Path),
            ]
        );
        assert_eq!(
            lex("%ROOT%/run.sh"),
            vec![("%ROOT%", Root), ("/run.sh", Command)]
        );
    }

    #[test]
    fn subshells_and_groups() {
        assert_eq!(
            lex("(cd a && ls) | wc -l; { echo x; }"),
            vec![
                ("(", Operator),
                ("cd", Builtin),
                ("&&", Operator),
                ("ls", Builtin),
                (")", Operator),
                ("|", Operator),
                ("wc", Command),
                ("-l", Flag),
                (";", Operator),
                ("{", Operator),
                ("echo", Builtin),
                (";", Operator),
                ("}", Operator),
            ]
        );
    }

    #[test]
    fn text_that_is_not_ascii_or_is_cut_short_is_safe() {
        for source in [
            "echo \"é",
            "écho 'ü",
            "echo \\é",
            "a=$((1+",
            "echo ${X",
            "echo $(ls",
            "echo `ls",
            "x \\",
            "$",
            "2>",
            "\"\\",
        ] {
            for (range, _) in shell(source) {
                assert!(source.get(range).is_some(), "{source}");
            }
        }
    }

    #[test]
    fn json_keys_values_and_literals() {
        let source = r#"{"a": "b\"c", "n": -1.5e3, "ok": true, "list": [null]}"#;
        let kinds: Vec<_> = json(source)
            .into_iter()
            .filter(|(_, kind)| *kind != Punct)
            .map(|(range, kind)| (&source[range], kind))
            .collect();
        assert_eq!(
            kinds,
            vec![
                ("\"a\"", Key),
                (r#""b\"c""#, String),
                ("\"n\"", Key),
                ("-1.5e3", Number),
                ("\"ok\"", Key),
                ("true", Literal),
                ("\"list\"", Key),
                ("null", Literal),
            ]
        );
        // Cut off mid-string, or mid-escape.
        for source in ["{\"a\": \"é", "\"a\\"] {
            for (range, _) in json(source) {
                assert!(source.get(range).is_some());
            }
        }
    }

    #[test]
    fn the_root_is_replaced_where_it_stands_alone() {
        let list = ["/private/tmp/tree", "/tmp/tree"];
        assert_eq!(shown("/tmp/tree", &list), "%ROOT%");
        assert_eq!(
            shown("cd /tmp/tree/sub && ls", &list),
            "cd %ROOT%/sub && ls"
        );
        assert_eq!(shown("in \"/tmp/tree\".", &list), "in \"%ROOT%\".");
        assert_eq!(shown("at /tmp/tree\nnext", &list), "at %ROOT%\nnext");
        assert_eq!(shown("Saved to /tmp/tree.", &list), "Saved to %ROOT%.");
        assert_eq!(shown("file:///tmp/tree/a", &list), "file://%ROOT%/a");
        // Other folders that merely start or end the same way.
        for other in [
            "/tmp/tree2",
            "/tmp/tree-old/x",
            "/tmp/tree.bak",
            "/var/tmp/tree",
            "../tmp/tree",
        ] {
            assert_eq!(shown(other, &list), other);
        }
    }

    #[test]
    fn the_longest_spelling_wins_in_any_order() {
        for list in [
            ["/tmp/tree", "/private/tmp/tree"],
            ["/private/tmp/tree", "/tmp/tree"],
        ] {
            let rooted = unroot("/private/tmp/tree/a /tmp/tree/b", &roots(&list));
            assert_eq!(rooted.text, "%ROOT%/a %ROOT%/b");
            assert_eq!(
                rooted.marks,
                vec![
                    Mark {
                        shown: 0..6,
                        real: 0..17
                    },
                    Mark {
                        shown: 9..15,
                        real: 20..29
                    },
                ]
            );
        }
    }

    #[test]
    fn windows_roots_match_either_slash_and_json_escapes() {
        let list = ["C:\\Users\\me\\proj\\"];
        assert_eq!(shown("C:\\Users\\me\\proj\\src", &list), "%ROOT%\\src");
        assert_eq!(shown("c:/Users/me/proj/src", &list), "%ROOT%/src");
        assert_eq!(
            shown("\"C:\\\\Users\\\\me\\\\proj\\\\a.txt\"", &list),
            "\"%ROOT%\\\\a.txt\""
        );
        assert_eq!(
            shown("C:\\Users\\me\\project", &list),
            "C:\\Users\\me\\project"
        );
    }

    #[test]
    fn roots_too_short_to_mean_anything_are_ignored() {
        assert_eq!(
            shown("/usr/bin C:\\x", &["/", "", "C:\\"]),
            "/usr/bin C:\\x"
        );
        assert!(matches!(unroot("plain", &[]).text, Cow::Borrowed(_)));
    }
}
