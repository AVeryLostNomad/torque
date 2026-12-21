//! The same choices back the search box and completion at the caret. The
//! editor's atoms are the source of truth, including after undo or a draft swap.
use super::*;
use std::cell::OnceCell;

#[derive(Default)]
pub(in crate::app) struct ContextMenu {
    request: u64,
    query: Option<String>,
    files: Vec<FileEntry>,
    pending: bool,
    // Ranking is work for an edit or a reply, not every frame of a fold.
    rows: OnceCell<Rc<Vec<Pick>>>,
}
impl ContextMenu {
    pub(in crate::app) fn invalidate(&mut self) {
        self.rows.take();
    }
    pub(in crate::app) fn reset(&mut self) {
        self.request += 1;
        self.query = None;
        self.pending = false;
        self.files.clear();
        self.invalidate();
    }
    pub(in crate::app) fn receive(&mut self, request: u64, entries: Vec<FileEntry>) {
        if self.request == request {
            self.files = entries;
            self.pending = false;
            self.invalidate();
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Kind {
    Selected,
    Files,
    Repositories,
    Machines,
    Boards,
}
use Kind::{Boards, Files, Machines, Repositories, Selected};
impl Kind {
    fn key(self) -> &'static str {
        match self {
            Selected => "selected",
            Files => "files",
            Repositories => "repositories",
            Machines => "machines",
            Boards => "boards",
        }
    }
    pub(super) fn title(self) -> &'static str {
        match self {
            Selected => "In this message",
            Files => "Files",
            Repositories => "Repositories",
            Machines => "Machines",
            Boards => "Boards & cards",
        }
    }
    pub(super) fn icon(self) -> &'static str {
        match self {
            Selected => "at-sign",
            Files => "files",
            Repositories => "folder-git-2",
            Machines => "monitor",
            Boards => "columns-3",
        }
    }
}

#[derive(Clone)]
pub(super) struct Suggestion {
    pub kind: Kind,
    id: String,
    value: String,
    pub label: String,
    pub detail: String,
    pub icon: &'static str,
    pub checked: bool,
}
impl Suggestion {
    fn new(kind: Kind, value: String, label: String, detail: String, icon: &'static str) -> Self {
        Self {
            kind,
            id: value.clone(),
            value,
            label,
            detail,
            icon,
            checked: false,
        }
    }
    pub(super) fn file(path: &str, folder: bool) -> Self {
        let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
        let (tag, icon) = if folder {
            ("folder", "folder")
        } else {
            ("file", "file-text")
        };
        let id = format!("{tag}:{path}");
        Self {
            kind: Files,
            value: format!("@{id}"),
            id,
            label: name.into(),
            detail: parent.into(),
            icon,
            checked: false,
        }
    }
    pub(super) fn key(&self) -> Key {
        hashed((4u8, self.kind, &self.id))
    }
}

// Keep groups together; when filtering, place each where its best match ranks.
// Selected items have their own remove action. Inline search only completes,
// so Enter on a match can never delete an existing chip.
fn arrange_context(
    selected: Vec<Suggestion>,
    choices: impl Iterator<Item = Suggestion>,
    needle: &str,
    folded: &[String],
    inline: bool,
) -> Vec<Pick> {
    let query = fuzzy::query(needle);
    let searching = !query.is_empty();
    let mut groups =
        [Selected, Files, Repositories, Machines, Boards].map(|kind| (kind, Vec::new()));
    let picked: HashSet<_> = selected.iter().map(|s| s.id.clone()).collect();
    let mut seen = HashSet::new();
    for mut s in selected.into_iter().chain(choices) {
        if s.kind == Selected && inline && searching || !seen.insert((s.kind, s.id.clone())) {
            continue;
        }
        s.checked = s.kind != Selected && picked.contains(&s.id);
        let rank = if searching {
            let text = if s.kind == Files {
                s.id.split_once(':').unwrap().1.to_owned()
            } else {
                format!(
                    "{} {} {}",
                    s.label,
                    s.detail,
                    s.value.trim_start_matches('@')
                )
            };
            let Some(score) = query.score(&text) else {
                continue;
            };
            (query.tier(&s.label), score.round() as i32, s.label.len())
        } else {
            (0, 0, 0)
        };
        groups[s.kind as usize].1.push((rank, s));
    }
    if searching {
        for (_, rows) in &mut groups {
            rows.sort_by_key(|row| row.0);
        }
        groups[1..].sort_by_key(|(_, rows)| rows.first().map(|row| row.0));
    }
    let mut picks = Vec::new();
    for (kind, rows) in groups {
        if rows.is_empty() {
            continue;
        }
        let open = searching || !folded.iter().any(|key| key == kind.key());
        if !searching {
            picks.push(Pick::Section {
                key: kind.key().into(),
                title: kind.title().into(),
                mark: Mark::Context(kind),
                count: rows.len(),
                open,
            });
        }
        if open {
            picks.extend(rows.into_iter().map(|(_, s)| Pick::Mention(Rc::new(s))));
        }
    }
    picks
}

