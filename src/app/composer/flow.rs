//! The rows of a composer menu, and how they move when the menu changes.
//!
//! The list is laid out by hand rather than by `uniform_list`, which can only
//! snap: every row sits at `line × ROW` inside a scrolling box and only the
//! rows in view are built. When the rows change, each row is told apart by
//! its key and goes from where it was drawn to where it belongs (FLIP).
//!
//! What holds at all times:
//! - A row at rest has no entry in `moving`: its place is its line. Only rows
//!   in view before or after a change get one, so a change costs what is on
//!   screen, however long the list is.
//! - Places are content coordinates under the scroll offset in force. When
//!   the menu scrolls by itself, every row in view starts that far back, so
//!   nothing jumps on screen.
//! - Rows that keep their order glide, and cannot overlap: each is a blend
//!   of two layouts that both keep them a row apart. Any other row (new,
//!   gone, or one that changed places with those) fades where it stands and
//!   shows only in the gap between the gliding rows around it.
//! - A row flying to or from Favorites is the one row that crosses others:
//!   it is drawn last, on a card that hides what it passes.
//! - A change in flight starts from what is drawn at that instant.

use crate::style::eased;
use std::{
    collections::HashMap,
    mem,
    time::{Duration, Instant},
};

/// The height of every row.
pub(super) const ROW: f32 = 40.;
/// How long any of it takes, in milliseconds. One length for the rows, the
/// highlight, the menu's height and its own scrolling: things that move
/// together stay together.
const GLIDE: f32 = 200.;
/// The card under a flying row dissolves over the last pixels of its way,
/// where it no longer covers anything but its own place.
const LANDING: f32 = 6.;
/// A listing that flies home lands on another listing of the same model. It
/// covers that one until the two are this close, then goes: further apart,
/// one would be read through the other.
const MEETING: f32 = 1.5;
/// Where a row fades in on the spot another fades out of, the first gets
/// this part of the time to go and the second the rest to come: two rows
/// are never read through each other.
const HANDOVER: f32 = 0.25;

/// What tells a row from every other, whatever line it is on.
pub(super) type Key = u64;

/// A value on its way from one place to another.
#[derive(Clone, Copy, Debug)]
struct Ease {
    from: f32,
    to: f32,
    start: Instant,
    ms: f32,
}
impl Ease {
    fn new(from: f32, to: f32, start: Instant) -> Self {
        let ms = GLIDE;
        Self {
            from,
            to,
            start,
            ms,
        }
    }
    fn still(at: f32, now: Instant) -> Self {
        Self::new(at, at, now)
    }
    /// The same change within a part of the usual time, each end given as
    /// a share of it.
    fn within(self, first: f32, last: f32) -> Self {
        Self {
            start: self.start + Duration::from_secs_f32(first * GLIDE / 1000.),
            ms: (last - first) * GLIDE,
            ..self
        }
    }
    /// How far through its time it is, from 0 to 1.
    fn progress(&self, now: Instant) -> f32 {
        if self.from == self.to {
            return 1.;
        }
        let elapsed = now.saturating_duration_since(self.start).as_secs_f32() * 1000.;
        // Within a rounding error of the end is the end.
        if elapsed + 0.01 >= self.ms {
            return 1.;
        }
        elapsed / self.ms
    }
    fn at(&self, now: Instant) -> f32 {
        let t = self.progress(now);
        if t >= 1. {
            return self.to;
        }
        self.from + (self.to - self.from) * eased(t)
    }
    fn done(&self, now: Instant) -> bool {
        self.progress(now) >= 1.
    }
}

/// The part of the list that shows: its scroll offset and its height.
#[derive(Clone, Copy, Debug)]
pub(super) struct View {
    pub top: f32,
    pub tall: f32,
}
impl View {
    /// Whether any of a row placed at `y` shows.
    fn shows(self, y: f32) -> bool {
        y > self.top - ROW && y < self.top + self.tall
    }
    /// No row has further to go than this to get in or out of view.
    pub(super) fn reach(self) -> f32 {
        self.tall + ROW
    }
    /// The lines that show, as a range.
    fn lines(self, count: usize) -> std::ops::Range<usize> {
        let first = (self.top / ROW).floor().max(0.) as usize;
        let last = ((self.top + self.tall) / ROW).ceil().max(0.) as usize;
        first.min(count)..last.min(count)
    }
}

fn slot(line: usize) -> f32 {
    line as f32 * ROW
}

/// The glide of a row from `a` to `b`, or none when it shows at neither end.
/// A long way is cut to what crosses the view: a row that arrives starts
/// just outside it, one that leaves stops just outside it.
fn travel(a: f32, b: f32, view: View, now: Instant) -> Option<Ease> {
    let reach = view.reach();
    let (from, to) = match (view.shows(a), view.shows(b)) {
        (false, false) => return None,
        _ if (a - b).abs() <= reach => (a, b),
        (_, true) => (b + reach.copysign(a - b), b),
        (true, false) => (a, a + reach.copysign(b - a)),
    };
    ((from - to).abs() > 0.01).then(|| Ease::new(from, to, now))
}

