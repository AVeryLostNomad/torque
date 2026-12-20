//! What changed in each version: the dialog that lists it, the card on the
//! first launch after an update, and what the update banner says about a
//! release on its way.
use super::*;
use chrono::NaiveDate;

/// How many entries the card shows before "See all".
const CARD_ENTRIES: usize = 3;
const CARD_WIDTH: f32 = RAIL - 2. * GAP;
/// The height of the account row at the sidebar's foot, which the card sits above.
const FOOT: f32 = 62.;

#[derive(Default)]
pub(super) struct Changelog {
    /// The installed version and the ones before it, newest first.
    releases: Vec<Notes>,
    /// What an update on its way brings, newest first.
    pending: Vec<Notes>,
    pub(super) open: bool,
    scroll: ScrollHandle,
    /// This is the first launch on the installed version: its card is up.
    card: bool,
}
impl Changelog {
    pub(super) fn replace(&mut self, releases: Vec<Notes>, pending: Vec<Notes>) {
        self.releases = releases;
        self.pending = pending;
    }
}

/// Where a version stands on this device.
#[derive(Clone, Copy, PartialEq)]
enum Standing {
    /// The update on its way, by the state the engine last gave it.
    Downloading(f32),
    Ready,
    Installing,
    /// Newer than the installed version, with nothing being fetched for it.
    Newer,
    Installed,
    Earlier,
}
struct Listed<'a> {
    version: &'a str,
    /// Absent for a version whose release said nothing about it.
    notes: Option<&'a Notes>,
    standing: Standing,
}

/// `X.Y.Z` as numbers; anything after them does not order versions here.
fn triple(version: &str) -> Option<[u64; 3]> {
    let core = version.trim_start_matches('v');
    let core = core.split(['-', '+']).next().unwrap_or(core);
    let mut parts = core.split('.').map(|part| part.parse().ok());
    let triple = [parts.next()??, parts.next()??, parts.next()??];
    parts.next().is_none().then_some(triple)
}
/// Whether `version` came after `seen`. Anything follows a version that is none.
fn later(version: &str, seen: &str) -> bool {
    match (triple(version), triple(seen)) {
        (Some(a), Some(b)) => a > b,
        (Some(_), None) => true,
        _ => false,
    }
}
/// An entry without its Markdown: for one line of plain text.
fn plain(markdown: &str) -> String {
    let mut out = String::with_capacity(markdown.len());
    let mut rest = markdown;
    while let Some(c) = rest.chars().next() {
        rest = &rest[c.len_utf8()..];
        match c {
            '*' | '`' => {}
            '\\' => {
                if let Some(next) = rest.chars().next() {
                    out.push(next);
                    rest = &rest[next.len_utf8()..];
                }
            }
            // `[text](address)` reads as its text.
            '[' => {
                let link = rest.split_once("](").and_then(|(text, after)| {
                    let (_, after) = after.split_once(')')?;
                    (!text.contains(['[', ']'])).then_some((text, after))
                });
                match link {
                    Some((text, after)) => {
                        out.push_str(&plain(text));
                        rest = after;
                    }
                    None => out.push(c),
                }
            }
            _ => out.push(c),
        }
    }
    out
}
/// "December 21, 2026" for `2026-12-21`.
fn long_date(date: &str) -> String {
    NaiveDate::parse_from_str(date, "%Y-%m-%d")
        .map(|day| day.format("%B %-d, %Y").to_string())
        .unwrap_or_default()
}
fn entries(notes: &[Notes]) -> impl Iterator<Item = &String> {
    notes
        .iter()
        .flat_map(|notes| &notes.sections)
        .flat_map(|group| &group.items)
}
/// A coloured dot and a word: how the app marks a state everywhere.
fn mark_standing(color: u32, text: impl Into<SharedString>) -> Div {
    row()
        .gap(px(6.))
        .flex_shrink_0()
        .child(dot(color))
        .child(dim(text))
}