impl Torque {
    pub(in crate::app) fn search_context(&mut self, query: &str, cx: &mut Context<Self>) {
        let menu = &mut self.composer.context;
        if menu.query.as_deref() == Some(query) {
            return;
        }
        let fresh = menu.query.is_none();
        self.composer.choice = 0;
        menu.query = Some(query.into());
        menu.invalidate();
        if !self.workspace.cwd.is_empty() {
            menu.request += 1;
            menu.pending = true;
            let request = menu.request;
            self.issue(
                json!({"op":"mentionFiles", "query":query, "request":request, "fresh":fresh}),
                cx,
            );
        }
        if fresh
            && !self.board.loaded
            && !self.busy("boards")
            && self.project().is_some_and(|p| p.repo.is_some())
        {
            self.issue(json!({"op":"boards","cached":true}), cx)
        }
    }
    pub(super) fn context_pending(&self) -> bool {
        self.composer.context.pending
    }
    pub(super) fn context_rows(&self, inline: bool, cx: &App) -> Rc<Vec<Pick>> {
        let menu = &self.composer.context;
        menu.rows
            .get_or_init(|| {
                let field = self.composer.field.read(cx);
                let selected = field
                    .atoms()
                    .iter()
                    .filter_map(|atom| {
                        let AtomKind::Chip { icon, .. } = &atom.kind else {
                            return None;
                        };
                        let value = &field.text()[atom.range.clone()];
                        let detail = value.split_once(':').map_or(value, |(_, path)| path);
                        Some(Suggestion {
                            kind: Selected,
                            id: atom.id.to_string(),
                            value: value.into(),
                            label: atom.label.to_string(),
                            detail: if detail == atom.label.as_ref() {
                                String::new()
                            } else {
                                detail.into()
                            },
                            icon,
                            checked: false,
                        })
                    })
                    .collect();
                let files = menu
                    .files
                    .iter()
                    .map(|entry| Suggestion::file(&entry.path, entry.kind == "dir"));
                let projects = self
                    .projects
                    .iter()
                    .filter(|p| {
                        p.id != self.workspace.project
                            && p.hidden != Some(true)
                            && (p.local || p.repo.is_some())
                    })
                    .map(|p| Suggestion {
                        kind: Repositories,
                        id: format!("repo:{}", p.id),
                        value: format!("@repo:{}", p.name),
                        label: p.title().into(),
                        detail: p
                            .owner()
                            .unwrap_or(if p.local { "Local folder" } else { "GitHub" })
                            .into(),
                        icon: if p.local { "folder-git-2" } else { "github" },
                        checked: false,
                    });
                let devices = self
                    .workspace
                    .devices
                    .iter()
                    .filter(|d| d.online && self.usable(d))
                    .map(|d| {
                        Suggestion::new(
                            Machines,
                            format!("@{}", d.name),
                            d.name.clone(),
                            if self.local_project() && d.id != self.workspace.hardware.id {
                                self.remote_hint().into()
                            } else {
                                format!("{} · {} cores", d.os, d.cores)
                            },
                            "monitor",
                        )
                    });
                let boards = self.board.data.boards.iter().map(|b| {
                    Suggestion::new(
                        Boards,
                        format!("@board:{}", b.id),
                        format!("{} · #{}", b.title, b.number),
                        "GitHub Project".into(),
                        "columns-3",
                    )
                });
                let cards = self
                    .board
                    .data
                    .boards
                    .iter()
                    .flat_map(|b| &b.cards)
                    .chain(&self.board.data.issues)
                    .map(|card| {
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
                        Suggestion::new(
                            Boards,
                            value,
                            format!("{prefix}{}", card.title),
                            repo.into(),
                            "panel-top",
                        )
                    });
                let choices = files
                    .chain(projects)
                    .chain(devices)
                    .chain(boards)
                    .chain(cards);
                Rc::new(arrange_context(
                    selected,
                    choices,
                    menu.query.as_deref().unwrap_or_default(),
                    &self.prefs().folded_context,
                    inline,
                ))
            })
            .clone()
    }

    pub(super) fn focus_picker(&self, w: &mut Window, cx: &mut Context<Self>) {
        match self.popup {
            Popup::Model => self.fields.focus("model", w, cx),
            Popup::Context => self.fields.focus("context", w, cx),
            _ => self.composer.field.update(cx, |s, cx| s.focus(w, cx)),
        }
    }