/// Marks the longest run of `order` that rises: the rows of a reshuffled
/// list that keep their order among themselves.
fn rising(order: &[usize]) -> Vec<bool> {
    let mut kept = vec![true; order.len()];
    if order.windows(2).all(|pair| pair[0] < pair[1]) {
        return kept;
    }
    // Patience sorting: `ends[n]` is the entry that ends the best run of
    // length n + 1 so far, `before` the entry each one follows in its run.
    let mut ends = Vec::<usize>::new();
    let mut before = vec![usize::MAX; order.len()];
    for (entry, &value) in order.iter().enumerate() {
        let at = ends.partition_point(|&end| order[end] < value);
        if at > 0 {
            before[entry] = ends[at - 1]
        }
        if at == ends.len() {
            ends.push(entry)
        } else {
            ends[at] = entry
        }
    }
    kept.fill(false);
    let mut entry = ends.last().copied().unwrap_or(usize::MAX);
    while entry != usize::MAX {
        kept[entry] = true;
        entry = before[entry]
    }
    kept
}

/// The nearest rows above and below `line` that glide: a row that fades is
/// seen only between them.
fn around(keys: &[Key], line: usize, glides: impl Fn(Key) -> bool) -> (Option<Key>, Option<Key>) {
    let above = keys[..line].iter().rev().copied().find(|key| glides(*key));
    let below = keys[line + 1..].iter().copied().find(|key| glides(*key));
    (above, below)
}

/// Where the list scrolls to when the row under the pointer went from line
/// `was` to line `now`: as far as the row went, so it stays under the
/// pointer. Unless that would push line `keep` out over the top while it
/// shows: a row is landing there, and that is the thing to see.
pub(super) fn anchored(top: f32, was: usize, now: usize, keep: Option<usize>) -> f32 {
    let to = top + slot(now) - slot(was);
    match keep.map(slot) {
        Some(y) if y < to && y + ROW > top => top,
        _ => to,
    }
}

