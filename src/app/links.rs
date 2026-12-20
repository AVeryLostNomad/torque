//! Resolve names once, outside layout. Only the engine can turn a token into
//! a link. The cache belongs to a single checkout, never a project at large.
use super::*;
use gpui::component::text::{RangeHighlight, RenderedText, TextViewState};
use std::{cell::RefCell, ops::Range};
use syntax::Code;

mod card;
mod surface;
mod token;

#[derive(Clone, PartialEq)]
struct Target {
    path: SharedString,
    kind: LinkKind,
    line: Option<u32>,
}

struct Span {
    range: Range<usize>,
    target: Target,
    // Only draw in unused trailing space. Neither renderer has an adornment
    // slot within a text run; inserting a glyph would also insert it on copy.
    trailing: bool,
}

enum Source {
    Code { code: Code, stable: usize },
    Message(Entity<TextViewState>, RenderedText),
}

impl Source {
    fn text(&self) -> &str {
        match self {
            Self::Code { code, stable } => &code.text[..*stable],
            Self::Message(_, rendered) => rendered.source(),
        }
    }
    fn unchanged(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Code { code: a, stable }, Self::Code { code: b, stable: n }) => {
                stable == n && a.text == b.text
            }
            (Self::Message(view, a), Self::Message(other, b)) => view == other && a == b,
            _ => false,
        }
    }
}

struct Document {
    source: Source,
    highlighted: Vec<(Range<usize>, HighlightStyle)>,
    tokens: Vec<token::Token>,
    spans: Rc<[Span]>,
}

#[derive(Default)]
struct Index {
    docs: HashMap<SharedString, Document>,
    logs: HashMap<SharedString, (String, Code)>,
    known: HashMap<String, Option<LinkKind>>,
    queue: VecDeque<String>,
    pending: Vec<String>,
    scheduled: bool,
    request: u64,
}

#[derive(Default)]
pub(super) struct Links {
    index: RefCell<Index>,
    hover: card::Hover,
}

impl Document {
    fn apply(&mut self, known: &HashMap<String, Option<LinkKind>>, cx: &mut App) {
        let mut spans = Vec::new();
        let mut end = 0;
        for token in &self.tokens {
            let Some(&Some(kind)) = known.get(&token.path) else {
                continue;
            };
            if token.range.start < end || token.directory && kind != LinkKind::Dir {
                continue;
            }
            end = token.range.end;
            spans.push(Span {
                range: token.range.clone(),
                target: Target {
                    path: SharedString::new(&token.path),
                    kind,
                    line: token.line,
                },
                trailing: token.trailing,
            });
        }
        if self.spans.is_empty() && spans.is_empty() {
            return;
        }
        self.spans = spans.into();
        if let Source::Code { code, .. } = &self.source {
            let links = self.spans.iter().map(|s| {
                (
                    s.range.clone(),
                    HighlightStyle {
                        color: Some(rgb(CYAN).into()),
                        background_color: Some(rgba(0x00e5ff18).into()),
                        ..Default::default()
                    },
                )
            });
            self.highlighted = combine_highlights(code.styles.iter().cloned(), links).collect();
        } else if let Source::Message(view, rendered) = &self.source {
            view.update(cx, |state, cx| {
                if state.rendered_text() != *rendered {
                    return;
                }
                let ranges = self.spans.iter().filter_map(|span| {
                    let range = rendered.range_for_source(span.range.clone())?;
                    Some(RangeHighlight::new(range, rgba(0x00e5ff38)))
                });
                state
                    .set_range_highlights(ranges, cx)
                    .expect("ranges from this Markdown revision");
            });
        }
    }
}

impl Torque {
    fn scan_links(&self, id: SharedString, source: Source, cx: &mut Context<Self>) -> Rc<[Span]> {
        let mut index = self.links.index.borrow_mut();
        if let Some(doc) = index.docs.get(&id)
            && doc.source.unchanged(&source)
        {
            return doc.spans.clone();
        }
        let tokens = token::scan(source.text());
        for token in &tokens {
            if !index.known.contains_key(&token.path) && index.known.len() < 16_384 {
                index.known.insert(token.path.clone(), None);
                index.queue.push_back(token.path.clone());
            }
        }
        let mut doc = Document {
            source,
            tokens,
            highlighted: Vec::new(),
            spans: Rc::default(),
        };
        doc.apply(&index.known, cx);
        let spans = doc.spans.clone();
        index.docs.insert(id, doc);
        if !index.queue.is_empty() && !index.scheduled && index.pending.is_empty() {
            index.scheduled = true;
            let owner = cx.weak_entity();
            cx.defer(move |cx| {
                let _ = owner.update(cx, |this, cx| this.flush_links(cx));
            });
        }
        spans
    }

