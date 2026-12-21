//! Keep a single text run per log, and the unmodified Markdown document per
//! message. Link hit tests use the layout that actually wrapped the text.
use super::*;
use gpui::base::{TextSelection, TextSelectionHandle, TextSelectionRegistration, TextSelectionRun};
use gpui::component::text::CaretAffinity;

enum Layout {
    Log(TextLayout),
    Message(Entity<TextViewState>, Option<Bounds<Pixels>>),
}

impl Layout {
    fn offset(&self, at: Point<Pixels>, cx: &App) -> Option<usize> {
        match self {
            Self::Log(layout) => match layout.index_for_position(at) {
                Ok(index) => Some(index),
                Err(end) => {
                    let caret = layout.position_for_index(end)?;
                    // A pointer on the painted glyph is past the end of the
                    // selectable text. It belongs to the last word, not the margin.
                    (at.x >= caret.x
                        && at.x <= caret.x + px(15.)
                        && at.y >= caret.y
                        && at.y < caret.y + layout.line_height())
                    .then_some(end.saturating_sub(1))
                }
            },
            Self::Message(view, _) => {
                let view = view.read(cx);
                let hit = view.source_offset_for_point(at)?;
                // TextView gives the nearest caret even in the margin or between paragraphs.
                let caret = view.bounds_for_source_offset(hit.offset(), hit.affinity())?;
                if at.y < caret.top()
                    || at.y > caret.bottom()
                    || (at.x - caret.left()).abs() > px(8.)
                {
                    return None;
                }
                Some(if at.x < caret.left() {
                    hit.offset().saturating_sub(1)
                } else {
                    hit.offset()
                })
            }
        }
    }
}

// Highlighting never edits text. A trailing icon occupies the unused end of
// the line; inline prose with no free space gets its icon in the card instead.
fn icons(layout: &TextLayout, spans: &[Span], bounds: Bounds<Pixels>, w: &mut Window, cx: &App) {
    let clip = w.content_mask().bounds.intersect(&bounds);
    if clip.size.height <= px(0.) {
        return;
    }
    let index = |y| {
        layout
            .index_for_position(point(bounds.left(), y))
            .unwrap_or_else(|i| i)
    };
    let first = index(clip.top());
    let start = spans.partition_point(|s| s.range.end < first);
    for span in &spans[start..] {
        if !span.trailing {
            continue;
        }
        let Some(end) = layout.position_for_index(span.range.end) else {
            continue;
        };
        if end.y >= clip.bottom() {
            break;
        }
        if end.x + px(15.) > bounds.right() {
            continue;
        }
        let origin = point(
            end.x + px(4.),
            end.y + (layout.line_height() - px(11.)) / 2.,
        );
        let _ = w.paint_svg(
            Bounds::new(origin, size(px(11.), px(11.))),
            "icons/link.svg".into(),
            None,
            TransformationMatrix::unit(),
            rgb(CYAN).into(),
            cx,
        );
    }
}

fn listen(
    layout: Layout,
    spans: Rc<[Span]>,
    hit: Hitbox,
    owner: WeakEntity<Torque>,
    w: &mut Window,
    cx: &mut App,
) {
    let pick = move |at, cx: &App| {
        if let Layout::Message(_, Some(icon)) = &layout
            && icon.contains(&at)
        {
            return Some(spans.last()?.target.clone());
        }
        let offset = layout.offset(at, cx)?;
        let span = spans.get(spans.partition_point(|s| s.range.end <= offset))?;
        span.range.contains(&offset).then(|| span.target.clone())
    };
    let mut hovered = hit
        .is_hovered(w)
        .then(|| pick(w.mouse_position(), cx))
        .flatten();
    if hovered.is_some() {
        w.set_cursor_style(CursorStyle::PointingHand, &hit);
    }
    let down = w.use_keyed_state("link-press", cx, |_, _| Cell::new(None));
    let press = down.clone();
    let box_id = hit.id;
    w.on_mouse_event(move |ev: &MouseDownEvent, phase, w, cx| {
        if phase.capture() && ev.button == MouseButton::Left {
            press
                .read(cx)
                .set((box_id.is_hovered(w) && ev.click_count == 1).then_some(ev.position));
        }
    });
    let click = owner.clone();
    let pick = Rc::new(pick);
    let up = pick.clone();
    w.on_mouse_event(move |ev: &MouseUpEvent, phase, w, cx| {
        if !phase.bubble() || ev.button != MouseButton::Left || !box_id.is_hovered(w) {
            return;
        }
        let Some(start) = down.read(cx).take() else {
            return;
        };
        let delta = ev.position - start;
        // A down on selectable text itself starts a selection, even for a
        // stationary click. Suppress only actual drags and selection extensions.
        if delta.x.abs() > px(3.) || delta.y.abs() > px(3.) || ev.modifiers.shift {
            return;
        }
        if let Some(target) = up(ev.position, cx)
            && up(start, cx).as_ref() == Some(&target)
        {
            TextSelection::end(w, cx);
            cx.stop_propagation();
            // Let the selectable Markdown view finish its click before moving focus.
            let owner = click.clone();
            w.defer(cx, move |w, cx| {
                let _ = owner.update(cx, |this, cx| this.follow(target, w, cx));
            });
        }
    });
    w.on_mouse_event(move |ev: &MouseMoveEvent, phase, w, cx| {
        if !phase.bubble() {
            return;
        }
        let next = (ev.pressed_button.is_none() && hit.is_hovered(w))
            .then(|| pick(ev.position, cx))
            .flatten();
        if next == hovered {
            return;
        }
        let _ = owner.update(cx, |this, cx| {
            this.hover_link(hovered.take(), next.clone(), ev.position, cx)
        });
        hovered = next;
        w.refresh();
    });
}

