use super::*;
use gpui::component::input::{Input, InputState};

pub struct Fields {
    single: HashMap<&'static str, Entity<InputState>>,
    pub script: Entity<RichEditor>,
    pub run_command: Entity<RichEditor>,
    /// The prompt holds plain English to draft a command from: it is not
    /// coloured as a command.
    pub plain: Rc<Cell<bool>>,
    pub automation: Entity<TextareaState>,
}
impl Fields {
    pub fn new(window: &mut Window, cx: &mut Context<Torque>) -> Self {
        let mut single = HashMap::new();
        for (key, prompt) in [
            ("answer", "Or type an answer…"),
            ("search", "Search projects and chats"),
            ("group", "Group name"),
            ("icon", "Search icons"),
            ("repo", "Find a repository"),
            ("commit", "Message"),
            ("fileFilter", "Filter files"),
            ("fileAsk", "Describe a change…"),
            ("envKey", "NAME"),
            ("envValue", "value"),
            ("client", "OAuth client ID"),
            ("pat", "GitHub access token"),
            ("hub", "https://your-hub.example.com"),
            ("device", "Device name"),
            // One integration is set up at a time; its fields borrow these.
            ("f0", ""),
            ("f1", ""),
            ("f2", ""),
            ("f3", ""),
            ("f4", ""),
            ("f5", ""),
            ("integration", "Find a provider"),
            ("refill", "Optional · e.g. 10.00"),
            ("roleModel", "provider/model"),
            ("assistModel", "Search models"),
            ("runnable", "Filter commands"),
            ("runName", "Name (optional)"),
            ("harnessBinary", "Found automatically"),
            ("harnessProfile", "Path to a profile folder"),
            ("switch", "Search"),
            ("model", "Search models"),
            ("context", "Search files, repositories, machines and cards"),
            ("action", "Name this script"),
            ("login", "GitHub username"),
            ("url", "http://localhost:3000"),
            ("type", "Type in the preview"),
            ("cards", "Find a card"),
            ("folder", "Path to a project folder"),
            ("projectName", "Project name"),
            ("projectParent", "Default · ~/Projects"),
            ("publishName", "Repository name"),
        ] {
            let field = cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder(prompt)
                    .masked(key == "pat")
            });
            cx.subscribe_in(
                &field,
                window,
                move |this, _, event, window, cx| match event {
                    InputEvent::Change if key == "context" && this.popup == Popup::Context => {
                        this.search_context(&this.fields.get(key, cx), cx);
                        cx.notify();
                    }
                    InputEvent::Change => {
                        if matches!(key, "projectName" | "projectParent")
                            && let Some(setup) = &mut this.setup
                        {
                            setup.error.clear();
                        }
                        cx.notify()
                    }
                    InputEvent::PressEnter { .. } => this.submit_field(key, window, cx),
                    _ => {}
                },
            )
            .detach();
            single.insert(key, field);
        }
        // The terminal prompt: the composer's editor, as plain monospace text.
        let plain = Rc::new(Cell::new(false));
        let script = cx.new(|cx| {
            let plain = plain.clone();
            RichEditor::new(window, cx)
                .markdown(false)
                .rows(1, 8)
                .font(MONO, px(12.5), px(20.))
                .highlighter(move |text| {
                    if plain.get() {
                        Vec::new()
                    } else {
                        syntax::prompt(text)
                    }
                })
                .name("Command")
                .placeholder(terminal::PLACEHOLDER)
        });
        let history = cx.weak_entity();
        script.update(cx, |field, _| {
            // ↑ and ↓ walk the commands run before, as in any shell, unless
            // the prompt's popover has rows to walk; Tab and Esc are its too.
            field.intercept(move |key, window, cx| {
                history
                    .update(cx, |this, cx| this.prompt_key(key, window, cx))
                    .unwrap_or(false)
            })
        });
        cx.subscribe_in(&script, window, |this, _, event, window, cx| match event {
            EditorEvent::Change => {
                // Text put there by recalling history does not end the walk.
                let recalled = std::mem::take(&mut this.console.recalled);
                if !recalled {
                    this.console.recall = None;
                }
                // The prompt is the last line of the scrollback: typing brings it back
                // into view.
                this.console.scroll.scroll_to_bottom();
                this.prompt_edited(!recalled, cx);
                cx.notify()
            }
            EditorEvent::Submit => this.run_prompt(window, cx),
            // The popover at the caret is there only while the prompt has focus.
            EditorEvent::Focus | EditorEvent::Blur => cx.notify(),
        })
        .detach();
        cx.observe(&script, |this, _, cx| this.prompt_moved(cx))
            .detach();
        // Editing a Run command never borrows the terminal's draft or history.
        let run_command = cx.new(|cx| {
            RichEditor::new(window, cx)
                .markdown(false)
                .rows(2, 6)
                .font(MONO, px(12.5), px(20.))
                .highlighter(syntax::prompt)
                .name("Run command")
                .placeholder("Enter a command or script")
        });
        cx.subscribe_in(
            &run_command,
            window,
            |this, _, event, window, cx| match event {
                EditorEvent::Submit => this.save_runnable(false, window, cx),
                _ => cx.notify(),
            },
        )
        .detach();
        let automation = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(3, 7)
                .placeholder("Prompt for each new card")
        });
        Self {
            single,
            script,
            run_command,
            plain,
            automation,
        }
    }
    pub fn input(&self, key: &'static str) -> Input {
        Input::new(&self.single[key]).aria_label(key)
    }
    pub fn get(&self, key: &'static str, cx: &App) -> String {
        self.single[key].read(cx).value().to_string()
    }
    pub fn set(
        &self,
        key: &'static str,
        text: impl Into<SharedString>,
        window: &mut Window,
        cx: &mut App,
    ) {
        let text: SharedString = text.into();
        self.single[key].update(cx, |state, cx| state.set_value(text, window, cx));
    }
    pub fn focus(&self, key: &'static str, window: &mut Window, cx: &mut App) {
        self.single[key].update(cx, |state, cx| state.focus(window, cx));
    }
    pub fn focused(&self, key: &'static str, window: &Window, cx: &App) -> bool {
        self.single[key]
            .read(cx)
            .focus_handle(cx)
            .is_focused(window)
    }
    /// The focused field, and how to read where its caret is this frame.
    pub fn caret_probe(&self, window: &Window, cx: &App) -> Option<(EntityId, caret::Probe)> {
        macro_rules! probe {
            ($field:expr) => {
                if $field.read(cx).focus_handle(cx).is_focused(window) {
                    let field = $field.clone();
                    return Some((
                        field.entity_id(),
                        Box::new(move |cx| {
                            let state = field.read(cx);
                            state
                                .selected_range()
                                .is_empty()
                                .then(|| state.prepaint_caret_geometry())
                                .flatten()
                                .map(|geometry| caret::Placement {
                                    cursor: geometry.cursor_bounds(),
                                    origin: geometry.input_bounds().origin + state.scroll_offset(),
                                    clip: None,
                                })
                        }),
                    ));
                }
            };
        }
        for field in self.single.values() {
            probe!(field);
        }
        probe!(self.automation);
        None
    }
    /// Re-labels a borrowed field for whatever it is collecting now.
    pub fn dress(
        &self,
        key: &'static str,
        prompt: impl Into<SharedString>,
        secret: bool,
        value: impl Into<SharedString>,
        window: &mut Window,
        cx: &mut App,
    ) {
        let (prompt, value): (SharedString, SharedString) = (prompt.into(), value.into());
        self.single[key].update(cx, |state, cx| {
            state.set_placeholder(prompt, window, cx);
            state.set_masked(secret, window, cx);
            state.set_value(value, window, cx);
        });
    }
}