    fn flush_links(&mut self, cx: &mut Context<Self>) {
        let index = self.links.index.get_mut();
        index.scheduled = false;
        if index.queue.is_empty() || !index.pending.is_empty() {
            return;
        }
        let count = index.queue.len().min(128);
        index.pending.extend(index.queue.drain(..count));
        index.request = self.sequence + 1;
        let query = json!({"op":"resolveLinks", "cwd":self.workspace.cwd, "paths":index.pending, "request":index.request});
        self.issue(query, cx);
    }

    pub(super) fn resolved_links(
        &mut self,
        request: u64,
        hits: Vec<LinkHit>,
        cx: &mut Context<Self>,
    ) {
        let index = self.links.index.get_mut();
        if index.request != request {
            return;
        }
        let mut changed = HashSet::new();
        let mut hits = hits
            .into_iter()
            .map(|hit| (hit.path, hit.kind))
            .collect::<HashMap<_, _>>();
        for path in index.pending.drain(..) {
            let current = hits.remove(&path);
            if let Some(previous) = index.known.get_mut(&path)
                && *previous != current
            {
                *previous = current;
                changed.insert(path);
            }
        }
        if !changed.is_empty() {
            for doc in index.docs.values_mut() {
                if doc.tokens.iter().any(|t| changed.contains(&t.path)) {
                    doc.apply(&index.known, cx);
                }
            }
        }
        self.flush_links(cx);
    }

    pub(super) fn refresh_links(&mut self, cx: &mut Context<Self>) {
        let index = self.links.index.get_mut();
        // Revalidate without first stripping the highlights: a command or an
        // agent turn may have created or deleted a path already on screen.
        let live = |key: &SharedString| {
            key.strip_prefix("job-out-")
                .or_else(|| key.strip_prefix("block-text-"))
                .is_none_or(|id| self.console.jobs.iter().any(|job| job.id == id))
        };
        index.logs.retain(|id, _| live(id));
        index.docs.retain(|id, _| live(id));
        if index.pending.is_empty() && index.queue.is_empty() {
            // A miss on an ordinary word need not be re-probed on every command.
            // Forget those negatives so a new listing can discover bare names.
            index
                .known
                .retain(|name, kind| kind.is_some() || name.contains(['/', '.']));
            index.queue.extend(index.known.keys().cloned());
            self.flush_links(cx);
        }
    }

    pub(super) fn linked_code(
        &self,
        id: String,
        code: Code,
        row: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        self.code_surface(id.into(), code.text.len(), code, row, cx)
    }

    fn code_surface(
        &self,
        id: SharedString,
        stable: usize,
        mut code: Code,
        row: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if !self.workspace.cwd.is_empty() && stable > 0 {
            let spans = self.scan_links(
                id.clone(),
                Source::Code {
                    code: code.clone(),
                    stable,
                },
                cx,
            );
            if !spans.is_empty() {
                code.styles
                    .clone_from(&self.links.index.borrow().docs[&id].highlighted);
                return surface::code(id, code, spans, row, cx);
            }
        }
        if row {
            code.styled().into_any_element()
        } else {
            code.element(id)
        }
    }

    pub(super) fn job_output(
        &self,
        id: String,
        job: &Job,
        shown: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let code = {
            let mut index = self.links.index.borrow_mut();
            if let Some((_, code)) = index
                .logs
                .get(id.as_str())
                .filter(|(text, _)| text == shown)
            {
                code.clone()
            } else {
                let code = Code::log(shown, &self.workspace.roots);
                index
                    .logs
                    .insert(id.clone().into(), (shown.to_owned(), code.clone()));
                code
            }
        };
        // A job always starts at a checkout root. A remote job, or one run
        // before the conversation switched to a worktree, has a different base.
        if job.cwd != self.workspace.cwd {
            return code.element(id);
        }
        let stable = if job.exit.is_some() || job.text.ends_with('\n') {
            code.text.len()
        } else {
            code.text.rfind('\n').unwrap_or_default()
        };
        self.code_surface(id.into(), stable, code, false, cx)
    }

    pub(super) fn linked_message(
        &self,
        id: String,
        text: &str,
        stream: bool,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = SharedString::from(id);
        let state = w.use_keyed_state(id.clone(), cx, |_, cx| {
            TextViewState::markdown("", cx).hit_testable(true)
        });
        let original = w.use_keyed_state(SharedString::from(format!("source-{id}")), cx, |_, _| {
            String::new()
        });
        if original.read(cx) != text {
            let rooted = syntax::unroot(text, &self.workspace.roots);
            let source = rooted.text.replace("![", "[");
            original.update(cx, |original, _| text.clone_into(original));
            state.update(cx, |state, cx| state.set_text(&source, cx));
        }
        let view = chat::prose_view(TextView::new(&state), stream);
        if stream || state.read(cx).is_parsing() || self.workspace.cwd.is_empty() {
            return view.into_any_element();
        }
        let source = state.read(cx).rendered_text();
        let spans = self.scan_links(id, Source::Message(state.clone(), source), cx);
        if spans.is_empty() {
            return view.into_any_element();
        }
        surface::markdown(view, state, spans, cx)
    }
}