// The last word of a paragraph can carry an icon without altering its
// selectable text or treating the entire path as an unwrappable inline object.
fn message_icon(
    state: &TextViewState,
    spans: &[Span],
    bounds: Bounds<Pixels>,
    w: &mut Window,
    cx: &App,
) -> Option<Bounds<Pixels>> {
    let last = spans.last()?;
    let text = state.rendered_text();
    let tail = text.source().get(last.range.end..)?;
    if tail.len() > 8
        || !tail
            .chars()
            .all(|c| c.is_whitespace() || "`.,!;:*".contains(c))
    {
        return None;
    }
    let end =
        state.bounds_for_source_offset(text.source().trim_end().len(), CaretAffinity::Upstream)?;
    if end.right() + px(16.) > bounds.right() {
        return None;
    }
    let icon = Bounds::new(
        point(end.right() + px(4.), end.center().y - px(6.)),
        size(px(12.), px(12.)),
    );
    w.paint_svg(
        icon,
        "icons/link.svg".into(),
        None,
        TransformationMatrix::unit(),
        rgb(CYAN).into(),
        cx,
    )
    .ok()?;
    Some(icon)
}

pub(super) fn markdown(
    view: TextView,
    state: Entity<TextViewState>,
    spans: Rc<[Span]>,
    cx: &mut Context<Torque>,
) -> AnyElement {
    let owner = cx.weak_entity();
    div()
        .id(("linked-message", state.entity_id()))
        .relative()
        .w_full()
        .child(view)
        .child(
            canvas(
                |b, w, _| w.insert_hitbox(b, HitboxBehavior::Normal),
                move |_, hit, w, cx| {
                    let icon = message_icon(state.read(cx), &spans, hit.bounds, w, cx);
                    listen(Layout::Message(state, icon), spans, hit, owner, w, cx);
                },
            )
            .absolute()
            .inset_0(),
        )
        .into_any_element()
}

struct Selection {
    handle: TextSelectionHandle,
    _refresh: Subscription,
}

fn selection(layout: &TextLayout, range: Range<usize>, w: &mut Window) {
    let (Some(start), Some(end)) = (
        layout.position_for_index(range.start),
        layout.position_for_index(range.end),
    ) else {
        return;
    };
    let bounds = layout.bounds();
    let height = layout.line_height();
    let mut mark = |from, to| {
        w.paint_quad(fill(
            Bounds::from_corners(from, to),
            rgba((ACCENT << 8) | 0x4d),
        ))
    };
    if start.y == end.y {
        mark(start, point(end.x, end.y + height));
    } else {
        mark(start, point(bounds.right(), start.y + height));
        if end.y > start.y + height {
            mark(
                point(bounds.left(), start.y + height),
                point(bounds.right(), end.y),
            );
        }
        mark(point(bounds.left(), end.y), point(end.x, end.y + height));
    }
}

pub(super) fn code(
    id: SharedString,
    code: Code,
    spans: Rc<[Span]>,
    row: bool,
    cx: &mut Context<Torque>,
) -> AnyElement {
    let owner = cx.weak_entity();
    let text = code.text.clone();
    let styled = code.styled();
    let layout = styled.layout().clone();
    let layer = canvas(
        move |bounds, w, cx| {
            let hit = w.insert_hitbox(bounds, HitboxBehavior::Normal);
            let handle = (!row).then(|| {
                let state = w.use_keyed_state("log-selection", cx, |w, cx| {
                    let handle = TextSelectionHandle::new("", cx);
                    let refresh = handle.refresh_window_on_change(w, cx);
                    Selection {
                        handle,
                        _refresh: refresh,
                    }
                });
                let handle = state.read(cx).handle.clone();
                let registration = TextSelectionRegistration::new(hit.clone(), bounds)
                    .with_text_bounds(vec![bounds])
                    .with_rendered_element(&handle, w, cx);
                handle.register(registration, w, cx);
                handle
            });
            (hit, handle)
        },
        move |bounds, (hit, handle), w, cx| {
            if let Some(handle) = handle {
                let projection = handle.update_runs(
                    &[TextSelectionRun::new(text, layout.clone(), layout.bounds())],
                    cx,
                );
                for range in projection.ranges().iter().flatten() {
                    selection(&layout, range.clone(), w);
                }
            }
            icons(&layout, &spans, bounds, w, cx);
            listen(Layout::Log(layout), spans, hit, owner, w, cx);
        },
    )
    .absolute()
    .inset_0();
    div()
        .id(id)
        .relative()
        .w_full()
        .when(row, |el| el.truncate())
        .child(layer)
        .child(styled)
        .into_any_element()
}