    pub(super) fn complete_mention(
        &mut self,
        s: &Suggestion,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let inline = self.popup == Popup::Mention;
        self.composer.field.update(cx, |field, cx| {
            let typed = inline.then(|| mention_range(field)).flatten();
            let existing = field
                .atoms()
                .iter()
                .find(|a| a.id.as_ref() == s.id)
                .map(|a| a.range.clone());
            if s.kind == Selected || (!inline && s.checked) {
                if let Some(mut range) = existing {
                    range.end += usize::from(field.text()[range.end..].starts_with(' '));
                    let cursor = typed.map(|query| {
                        if range.end <= query.start {
                            query.end - range.len()
                        } else {
                            query.end
                        }
                    });
                    field.replace_range(range, "", w, cx);
                    if let Some(at) = cursor {
                        field.select(at..at, cx);
                    }
                }
                return;
            }
            if existing.is_some() {
                if let Some(range) = typed {
                    field.replace_range(range, "", w, cx)
                }
                return;
            }
            if typed.is_none()
                && field.cursor() > 0
                && !field.text()[..field.cursor()].ends_with(char::is_whitespace)
            {
                field.insert(" ", w, cx);
            }
            let note = if s.kind == Files && !s.detail.is_empty() {
                let dir = s.detail.rsplit('/').next().unwrap_or_default();
                short(dir, 16).into()
            } else {
                SharedString::default()
            };
            field.insert_atom(
                typed,
                s.id.clone(),
                &s.value,
                short(&s.label, 38),
                AtomKind::Chip { icon: s.icon, note },
                w,
                cx,
            );
            field.insert(" ", w, cx);
        });
        self.composer.context.invalidate();
        if s.kind == Machines
            && !s.checked
            && self.local_project()
            && let Some(device) = self
                .workspace
                .devices
                .iter()
                .find(|d| d.name == s.label && d.id != self.workspace.hardware.id)
        {
            return self.begin_sync(
                &self.workspace.project.clone(),
                projects::Target::Chat(device.id.clone()),
                w,
                cx,
            );
        }
        if inline && s.kind != Selected {
            self.popup = Popup::None;
        } else if self.popup == Popup::Context && s.kind != Selected && !s.checked {
            self.fields.set("context", "", w, cx);
            self.search_context("", cx);
            self.composer.choice = 0;
        }
        self.focus_picker(w, cx);
        cx.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::{ContextMenu, Kind, Pick, Suggestion, arrange_context};
    use crate::model::FileEntry;

    #[test]
    fn sections_hide_their_rows_but_not_search_matches() {
        let rows = [
            Suggestion::file("folder/readable.txt", false),
            Suggestion::file("README.md", false),
            Suggestion::new(
                Kind::Machines,
                "@Desk".into(),
                "Desk".into(),
                String::new(),
                "monitor",
            ),
        ];
        let picks = |q| arrange_context(vec![], rows.iter().cloned(), q, &["files".into()], false);
        let plain = picks("");
        assert!(matches!(&plain[..], [
            Pick::Section { count: 2, open: false, .. },
            Pick::Section { count: 1, open: true, .. },
            Pick::Mention(s)
        ] if s.kind == Kind::Machines));
        let search = picks("rea");
        assert!(
            matches!(&search[..], [Pick::Mention(first), Pick::Mention(_)] if first.label == "README.md")
        );
        assert!(matches!(&picks("rdme")[..], [Pick::Mention(s)] if s.label == "README.md"));
    }

    #[test]
    fn checked_rows_use_the_whole_path_and_inline_completion_never_removes() {
        let a = Suggestion::file("a/config.rs", false);
        let b = Suggestion::file("b/config.rs", false);
        let mut selected = a.clone();
        selected.kind = Kind::Selected;
        let rows = [a.clone(), a, b];
        let picks = |inline| {
            arrange_context(
                vec![selected.clone()],
                rows.iter().cloned(),
                "config",
                &[],
                inline,
            )
        };
        assert!(
            matches!(&picks(false)[..], [Pick::Mention(remove), Pick::Mention(first), Pick::Mention(second)]
            if remove.kind == Kind::Selected && first.checked && !second.checked)
        );
        assert!(
            matches!(&picks(true)[..], [Pick::Mention(a), Pick::Mention(b)] if a.checked && !b.checked)
        );
    }

    #[test]
    fn an_old_checkout_cannot_replace_a_new_search() {
        let mut menu = ContextMenu::default();
        menu.reset();
        let file = |name: &str| FileEntry {
            path: name.into(),
            name: name.into(),
            kind: "file".into(),
        };
        menu.receive(1, vec![file("new.md")]);
        menu.receive(0, vec![file("old.md")]);
        assert_eq!(menu.files[0].path, "new.md");
    }
}