impl Torque {
    /// Called once, with the first state: the first launch on a later version
    /// than this device last saw raises the card. A profile without any
    /// preferences is a new install, to which nothing is new.
    pub(super) fn greet_version(&mut self, fresh: bool, version: &str, cx: &mut Context<Self>) {
        if !later(version, &self.prefs().seen_version) {
            return;
        }
        self.changelog.card = !fresh;
        let version = version.to_owned();
        // Remembered now, so the card comes up once however this run ends.
        self.update_prefs(|prefs| prefs.seen_version = version, cx);
    }
    /// Opens the dialog with `version` at the top, or the installed one.
    pub(super) fn show_changelog(&mut self, version: &str, cx: &mut Context<Self>) {
        let version = if version.is_empty() {
            self.workspace.version.as_str()
        } else {
            version
        };
        let at = self.listed().iter().position(|l| l.version == version);
        self.changelog.scroll = ScrollHandle::new();
        self.changelog.scroll.scroll_to_top_of_item(at.unwrap_or(0));
        self.changelog.open = true;
        // Reading everything is one way to be done with the card.
        self.changelog.card = false;
        self.popup = Popup::None;
        cx.notify()
    }
    /// True when the dialog was open.
    pub(super) fn close_changelog(&mut self) -> bool {
        std::mem::take(&mut self.changelog.open)
    }
    /// Every version there is something to say about, newest first: what an
    /// update brings, then the installed version, then the ones before it.
    fn listed(&self) -> Vec<Listed<'_>> {
        let installed = self.workspace.version.as_str();
        let log = &self.changelog;
        let coming = self
            .release
            .as_ref()
            .filter(|r| r.version != installed)
            .and_then(|r| {
                let standing = match r.state.as_str() {
                    "downloading" => Standing::Downloading(r.progress.clamp(0., 1.)),
                    "ready" => Standing::Ready,
                    "installing" => Standing::Installing,
                    _ => return None,
                };
                Some((r.version.as_str(), standing))
            });
        let mut listed = Vec::with_capacity(log.pending.len() + log.releases.len() + 2);
        // An update is listed even when its release said nothing about it.
        if let Some((version, standing)) = coming
            && log.pending.iter().all(|notes| notes.version != version)
        {
            listed.push(Listed {
                version,
                notes: None,
                standing,
            });
        }
        listed.extend(log.pending.iter().map(|notes| Listed {
            version: &notes.version,
            notes: Some(notes),
            standing: match coming {
                Some((version, standing)) if version == notes.version => standing,
                _ => Standing::Newer,
            },
        }));
        if !installed.is_empty() && log.releases.iter().all(|notes| notes.version != installed) {
            listed.push(Listed {
                version: installed,
                notes: None,
                standing: Standing::Installed,
            });
        }
        listed.extend(log.releases.iter().map(|notes| Listed {
            version: &notes.version,
            notes: Some(notes),
            standing: if notes.version == installed {
                Standing::Installed
            } else {
                Standing::Earlier
            },
        }));
        listed
    }
    fn version_block(&self, index: usize, listed: &Listed, cx: &mut Context<Self>) -> Div {
        let version = listed.version;
        let date = listed.notes.map(|n| long_date(&n.date)).unwrap_or_default();
        let standing = match listed.standing {
            Standing::Downloading(progress) => Some(mark_standing(
                CYAN,
                format!("Downloading · {}%", (progress * 100.) as u32),
            )),
            Standing::Ready => Some(mark_standing(ACCENT, "Ready to install")),
            Standing::Installing => Some(mark_standing(ACCENT, "Installing…")),
            Standing::Installed => Some(mark_standing(MINT, "Installed")),
            Standing::Newer | Standing::Earlier => None,
        };
        let groups = listed.notes.map_or(&[][..], |n| n.sections.as_slice());
        let mut block = col()
            .w_full()
            .flex_shrink_0()
            .gap(px(10.))
            .py(px(16.))
            .when(index > 0, |el| el.border_t_1().border_color(rgba(LINE)))
            .child(
                row()
                    .gap(px(10.))
                    .min_h(px(30.))
                    .child(heading(format!("Torque {version}")).text_size(px(15.)))
                    .when(!date.is_empty(), |el| el.child(dim(date)))
                    .child(space())
                    .children(standing)
                    .when(listed.standing == Standing::Ready, |el| {
                        el.child(
                            primary("changelog-install", "Restart to update", "rotate-cw")
                                .h(px(30.))
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.issue(json!({"op":"installUpdate"}), cx)
                                })),
                        )
                    }),
            );
        if groups.is_empty() {
            block = block.child(dim("No notes were published for this version."));
        }
        for (at, group) in groups.iter().enumerate() {
            let list = group.items.iter().fold(String::new(), |mut list, item| {
                list.push_str("- ");
                list.push_str(item);
                list.push('\n');
                list
            });
            block = block.child(
                col()
                    .gap(px(5.))
                    .when(!group.title.is_empty(), |el| {
                        el.child(eyebrow(&group.title))
                    })
                    .child(
                        // The renderer of messages, with what it is not given here:
                        // a changelog's links open over https or not at all.
                        chat::rich(format!("changelog-{version}-{at}"), &list, false)
                            .on_link_click(|url, _, _, cx| {
                                if url.starts_with("https://") {
                                    cx.open_url(url)
                                }
                            })
                            .text_size(px(13.5))
                            .line_height(px(21.))
                            .text_color(rgb(TEXT)),
                    ),
            );
        }
        block
    }
    /// The dialog: every version, newest first. The overlay gives it its
    /// corners, padding and entrance, like every dialog.
    pub(super) fn changelog_dialog(&self, cx: &mut Context<Self>) -> Div {
        let mut list = col()
            .id("changelog-list")
            .w_full()
            .flex_1()
            .min_h_0()
            .pr(px(6.))
            .overflow_y_scroll()
            .track_scroll(&self.changelog.scroll);
        for (index, listed) in self.listed().iter().enumerate() {
            list = list.child(self.version_block(index, listed, cx));
        }
        glass()
            .w(px(600.))
            .max_w_full()
            .max_h_full()
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                if this.close_changelog() {
                    cx.notify()
                }
            }))
            .child(
                row()
                    .gap(px(10.))
                    .flex_shrink_0()
                    .child(glyph("sparkles", 17.).text_color(rgb(ACCENT)))
                    .child(heading("What’s new").text_size(px(16.)))
                    .child(space())
                    .child(
                        icon_button("close-changelog", "Close", "x").on_click(cx.listener(
                            |this, _, _, cx| {
                                this.close_changelog();
                                cx.notify()
                            },
                        )),
                    ),
            )
            .child(list)
    }
    /// The card on the first launch after an update: the first few changes and
    /// the way to the rest. It is not in the way, and it goes when dismissed.
    /// It sits over the sidebar's foot; a folded sidebar has no room for it,
    /// so there it hangs under the header, clear of the message box. Folding
    /// the sidebar fades one place out and the other in.
    pub(super) fn changelog_card(
        &self,
        side: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl Iterator<Item = Div> + use<> {
        let foot = self.card_at(true, side >= RAIL, w, cx);
        let head = self.card_at(false, side < RAIL, w, cx);
        [foot, head].into_iter().flatten()
    }
    fn card_at(
        &self,
        foot: bool,
        here: bool,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<Div> {
        let version = self.workspace.version.as_str();
        let notes = self
            .changelog
            .releases
            .iter()
            .find(|notes| notes.version == version);
        let total = notes.map_or(0, |notes| entries(std::slice::from_ref(notes)).count());
        let (key, dismiss, all) = if foot {
            ("changelog-card", "dismiss-changelog", "see-changelog")
        } else {
            (
                "changelog-card-folded",
                "dismiss-changelog-folded",
                "see-changelog-folded",
            )
        };
        let shown = reveal(key, here && self.changelog.card && total > 0, 320, w, cx);
        let notes = notes.filter(|_| shown > 0.001 && total > 0)?;
        let mut card = glass()
            .occlude()
            .w(px(CARD_WIDTH))
            .p(px(14.))
            .gap(px(9.))
            .child(
                row()
                    .gap(px(8.))
                    .child(glyph("sparkles", 15.).text_color(rgb(ACCENT)))
                    .child(
                        heading(format!("What’s new in {version}"))
                            .flex_1()
                            .truncate(),
                    )
                    .child(icon_button(dismiss, "Dismiss", "x").size(px(24.)).on_click(
                        cx.listener(|this, _, _, cx| {
                            this.changelog.card = false;
                            cx.notify()
                        }),
                    )),
            );
        for item in entries(std::slice::from_ref(notes)).take(CARD_ENTRIES) {
            card = card.child(
                row()
                    .items_start()
                    .gap(px(8.))
                    .child(div().mt(px(6.)).child(dot(FAINT)))
                    .child(label(plain(item)).flex_1().line_clamp(2).text_ellipsis()),
            );
        }
        let more = total.saturating_sub(CARD_ENTRIES);
        card = card.child(
            row()
                .gap(px(8.))
                .mt(px(2.))
                .when(more > 0, |el| el.child(dim(format!("and {more} more"))))
                .child(space())
                .child(
                    button(all, "See all", "arrow-right")
                        .h(px(28.))
                        .on_click(cx.listener(|this, _, _, cx| this.show_changelog("", cx))),
                ),
        );
        let slide = (1. - shown) * 10.;
        let place = div().absolute().opacity(shown).child(card);
        Some(if foot {
            place.left(px(2. * GAP)).bottom(px(2. * GAP + FOOT - slide))
        } else {
            place
                .left(px(SLIM + 3. * GAP))
                .top(px(TOP + 3. * GAP - slide))
        })
    }
    /// The update banner's text, followed by how much the release changes. The
    /// text comes first: on a narrow window the count wraps onto a second line
    /// that the banner does not show.
    pub(super) fn banner_text(&self, text: Div) -> Div {
        let mut changes = entries(&self.changelog.pending);
        let summary = match (changes.next(), changes.count()) {
            (None, _) => String::new(),
            (Some(only), 0) => short(&plain(only), 60),
            (Some(_), more) => format!("{} changes", more + 1),
        };
        row()
            .flex_1()
            .flex_wrap()
            .justify_between()
            .gap_x(px(12.))
            .h(px(19.))
            .overflow_hidden()
            .child(text.max_w_full())
            .when(!summary.is_empty(), |el| el.child(dim(summary).h(px(19.))))
    }
    /// The way from the banner to what its release changes.
    pub(super) fn banner_notes(&self, release: &Release, cx: &mut Context<Self>) -> Control {
        let version = release.version.clone();
        button("update-notes", "What’s new", "")
            .h(px(30.))
            .on_click(cx.listener(move |this, _, _, cx| this.show_changelog(&version, cx)))
    }
    /// Settings › General, beside "Check for updates".
    pub(super) fn changelog_button(&self, cx: &mut Context<Self>) -> Control {
        button("whats-new", "What’s new", "sparkles")
            .on_click(cx.listener(|this, _, _, cx| this.show_changelog("", cx)))
    }
}

#[cfg(test)]
mod tests {
    // Named one by one: a glob would bring in the toolkit's own `test`
    // attribute in place of the standard one.
    use super::{later, long_date, plain};

    #[test]
    fn a_later_version_is_one_with_a_higher_number() {
        assert!(later("0.2.0", "0.1.9"));
        assert!(later("0.10.0", "0.9.0"));
        assert!(later("1.0.0", "0.99.99"));
        assert!(!later("0.2.0", "0.2.0"));
        assert!(!later("0.1.0", "0.2.0"));
        // A profile from before versions were remembered has seen none of them.
        assert!(later("0.2.0", ""));
        assert!(!later("", "0.2.0"));
        assert!(!later("soon", ""));
        // A pre-release is not news over its own version.
        assert!(!later("0.2.0", "0.2.0-rc.1"));
        assert!(later("v0.3.0-rc.1", "0.2.0"));
    }

    #[test]
    fn an_entry_reads_as_plain_text_on_one_line() {
        assert_eq!(
            plain("**Run menu.** `clear` and a [link](https://example.com/a_b), done"),
            "Run menu. clear and a link, done"
        );
        assert_eq!(
            plain("Keeps snake_case and [brackets] alone"),
            "Keeps snake_case and [brackets] alone"
        );
        assert_eq!(plain(r"2 \* 3 and a trailing \"), "2 * 3 and a trailing ");
        assert_eq!(
            plain("[**bold** text](https://example.com) é"),
            "bold text é"
        );
    }

    #[test]
    fn a_date_is_written_out() {
        assert_eq!(long_date("2026-12-01"), "December 1, 2026");
        assert_eq!(long_date(""), "");
        assert_eq!(long_date("2026-13-40"), "");
    }
}
