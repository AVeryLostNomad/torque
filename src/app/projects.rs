use super::*;

/// The action that brought us here. Setup can restore the draft and its
/// destination, but never submits a message or executes a command for the user.
pub(super) enum Target {
    Project,
    Chat(String),
    Terminal(String, Option<String>),
}

pub(super) struct Setup {
    // Empty only for a new folder. The ID is fixed, even if the user opens
    // setup from the menu of a different project than the one on screen.
    project: String,
    target: Target,
    carry: Option<String>,
    pub(super) opening_link: bool,
    review: Option<SyncReview>,
    pub(super) error: String,
}
impl Setup {
    fn new(project: &str, target: Target) -> Self {
        Self {
            project: project.into(),
            target,
            carry: None,
            opening_link: false,
            review: None,
            error: String::new(),
        }
    }
    pub(super) fn creating(&self) -> bool {
        self.project.is_empty()
    }
    pub(super) fn failed(&mut self, message: String) {
        self.error = message;
        // A failed push can leave a local commit or an empty private repo.
        // Request a fresh view of both before offering a retry.
        self.review = None;
    }
}

fn repository_name(name: &str) -> String {
    let suggested = name
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '-'
            }
        })
        .take(100)
        .collect::<String>();
    suggested
        .trim_matches(['-', '.'])
        .trim_end_matches(".git")
        .to_owned()
}