/// The nearest scroll offset that shows lines `first` to `last` whole.
pub(super) fn reveal(top: f32, tall: f32, first: usize, last: usize) -> f32 {
    if slot(first) < top {
        slot(first)
    } else if slot(last) + ROW > top + tall {
        slot(last) + ROW - tall
    } else {
        top
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    /// Was there before and kept its order: it goes straight to its line.
    Glide,
    /// Appears or leaves where it stands, seen only below the first of
    /// these rows and above the second.
    Fade {
        above: Option<Key>,
        below: Option<Key>,
    },
    /// Crosses other rows on its way, on a card of its own.
    Fly,
}
#[derive(Clone, Copy, Debug)]
struct Motion {
    y: Ease,
    alpha: Ease,
    kind: Kind,
}
impl Motion {
    fn over(&self, now: Instant) -> bool {
        self.y.done(now) && self.alpha.done(now)
    }
}
/// A row that left the list, drawn until its motion is over.
struct Gone<T> {
    key: Key,
    what: T,
    motion: Motion,
}
/// The highlight under the chosen row. It rides that row, `slide` away from
/// it while it comes over from the row chosen before.
struct Cursor {
    key: Key,
    slide: Ease,
    tall: Ease,
    /// Where it was last drawn.
    last: f32,
}

/// Which row a place is for.
pub(super) enum Who<T> {
    /// A row of the list, by its line.
    Line(usize),
    /// One that left, with what it was.
    Gone(Key, T),
}
/// Where to draw one row on this frame.
pub(super) struct Placed<T> {
    pub who: Who<T>,
    pub y: f32,
    pub alpha: f32,
    /// The top and bottom of the part that shows, when not all of it does.
    pub clip: Option<(f32, f32)>,
    /// How much of the card under a flying row shows, from 0 to 1.
    pub lift: f32,
}
/// One frame of the list: the rows to draw, from back to front.
pub(super) struct Frame<T> {
    pub rows: Vec<Placed<T>>,
    /// The highlight's top and height.
    pub cursor: Option<(f32, f32)>,
    /// Something is still on its way: another frame is due.
    pub moving: bool,
}

pub(super) struct Flow<T> {
    keys: Vec<Key>,
    lines: HashMap<Key, usize>,
    moving: HashMap<Key, Motion>,
    gone: Vec<Gone<T>>,
    tall: Option<Ease>,
    cursor: Option<Cursor>,
}
impl<T: Clone> Flow<T> {
    pub(super) fn new() -> Self {
        Self {
            keys: Vec::new(),
            lines: HashMap::new(),
            moving: HashMap::new(),
            gone: Vec::new(),
            tall: None,
            cursor: None,
        }
    }
    /// The line a row is on.
    pub(super) fn line(&self, key: Key) -> Option<usize> {
        self.lines.get(&key).copied()
    }
    /// Where a row is drawn at this instant.
    fn at(&self, key: Key, now: Instant) -> Option<f32> {
        match self.moving.get(&key) {
            Some(motion) => Some(motion.y.at(now)),
            None => self.line(key).map(slot),
        }
    }
    fn settle(&mut self, now: Instant) {
        self.moving.retain(|_, motion| !motion.over(now));
        self.gone.retain(|gone| !gone.motion.over(now));
    }

    /// Takes new rows with nothing moving: a menu that just opened.
    pub(super) fn snap(&mut self, keys: &[Key]) {
        if self.keys != keys {
            self.keys = keys.to_vec();
            self.lines = keys.iter().copied().zip(0..).collect();
        }
        self.moving.clear();
        self.gone.clear();
    }

    /// The list scrolled `by` on its own. Every row in view before or after
    /// starts as far back, and glides to its line.
    fn shift(&mut self, by: f32, view: View, now: Instant) {
        if by == 0. {
            return;
        }
        let before = View {
            top: view.top - by,
            ..view
        };
        let count = self.keys.len();
        let rested = (view.lines(count).chain(before.lines(count)))
            .filter_map(|line| {
                let key = self.keys[line];
                let y = travel(slot(line) + by, slot(line), view, now)?;
                (!self.moving.contains_key(&key)).then_some((key, y))
            })
            .collect::<Vec<_>>();
        let lines = &self.lines;
        self.moving.retain(|key, motion| {
            let from = motion.y.at(now) + by;
            let to = lines.get(key).map_or(motion.y.to, |line| slot(*line));
            match motion.kind {
                Kind::Fade { .. } => motion.y = Ease::new(from, to, now),
                _ => match travel(from, to, view, now) {
                    Some(y) => motion.y = y,
                    None => return false,
                },
            }
            true
        });
        for (key, y) in rested {
            let motion = Motion {
                y,
                alpha: Ease::still(1., now),
                kind: Kind::Glide,
            };
            self.moving.insert(key, motion);
        }
        for gone in &mut self.gone {
            let y = &mut gone.motion.y;
            *y = Ease::new(y.at(now) + by, y.to, now)
        }
        if let Some(cursor) = &mut self.cursor {
            cursor.last += by
        }
    }

    /// Takes new rows, each moving from where it is drawn now. `by` is how
    /// far the list scrolls with the change and `view` what shows after it.
    /// `kin` are the listings of a model whose star was pressed: a new one
    /// flies in from another, one that leaves flies back to another.
    /// `ghost` hands over the row that was on a line of the old list.
    pub(super) fn retarget(
        &mut self,
        keys: &[Key],
        by: f32,
        view: View,
        kin: &[Key],
        now: Instant,
        mut ghost: impl FnMut(usize) -> T,
    ) {
        self.settle(now);
        if self.keys == keys {
            return self.shift(by, view, now);
        }
        let lines = (keys.iter().copied().zip(0..)).collect::<HashMap<Key, usize>>();
        let was_keys = mem::take(&mut self.keys);
        let was_lines = mem::take(&mut self.lines);
        let was_moving = mem::take(&mut self.moving);
        // Rows still fading out from the change before this one are dropped:
        // typing fast must not pile them up. One that comes back to its
        // place takes over from its ghost.
        let faded = (self.gone.drain(..))
            .filter(|gone| matches!(gone.motion.kind, Kind::Fade { .. }))
            .map(|gone| {
                let motion = gone.motion;
                (gone.key, (motion.y.at(now) + by, motion.alpha.at(now)))
            })
            .collect::<HashMap<_, _>>();
        // Where a row of the old list is drawn, under the new scroll offset.
        let drawn = |key: Key, line: usize| {
            was_moving
                .get(&key)
                .map_or(slot(line), |motion| motion.y.at(now))
                + by
        };
        let pointed = self.cursor.as_ref().and_then(|cursor| {
            let line = *was_lines.get(&cursor.key)?;
            Some((cursor.key, drawn(cursor.key, line)))
        });

        // The rows that were at rest or gliding go on gliding, as many of
        // them as still follow one another in the same order.
        let stayed = (keys.iter().enumerate())
            .filter_map(|(line, key)| {
                let before = *was_lines.get(key)?;
                let kind = was_moving.get(key).map(|motion| motion.kind);
                matches!(kind, None | Some(Kind::Glide)).then_some((line, before))
            })
            .collect::<Vec<_>>();
        let order = stayed.iter().map(|stay| stay.1).collect::<Vec<_>>();
        let mut steady = vec![false; keys.len()];
        for ((line, _), kept) in stayed.iter().zip(rising(&order)) {
            steady[*line] = kept
        }
        let glides = |key: Key| lines.get(&key).is_some_and(|line| steady[*line]);

        // A starred model's new listing lifts off from the one that leaves
        // (a recent model turning favorite), else from one that stays. A
        // listing that leaves with nowhere to hand over flies to one that
        // stays.
        let stays = |key: &Key| was_lines.contains_key(key) && lines.contains_key(key);
        let leaves = |key: &Key| was_lines.contains_key(key) && !lines.contains_key(key);
        let landing = (kin.iter().copied())
            .find(|key| lines.contains_key(key) && !was_lines.contains_key(key));
        let home = kin.iter().copied().find(stays);
        let origin = landing.and_then(|_| kin.iter().copied().find(leaves).or(home));

        let mut moving = HashMap::new();
        let mut gone = Vec::new();
        let still = |at: f32| Ease::still(at, now);
        for (line, &key) in keys.iter().enumerate() {
            let to = slot(line);
            let Some(&before) = was_lines.get(&key) else {
                if Some(key) == landing
                    && let Some(origin) = origin
                {
                    let from = drawn(origin, was_lines[&origin]);
                    if let Some(y) = travel(from, to, view, now) {
                        let (alpha, kind) = (still(1.), Kind::Fly);
                        moving.insert(key, Motion { y, alpha, kind });
                    }
                } else if view.shows(to) {
                    let left = (faded.get(&key))
                        .filter(|ghost| (ghost.0 - to).abs() < 0.5)
                        .map_or(0., |ghost| ghost.1);
                    let (above, below) = around(keys, line, glides);
                    let motion = Motion {
                        y: still(to),
                        alpha: Ease::new(left, 1., now),
                        kind: Kind::Fade { above, below },
                    };
                    moving.insert(key, motion);
                }
                continue;
            };
            let from = drawn(key, before);
            let motion = was_moving.get(&key);
            match motion.map(|motion| motion.kind) {
                None | Some(Kind::Glide) if steady[line] => {
                    if let Some(y) = travel(from, to, view, now) {
                        let (alpha, kind) = (still(1.), Kind::Glide);
                        moving.insert(key, Motion { y, alpha, kind });
                    }
                }
                Some(Kind::Fly) => {
                    if let Some(y) = travel(from, to, view, now) {
                        let (alpha, kind) = (still(1.), Kind::Fly);
                        moving.insert(key, Motion { y, alpha, kind });
                    }
                }
                // Still fading in on the spot: it goes on.
                Some(Kind::Fade { .. }) if (from - to).abs() < 0.5 => {
                    if let Some(motion) = motion.filter(|_| view.shows(to)) {
                        let (above, below) = around(keys, line, glides);
                        let motion = Motion {
                            y: still(to),
                            alpha: motion.alpha,
                            kind: Kind::Fade { above, below },
                        };
                        moving.insert(key, motion);
                    }
                }
                // It changed places with rows that glide, and would cross
                // them: it fades out there and in here.
                _ => {
                    if view.shows(from) {
                        let alpha = motion.map_or(1., |motion| motion.alpha.at(now));
                        let (above, below) = around(&was_keys, before, glides);
                        let motion = Motion {
                            y: still(from),
                            alpha: Ease::new(alpha, 0., now),
                            kind: Kind::Fade { above, below },
                        };
                        let what = ghost(before);
                        gone.push(Gone { key, what, motion });
                    }
                    if view.shows(to) {
                        let (above, below) = around(keys, line, glides);
                        let motion = Motion {
                            y: still(to),
                            alpha: Ease::new(0., 1., now),
                            kind: Kind::Fade { above, below },
                        };
                        moving.insert(key, motion);
                    }
                }
            }
        }
        for (before, &key) in was_keys.iter().enumerate() {
            // The row a new listing lifted off from became that listing.
            if lines.contains_key(&key) || Some(key) == origin {
                continue;
            }
            let from = drawn(key, before);
            let motion = was_moving.get(&key);
            let motion = if kin.contains(&key)
                && let Some(home) = home
            {
                travel(from, slot(lines[&home]), view, now).map(|y| Motion {
                    y,
                    alpha: still(1.),
                    kind: Kind::Fly,
                })
            } else if view.shows(from) && motion.is_none_or(|motion| motion.kind != Kind::Fly) {
                let alpha = motion.map_or(1., |motion| motion.alpha.at(now));
                let (above, below) = around(&was_keys, before, glides);
                Some(Motion {
                    y: still(from),
                    alpha: Ease::new(alpha, 0., now),
                    kind: Kind::Fade { above, below },
                })
            } else {
                None
            };
            if let Some(motion) = motion {
                let what = ghost(before);
                gone.push(Gone { key, what, motion });
            }
        }

        // A search swaps rows on the spot: there the row that leaves goes
        // first, then the new one comes.
        let fades = |motion: &Motion| matches!(motion.kind, Kind::Fade { .. });
        let meets = |a: &Motion, b: &Motion| (a.y.to - b.y.to).abs() < ROW;
        let coming = (moving.values().copied())
            .filter(|motion| fades(motion))
            .collect::<Vec<_>>();
        let going = (gone.iter().map(|gone| gone.motion))
            .filter(|motion| fades(motion))
            .collect::<Vec<_>>();
        for motion in gone.iter_mut().map(|gone| &mut gone.motion) {
            if fades(motion) && coming.iter().any(|other| meets(motion, other)) {
                motion.alpha = motion.alpha.within(0., HANDOVER)
            }
        }
        for motion in moving.values_mut() {
            if fades(motion) && going.iter().any(|other| meets(motion, other)) {
                let alpha = Ease::new(motion.alpha.at(now), 1., now);
                motion.alpha = alpha.within(HANDOVER, 1.)
            }
        }

        self.keys = keys.to_vec();
        self.lines = lines;
        self.moving = moving;
        self.gone = gone;
        // The highlight rides its row. Where the row did not glide but
        // faded across, the highlight comes over from where it was.
        let rode = pointed.and_then(|(key, before)| Some((before, self.at(key, now)?)));
        if let Some(cursor) = &mut self.cursor {
            cursor.last += by;
            if let Some((before, after)) = rode
                && (before - after).abs() > 0.5
            {
                let reach = view.reach();
                let from = (before + cursor.slide.at(now) - after).clamp(-reach, reach);
                cursor.slide = Ease::new(from, 0., now)
            }
        }
    }

    /// The height of the list on this frame, on its way to `to`.
    pub(super) fn stretch(&mut self, to: f32, now: Instant, animate: bool) -> f32 {
        match &mut self.tall {
            Some(tall) if animate => {
                if tall.to != to {
                    *tall = Ease::new(tall.at(now), to, now)
                }
            }
            tall => *tall = Some(Ease::still(to, now)),
        }
        self.tall.map_or(to, |tall| tall.at(now))
    }

    /// Puts the highlight on a row, `tall` high. It glides there from the
    /// row it was on, never further than `reach`.
    pub(super) fn point(
        &mut self,
        key: Option<Key>,
        tall: f32,
        reach: f32,
        now: Instant,
        animate: bool,
    ) {
        let Some((key, row)) = key.and_then(|key| Some((key, self.at(key, now)?))) else {
            self.cursor = None;
            return;
        };
        match &mut self.cursor {
            Some(cursor) if animate => {
                if cursor.key != key {
                    let from = (cursor.last - row).clamp(-reach, reach);
                    cursor.slide = Ease::new(from, 0., now);
                    cursor.key = key
                }
                if cursor.tall.to != tall {
                    cursor.tall = Ease::new(cursor.tall.at(now), tall, now)
                }
            }
            cursor => {
                *cursor = Some(Cursor {
                    key,
                    slide: Ease::still(0., now),
                    tall: Ease::still(tall, now),
                    last: row,
                })
            }
        }
    }

    fn place(&self, who: Who<T>, motion: &Motion, view: View, now: Instant) -> Option<Placed<T>> {
        let y = motion.y.at(now);
        if !view.shows(y) {
            return None;
        }
        let mut placed = Placed {
            who,
            y,
            alpha: motion.alpha.at(now),
            clip: None,
            lift: 0.,
        };
        match motion.kind {
            Kind::Glide => {}
            Kind::Fade { above, below } => {
                let edge = |key: Option<Key>| key.and_then(|key| self.at(key, now));
                let top = edge(above).map_or(y, |edge| y.max(edge + ROW));
                let bottom = edge(below).map_or(y + ROW, |edge| edge.min(y + ROW));
                if bottom - top < 0.5 {
                    return None;
                }
                placed.clip = (top > y || bottom < y + ROW).then_some((top, bottom))
            }
            Kind::Fly => {
                let left = (y - motion.y.to).abs();
                placed.lift = (left / LANDING).min(1.);
                if matches!(placed.who, Who::Gone(..)) {
                    placed.lift = (left / MEETING).min(1.);
                    placed.alpha = placed.lift
                }
            }
        }
        Some(placed)
    }

    /// What to draw now, for a list scrolled and sized as `view`.
    pub(super) fn frame(&mut self, view: View, now: Instant) -> Frame<T> {
        self.settle(now);
        let layer = |motion: &Motion| match motion.kind {
            Kind::Fade { .. } => 0,
            Kind::Glide => 1,
            Kind::Fly => 2,
        };
        let mut rows = Vec::new();
        for gone in &self.gone {
            let who = Who::Gone(gone.key, gone.what.clone());
            let placed = self.place(who, &gone.motion, view, now);
            rows.extend(placed.map(|placed| (layer(&gone.motion), placed)))
        }
        for line in view.lines(self.keys.len()) {
            if !self.moving.contains_key(&self.keys[line]) {
                let placed = Placed {
                    who: Who::Line(line),
                    y: slot(line),
                    alpha: 1.,
                    clip: None,
                    lift: 0.,
                };
                rows.push((1, placed))
            }
        }
        for (key, motion) in &self.moving {
            let placed = self.place(Who::Line(self.lines[key]), motion, view, now);
            rows.extend(placed.map(|placed| (layer(motion), placed)))
        }
        // Back to front; the order within a layer only has to be the same
        // on every frame.
        rows.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.y.total_cmp(&b.1.y)));

        let row = (self.cursor.as_ref()).and_then(|cursor| self.at(cursor.key, now));
        let mut gliding = false;
        let cursor = self.cursor.as_mut().zip(row).map(|(cursor, row)| {
            cursor.last = row + cursor.slide.at(now);
            gliding = !cursor.slide.done(now) || !cursor.tall.done(now);
            (cursor.last, cursor.tall.at(now))
        });
        Frame {
            rows: rows.into_iter().map(|row| row.1).collect(),
            cursor,
            moving: gliding
                || !self.moving.is_empty()
                || !self.gone.is_empty()
                || self.tall.is_some_and(|tall| !tall.done(now)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Flow, Frame, Instant, Key, ROW, View, Who, anchored, reveal, rising};
    use std::time::Duration;

    const VIEW: View = View {
        top: 0.,
        tall: 400.,
    };
    /// When a change made at 0 is over, in milliseconds.
    const END: u64 = super::GLIDE as u64;

    /// A flow showing `keys`, at rest. Its ghosts are the lines they left.
    fn flow(keys: &[Key]) -> Flow<usize> {
        let mut flow = Flow::new();
        flow.snap(keys);
        flow
    }
    fn later(start: Instant, ms: u64) -> Instant {
        start + Duration::from_millis(ms)
    }
    fn near(a: f32, b: f32) -> bool {
        (a - b).abs() < 1e-3
    }
    /// Where the row with this key is drawn, and how opaque.
    fn row(frame: &Frame<usize>, keys: &[Key], key: Key) -> Option<(f32, f32)> {
        frame
            .rows
            .iter()
            .find(|placed| matches!(placed.who, Who::Line(line) if keys[line] == key))
            .map(|placed| (placed.y, placed.alpha))
    }
    fn ghost(frame: &Frame<usize>, key: Key) -> Option<&super::Placed<usize>> {
        frame
            .rows
            .iter()
            .find(|placed| matches!(placed.who, Who::Gone(gone, _) if gone == key))
    }
    /// Every row drawn from a list at rest: its line and where it is.
    fn rest(frame: &Frame<usize>) -> Vec<(usize, f32)> {
        assert!(!frame.moving);
        frame
            .rows
            .iter()
            .map(|placed| {
                let Who::Line(line) = placed.who else {
                    panic!("a row that left is still drawn")
                };
                assert_eq!((placed.alpha, placed.clip, placed.lift), (1., None, 0.));
                (line, placed.y)
            })
            .collect()
    }

    #[test]
    fn rows_below_a_row_that_leaves_glide_up_over_it() {
        let start = Instant::now();
        let mut flow = flow(&[1, 2, 3, 4]);
        let keys = [1, 3, 4];
        flow.retarget(&keys, 0., VIEW, &[], start, |line| line);

        // Nothing has moved yet at the instant of the change.
        let frame = flow.frame(VIEW, start);
        assert_eq!(row(&frame, &keys, 3), Some((2. * ROW, 1.)));
        assert_eq!(row(&frame, &keys, 4), Some((3. * ROW, 1.)));
        let left = ghost(&frame, 2).unwrap();
        assert_eq!((left.y, left.alpha, left.clip), (ROW, 1., None));

        // Midway the row below is part of the way up, and what is left of
        // the row that went ends where that one begins.
        let frame = flow.frame(VIEW, later(start, 40));
        let (y, _) = row(&frame, &keys, 3).unwrap();
        assert!(y > ROW && y < 2. * ROW, "{y}");
        assert!(near(row(&frame, &keys, 4).unwrap().0, y + ROW));
        let left = ghost(&frame, 2).unwrap();
        assert!(left.alpha > 0. && left.alpha < 1.);
        assert_eq!(left.clip, Some((ROW, y)));
        assert!(frame.moving);

        let frame = flow.frame(VIEW, later(start, END));
        assert_eq!(rest(&frame), [(0, 0.), (1, ROW), (2, 2. * ROW)]);
    }

    #[test]
    fn a_new_row_shows_in_the_gap_that_opens_for_it() {
        let start = Instant::now();
        let mut flow = flow(&[1, 3]);
        let keys = [1, 2, 3];
        flow.retarget(&keys, 0., VIEW, &[], start, |line| line);
        let frame = flow.frame(VIEW, later(start, 30));
        let below = row(&frame, &keys, 3).unwrap().0;
        assert!(below > ROW && below < 2. * ROW);
        let new = frame
            .rows
            .iter()
            .find(|placed| matches!(placed.who, Who::Line(1)))
            .unwrap();
        assert_eq!((new.y, new.clip), (ROW, Some((ROW, below))));
        assert!(new.alpha > 0. && new.alpha < 1.);
        // It is drawn behind the rows that glide.
        assert!(matches!(frame.rows[0].who, Who::Line(1)));
        let frame = flow.frame(VIEW, later(start, END));
        assert_eq!(rest(&frame), [(0, 0.), (1, ROW), (2, 2. * ROW)]);
    }

    #[test]
    fn a_row_replaced_on_the_spot_goes_before_the_new_one_comes() {
        let start = Instant::now();
        let mut flow = flow(&[1, 2, 3]);
        let keys = [1, 9, 3];
        flow.retarget(&keys, 0., VIEW, &[], start, |line| line);
        let (mut went, mut came) = (false, false);
        for ms in (0..=END).step_by(10) {
            let frame = flow.frame(VIEW, later(start, ms));
            let old = ghost(&frame, 2).map_or(0., |left| left.alpha);
            let new = row(&frame, &keys, 9).map_or(0., |new| new.1);
            assert!(old == 0. || new == 0., "{ms}: {old} {new}");
            went |= old > 0. && old < 1.;
            came |= new > 0. && new < 1.;
        }
        assert!(went && came);
        assert_eq!(rest(&flow.frame(VIEW, later(start, END))).len(), 3);
    }

    #[test]
    fn a_change_in_flight_starts_from_what_is_drawn() {
        let start = Instant::now();
        let mut flow = flow(&[1, 2, 3]);
        let (folded, open) = ([1, 3], [1, 2, 3]);
        flow.retarget(&folded, 0., VIEW, &[], start, |line| line);
        let turn = later(start, 50);
        let frame = flow.frame(VIEW, turn);
        let below = row(&frame, &folded, 3).unwrap().0;
        let left = ghost(&frame, 2).unwrap().alpha;

        // Unfolded again before the fold was over.
        flow.retarget(&open, 0., VIEW, &[], turn, |line| line);
        let frame = flow.frame(VIEW, turn);
        assert_eq!(row(&frame, &open, 3), Some((below, 1.)));
        let back = row(&frame, &open, 2).unwrap();
        assert_eq!(back.0, ROW);
        assert!((back.1 - left).abs() < 1e-5, "{} {left}", back.1);
        assert!(ghost(&frame, 2).is_none());
        // It takes its full time from there, and ends where it belongs.
        assert!(flow.frame(VIEW, later(turn, END - 10)).moving);
        let frame = flow.frame(VIEW, later(turn, END));
        assert_eq!(rest(&frame), [(0, 0.), (1, ROW), (2, 2. * ROW)]);
    }

    #[test]
    fn a_long_list_moves_only_the_rows_in_view() {
        let start = Instant::now();
        let all = (0..3000).collect::<Vec<Key>>();
        let mut flow = flow(&all);
        // A section of 2000 rows folds away under line 3.
        let keys = (0..4).chain(2004..3000).collect::<Vec<Key>>();
        let mut ghosts = 0;
        flow.retarget(&keys, 0., VIEW, &[], start, |line| {
            ghosts += 1;
            line
        });
        // Six rows fade out under the heading, six arrive from below.
        assert_eq!(ghosts, 6);
        assert_eq!(flow.moving.len(), 6);
        // The first of them comes from just under the list, not from the
        // 80 000 pixels it really was away.
        let frame = flow.frame(VIEW, start);
        assert_eq!(row(&frame, &keys, 2004), None);
        let frame = flow.frame(VIEW, later(start, 60));
        let (y, _) = row(&frame, &keys, 2004).unwrap();
        assert!(y > 4. * ROW && y < VIEW.tall, "{y}");
        let frame = flow.frame(VIEW, later(start, END));
        assert_eq!(rest(&frame).len(), 10);
        assert!(flow.moving.is_empty());
    }

    #[test]
    fn a_row_that_changes_places_fades_across_instead_of_crossing() {
        let start = Instant::now();
        let mut flow = flow(&[1, 2, 3, 4]);
        let keys = [1, 4, 2, 3];
        flow.retarget(&keys, 0., VIEW, &[], start, |line| line);
        let frame = flow.frame(VIEW, later(start, 30));
        // 2 and 3 keep their order and glide down; 4 would have to pass
        // through them.
        let (two, three) = (
            row(&frame, &keys, 2).unwrap(),
            row(&frame, &keys, 3).unwrap(),
        );
        assert!(two.0 > ROW && two.0 < 2. * ROW && two.1 == 1.);
        assert!(near(three.0, two.0 + ROW));
        let there = ghost(&frame, 4).unwrap();
        assert_eq!(there.y, 3. * ROW);
        assert_eq!(there.clip, Some((three.0 + ROW, 4. * ROW)));
        let here = row(&frame, &keys, 4).unwrap();
        assert_eq!(here.0, ROW);
        assert!(here.1 > 0. && here.1 < 1.);
    }

    #[test]
    fn a_starred_row_flies_to_favorites_over_the_rows_between() {
        let start = Instant::now();
        // 9 is the model's listing under its provider, 8 its new one.
        let mut flow = flow(&[1, 2, 3, 9]);
        let keys = [7, 8, 1, 2, 3, 9];
        flow.retarget(&keys, 0., VIEW, &[8, 9], start, |line| line);
        let frame = flow.frame(VIEW, start);
        let last = frame.rows.last().unwrap();
        assert!(matches!(last.who, Who::Line(1)));
        assert_eq!((last.y, last.alpha, last.lift), (3. * ROW, 1., 1.));
        let frame = flow.frame(VIEW, later(start, 40));
        let last = frame.rows.last().unwrap();
        assert!(matches!(last.who, Who::Line(1)));
        assert!(last.y > ROW && last.y < 3. * ROW && last.clip.is_none());
        assert_eq!(last.lift, 1.);
        // The card is gone by the time it lands.
        let frame = flow.frame(VIEW, later(start, END * 9 / 10));
        let lift = frame.rows.last().unwrap().lift;
        assert!(lift > 0. && lift < 1., "{lift}");
        let frame = flow.frame(VIEW, later(start, END));
        assert_eq!(rest(&frame).len(), 6);
    }

    #[test]
    fn the_starred_row_stays_under_the_pointer_when_the_list_can_scroll() {
        let start = Instant::now();
        let view = View {
            top: 120.,
            tall: 400.,
        };
        let all = (0..40).collect::<Vec<Key>>();
        let mut flow = flow(&all);
        // Row 9 is starred: a caption and its new listing come in on top.
        let keys = [100, 101].into_iter().chain(0..40).collect::<Vec<Key>>();
        let to = anchored(view.top, 9, 11, Some(1));
        assert_eq!(to, 200.);
        let after = View { top: to, ..view };
        flow.retarget(&keys, to - view.top, after, &[101, 9], start, |line| line);
        for ms in [0, 10, 90, END] {
            let frame = flow.frame(after, later(start, ms));
            // Where it was on screen: 9 × 40 − 120.
            assert_eq!(row(&frame, &keys, 9).unwrap().0 - after.top, 240.);
            // The rows above it kept their distance.
            assert_eq!(row(&frame, &keys, 6).unwrap().0 - after.top, 120.);
            // The new listing leaves upwards from there.
            if ms == 10 {
                let flying = frame.rows.last().unwrap();
                assert!(matches!(flying.who, Who::Line(1)) && flying.lift == 1.);
                assert!(flying.y - after.top < 240.);
            }
        }
    }

    #[test]
    fn an_unstarred_favorite_flies_home_and_dissolves_there() {
        let start = Instant::now();
        let mut flow = flow(&[7, 8, 1, 2, 9]);
        let keys = [1, 2, 9];
        flow.retarget(&keys, 0., VIEW, &[8, 9], start, |line| line);
        let frame = flow.frame(VIEW, later(start, 20));
        let left = ghost(&frame, 8).unwrap();
        assert!(left.y > ROW && left.y < 2. * ROW);
        assert_eq!((left.alpha, left.lift, left.clip), (1., 1., None));
        assert!(matches!(frame.rows.last().unwrap().who, Who::Gone(8, 1)));
        // The caption it leaves empty fades where it stood.
        assert!(ghost(&frame, 7).unwrap().alpha < 1.);
        let frame = flow.frame(VIEW, later(start, END * 9 / 10));
        let left = ghost(&frame, 8).unwrap();
        assert!(left.alpha > 0. && left.alpha < 1.);
        assert!((left.y - 2. * ROW).abs() < 1.);
        let frame = flow.frame(VIEW, later(start, END));
        assert_eq!(rest(&frame), [(0, 0.), (1, ROW), (2, 2. * ROW)]);
    }

    #[test]
    fn the_lists_own_scrolling_glides() {
        let start = Instant::now();
        let keys = (0..40).collect::<Vec<Key>>();
        let mut flow = flow(&keys);
        let after = View { top: ROW, ..VIEW };
        flow.retarget(&keys, ROW, after, &[], start, |line| line);
        // On screen nothing has moved yet.
        let frame = flow.frame(after, start);
        assert_eq!(row(&frame, &keys, 3).unwrap().0 - after.top, 3. * ROW);
        let frame = flow.frame(after, later(start, 40));
        let y = row(&frame, &keys, 3).unwrap().0 - after.top;
        assert!(y > 2. * ROW && y < 3. * ROW);
        // Pressed again before it got there: on from where it is.
        let turn = later(start, 40);
        let next = View {
            top: 2. * ROW,
            ..VIEW
        };
        flow.retarget(&keys, ROW, next, &[], turn, |line| line);
        let frame = flow.frame(next, turn);
        assert!(near(row(&frame, &keys, 3).unwrap().0 - next.top, y));
        let frame = flow.frame(next, later(turn, END));
        assert_eq!(rest(&frame)[0], (2, 2. * ROW));
    }

    #[test]
    fn the_highlight_glides_to_the_next_row_and_rides_its_own() {
        let start = Instant::now();
        let mut flow = flow(&[1, 2, 3]);
        flow.point(Some(1), ROW, 440., start, true);
        assert_eq!(flow.frame(VIEW, start).cursor, Some((0., ROW)));
        // Down to a heading, which is lit lower and less tall.
        flow.point(Some(2), 30., 440., start, true);
        assert_eq!(flow.frame(VIEW, start).cursor, Some((0., ROW)));
        let (y, tall) = flow.frame(VIEW, later(start, 40)).cursor.unwrap();
        assert!(y > 0. && y < ROW && tall > 30. && tall < ROW);
        let frame = flow.frame(VIEW, later(start, END));
        assert_eq!((frame.cursor, frame.moving), (Some((ROW, 30.)), false));

        // A row comes in above: the highlight goes down with its row.
        let turn = later(start, END + 20);
        let keys = [1, 9, 2, 3];
        flow.retarget(&keys, 0., VIEW, &[], turn, |line| line);
        flow.point(Some(2), 30., 440., turn, true);
        for ms in [0, 40, END] {
            let frame = flow.frame(VIEW, later(turn, ms));
            assert_eq!(frame.cursor.unwrap().0, row(&frame, &keys, 2).unwrap().0);
        }
    }

    #[test]
    fn the_height_follows_and_turns_back_from_where_it_is() {
        let start = Instant::now();
        let mut flow = flow(&[1]);
        assert_eq!(flow.stretch(200., start, true), 200.);
        assert_eq!(flow.stretch(120., start, true), 200.);
        let tall = flow.stretch(120., later(start, 40), true);
        assert!(tall > 120. && tall < 200.);
        assert_eq!(flow.stretch(200., later(start, 40), true), tall);
        assert_eq!(flow.stretch(200., later(start, 40 + END), true), 200.);
        // Another menu takes its size at once.
        assert_eq!(flow.stretch(80., later(start, 40 + END), false), 80.);
    }

    #[test]
    fn the_longest_rising_run_is_kept() {
        assert_eq!(rising(&[0, 1, 2]), [true, true, true]);
        assert_eq!(rising(&[0, 3, 1, 2]), [true, false, true, true]);
        assert_eq!(rising(&[2, 0, 1]), [false, true, true]);
        assert_eq!(rising(&[]), [] as [bool; 0]);
    }

    #[test]
    fn the_pointer_keeps_its_row_unless_that_hides_the_landing() {
        // A favorite was added above row 9: the list follows it down.
        assert_eq!(anchored(120., 9, 10, None), 160.);
        assert_eq!(anchored(120., 9, 10, Some(1)), 160.);
        // Removed again: back up.
        assert_eq!(anchored(160., 10, 9, None), 120.);
        // The first favorite ever lands on line 1, in view at the top:
        // following the row would scroll it out.
        assert_eq!(anchored(0., 9, 11, Some(1)), 0.);
        assert_eq!(anchored(40., 9, 10, Some(1)), 40.);
        // With favorites above it, it still shows after following.
        assert_eq!(anchored(0., 9, 10, Some(3)), 40.);
    }

    #[test]
    fn the_cursor_is_scrolled_to_by_the_shortest_way() {
        assert_eq!(reveal(0., 200., 2, 2), 0.);
        assert_eq!(reveal(0., 200., 5, 5), 40.);
        assert_eq!(reveal(120., 200., 1, 2), 40.);
        assert_eq!(reveal(120., 200., 3, 3), 120.);
    }
}