impl Torque {
    pub(super) fn local_project(&self) -> bool {
        self.project().is_some_and(|p| p.local)
    }
    pub(super) fn remote_hint(&self) -> &'static str {
        if self.project().is_some_and(|p| !p.linked.is_empty()) {
            "Open synced project"
        } else {
            "Set up sync…"
        }
    }
    pub(super) fn plain_folder(&self) -> bool {
        self.local_project()
            && self.git.loaded
            && self.git.data.is_none()
            && !self.workspace.root.is_empty()
    }
    /// A linked project has one sidebar tile. Its menu switches between the
    /// original private conversations and the GitHub-backed project.
    pub(super) fn show_project(&self, p: &Project) -> bool {
        p.listed()
            && (p.linked.is_empty()
                || if p.local {
                    p.id == self.workspace.project
                } else {
                    p.linked != self.workspace.project
                })
    }
    pub(super) fn new_project(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.set_popup(Popup::None, cx);
        self.resume_sync = None;
        self.setup = Some(Setup::new("", Target::Project));
        self.fields.set("projectName", "", w, cx);
        self.fields.set("projectParent", "", w, cx);
        self.fields.focus("projectName", w, cx);
        cx.notify();
    }
    pub(super) fn create_project(&mut self, cx: &mut Context<Self>) {
        if self.setup_busy() || !self.setup.as_ref().is_some_and(Setup::creating) {
            return;
        }
        let name = self.fields.get("projectName", cx);
        if name.trim().is_empty() {
            return;
        }
        let parent = self.fields.get("projectParent", cx);
        self.issue(
            json!({"op":"createProject", "name":name.trim(), "parent":parent.trim()}),
            cx,
        );
    }
    pub(super) fn sync_button(&self, id: &'static str, cx: &mut Context<Self>) -> Control {
        self.sync_action(id, self.project().unwrap(), cx)
    }
    pub(super) fn sync_action(
        &self,
        id: &'static str,
        p: &Project,
        cx: &mut Context<Self>,
    ) -> Control {
        let (name, icon) = if !p.local {
            ("Open local chats", "monitor")
        } else if !p.linked.is_empty() {
            ("Open synced project", "cloud")
        } else if id == "header-sync" {
            ("Sync", "cloud")
        } else {
            ("Set up sync…", "cloud")
        };
        let project = p.id.clone();
        button(id, name, icon).on_click(cx.listener(move |this, _, w, cx| {
            this.begin_sync(&project, Target::Project, w, cx);
        }))
    }
    pub(super) fn begin_sync(
        &mut self,
        project: &str,
        target: Target,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.set_popup(Popup::None, cx);
        self.resume_sync = None;
        let Some(p) = self.projects.iter().find(|p| p.id == project) else {
            return;
        };
        let mut setup = Setup::new(project, target);
        if matches!(setup.target, Target::Chat(_)) && self.workspace.project == project {
            setup.carry = Some(composer::draft_key(&self.workspace));
        }
        if !p.linked.is_empty() {
            let linked = p.linked.clone();
            if matches!(setup.target, Target::Project) {
                self.issue(json!({"op":"project","id":linked}), cx);
            } else {
                setup.opening_link = true;
                self.setup = Some(setup);
                self.issue(json!({"op":"open","project":linked,"id":""}), cx);
            }
            return;
        }
        let name = repository_name(p.title());
        self.setup = Some(setup);
        self.fields.set("publishName", name, w, cx);
        // Move keyboard focus off the composer, terminal or editor behind the dialog.
        w.focus(&self.focus, cx);
        cx.notify();
    }
    pub(super) fn setup_busy(&self) -> bool {
        self.busy("createProject")
            || self.busy("reviewSync")
            || self.busy("syncProject")
            || self.busy("open")
    }
    pub(super) fn cancel_setup(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.setup_busy() {
            return;
        }
        match self.setup.take().map(|s| s.target) {
            Some(Target::Terminal(..)) if self.dock => {
                self.fields.script.update(cx, |s, cx| s.focus(w, cx));
            }
            _ => self.composer.field.update(cx, |s, cx| s.focus(w, cx)),
        }
        cx.notify();
    }
    pub(super) fn review_ready(
        &mut self,
        review: SyncReview,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(setup) = &mut self.setup
            && review.project == setup.project
        {
            if let Some((_, name)) = review.retry.split_once('/') {
                self.fields.set("publishName", name.to_owned(), w, cx);
            }
            setup.review = Some(review);
        }
    }
    fn sync_step(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.setup_busy() {
            return;
        }
        let Some(setup) = self.setup.as_ref() else {
            return;
        };
        let id = setup.project.clone();
        if self.workspace.identity.is_none() {
            self.resume_sync = Some(id);
            self.setup = None;
            self.account.tab = 0;
            self.open_panel(Panel::Settings, w, cx);
            return;
        }
        let dirty = self.dirty_files(&id);
        let setup = self.setup.as_mut().unwrap();
        if dirty {
            setup.failed("Save or close unsaved file edits before setting up sync.".into());
            cx.notify();
            return;
        }
        setup.error.clear();
        let request = if let Some(plan) = &setup.review {
            json!({
                "op":"syncProject",
                "id":id,
                "review":plan.key,
                "name":self.fields.get("publishName",cx),
            })
        } else {
            json!({"op":"reviewSync","id":id})
        };
        self.issue(request, cx);
    }
    pub(super) fn project_ready(&mut self, project: &str, w: &mut Window, cx: &mut Context<Self>) {
        let Some(setup) = self.setup.take() else {
            return;
        };
        if self.workspace.project != project {
            return;
        }
        self.fields.set("search", "", w, cx);
        self.open_panel(Panel::Closed, w, cx);
        if setup.creating() {
            return;
        }
        match setup.target {
            Target::Chat(device) => {
                if let Some(key) = setup.carry
                    && self.composer.field.read(cx).text().is_empty()
                    && let Some(draft) = self.composer.drafts.remove(&key)
                {
                    self.composer.pictures = draft.pictures;
                    self.composer
                        .field
                        .update(cx, |f, cx| f.set_document(draft.document, w, cx));
                }
                self.composer.device = device;
                self.load_executor_models(cx);
            }
            Target::Terminal(device, source) => {
                self.console.device = device;
                self.prompt_retargeted(cx);
                if !self.dock {
                    self.toggle_dock(w, cx);
                }
                self.fields.script.update(cx, |field, cx| {
                    if let Some(command) = source
                        && field.text().is_empty()
                    {
                        field.set_text(command, w, cx);
                    }
                    field.focus(w, cx);
                });
            }
            Target::Project => (),
        }
        self.notify(if self.workspace.connected { "Connected. Local chats stay on this device." } else { "Connected to GitHub. Pair a hub in Settings to share chats and run on other devices." }, false,cx);
    }
    pub(super) fn sync_link_opened(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if let Some(s) = &self.setup
            && s.opening_link
            && self
                .project()
                .is_some_and(|p| !p.local && p.linked == s.project)
        {
            self.project_ready(&self.workspace.project.clone(), w, cx);
        }
    }

    pub(super) fn setup_dialog(&self, cx: &mut Context<Self>) -> Option<(SharedString, Div)> {
        let setup = self.setup.as_ref()?;
        let busy = self.setup_busy();
        if setup.opening_link {
            return None;
        }
        let creating = setup.creating();
        let mut card = glass()
            .w(px(if creating { 430. } else { 494. }))
            .max_w_full();
        let mut blocked = busy;
        let (key, title, icon) = if creating {
            blocked |= self.fields.get("projectName", cx).trim().is_empty();
            card = card
                .child(heading("New Project").text_size(px(20.)))
                .child(dim(
                    "Start with an empty folder on this device. No Git or account needed.",
                ))
                .child(self.fields.input("projectName"))
                .child(
                    col().gap(px(7.)).child(eyebrow("Create inside")).child(
                        row()
                            .gap(px(8.))
                            .child(div().flex_1().child(self.fields.input("projectParent")))
                            .child(
                                icon_button("browse-parent", "Choose parent folder", "folder-open")
                                    .on_click(cx.listener(|this, _, w, cx| {
                                        this.choose_path("projectParent", w, cx)
                                    })),
                            ),
                    ),
                );
            (
                "new-project",
                if busy {
                    "Creating…"
                } else {
                    "Create project"
                },
                "plus",
            )
        } else {
            let project = self.projects.iter().find(|p| p.id == setup.project)?;
            card = card.child(
                row()
                    .gap(px(10.))
                    .child(glyph("cloud", 20.).text_color(rgb(CYAN)))
                    .child(
                        heading(format!("Sync {}", project.title()))
                            .text_size(px(19.))
                            .truncate()
                            .flex_1(),
                    ),
            );
            if let Some(review) = &setup.review {
                card = card.child(dim(review.root.clone()).truncate());
                if review.existing.is_empty() {
                    let login = self.workspace.identity.as_ref()?.login.clone();
                    if review.retry.is_empty() {
                        blocked |= self.fields.get("publishName", cx).trim().is_empty();
                        card = card.child(
                            row()
                                .gap(px(8.))
                                .child(glyph("lock", 15.))
                                .child(label(format!("{login} /")))
                                .child(div().flex_1().child(self.fields.input("publishName"))),
                        );
                    } else {
                        card = card.child(label(format!(
                            "Resume private repository: {}",
                            review.retry
                        )));
                    }
                    card = card.child(self.sync_files(review, cx));
                } else {
                    let visibility = if review.private { "private" } else { "public" };
                    card = card.child(label(format!("Use {} ({visibility})",review.existing)))
                        .child(dim("This folder already has a GitHub origin. Torque will link it without uploading or replacing files."));
                }
                card = card.child(dim(if self.workspace.connected {
                    "New conversations sync through your hub. Existing chats stay local."
                } else {
                    "GitHub syncs committed files. Pair a hub in Settings to share new conversations and run on other devices."
                }));
                (
                    "sync-confirm",
                    if busy {
                        "Connecting…"
                    } else if !review.existing.is_empty() {
                        "Link project"
                    } else if !review.retry.is_empty() {
                        "Retry private push"
                    } else {
                        "Create private repo"
                    },
                    "github",
                )
            } else if self.workspace.identity.is_none() {
                card = card.child(dim("Connect GitHub to work on another device. You’ll review the project before anything is uploaded."))
                    .child(dim("Local conversations stay with your current account on this device. You can keep working offline without signing in."));
                ("sync-login", "Connect GitHub", "github")
            } else {
                card = card.child(label("Review before syncing"))
                    .child(dim("Torque will enable Git in this folder if needed and check for an existing GitHub repository. Nothing is uploaded until you confirm."))
                    .child(dim("If there’s no repository, you can create a private one here. Local chats aren’t uploaded."));
                (
                    "sync-review",
                    if busy {
                        "Reviewing…"
                    } else {
                        "Review project"
                    },
                    "files",
                )
            }
        };
        if !setup.error.is_empty() {
            card = card.child(label(setup.error.clone()).text_color(rgb(RED)));
        }
        Some((
            key.into(),
            card.child(
                row()
                    .justify_end()
                    .gap(px(9.))
                    .child(
                        button("cancel-setup", "Cancel", "")
                            .when(busy, |el| el.still().opacity(0.45))
                            .when(!busy, |el| {
                                el.on_click(cx.listener(|this, _, w, cx| this.cancel_setup(w, cx)))
                            }),
                    )
                    .child(if blocked {
                        button("confirm-setup", title, icon)
                            .still()
                            .text_color(rgb(MUTED))
                    } else {
                        primary("confirm-setup", title, icon).on_click(cx.listener(
                            move |this, _, w, cx| {
                                if creating {
                                    this.create_project(cx)
                                } else {
                                    this.sync_step(w, cx)
                                }
                            },
                        ))
                    }),
            ),
        ))
    }
    fn sync_files(&self, review: &SyncReview, cx: &mut Context<Self>) -> Div {
        let count = review.files.len() + review.excluded.len();
        let summary = if !review.head.is_empty() {
            format!(
                "Push {} and its entire commit history, including deleted files. Only the current commit is listed. Uncommitted changes stay here.",
                review.branch
            )
        } else if review.files.is_empty() {
            format!(
                "Start {} with an empty commit. No files will be uploaded.",
                review.branch
            )
        } else {
            format!(
                "Make the first commit on {}. Check for private data and add anything else to .gitignore before continuing.",
                review.branch
            )
        };
        col()
            .gap(px(8.))
            .child(label(summary))
            .when(count > 0, |el| {
                el.child(eyebrow(format!(
                    "{} included · {} skipped",
                    review.files.len(),
                    review.excluded.len()
                )))
                .child(
                    uniform_list(
                        "sync-files",
                        count,
                        cx.processor(|this, range: std::ops::Range<usize>, _, _| {
                            let Some(plan) = this.setup.as_ref().and_then(|s| s.review.as_ref())
                            else {
                                return Vec::new();
                            };
                            range
                                .filter_map(|i| {
                                    let included = i < plan.files.len();
                                    let path = if included {
                                        plan.files.get(i)
                                    } else {
                                        plan.excluded.get(i - plan.files.len())
                                    }?;
                                    Some(
                                        row()
                                            .h(px(24.))
                                            .gap(px(8.))
                                            .child(
                                                glyph(
                                                    if included { "check" } else { "minus" },
                                                    13.,
                                                )
                                                .text_color(rgb(if included {
                                                    MINT
                                                } else {
                                                    FAINT
                                                })),
                                            )
                                            .child(
                                                label(path.clone())
                                                    .font_family(MONO)
                                                    .truncate()
                                                    .flex_1(),
                                            ),
                                    )
                                })
                                .collect()
                        }),
                    )
                    .w_full()
                    .h(px((count.min(6) * 24) as f32)),
                )
            })
    }
}
