use super::*;
use gpui::component::input::{Input, InputState};

pub struct Fields {
    single: HashMap<&'static str, Entity<InputState>>,
    pub script: Entity<TextareaState>,
    pub automation: Entity<TextareaState>,
}
impl Fields {
    pub fn new(window: &mut Window, cx: &mut Context<Torque>) -> Self {
        let mut single = HashMap::new();
        for (key, prompt) in [
            ("answer", "Or type an answer…"),
            ("search", "Find a project"),
            ("group", "Group name"),
            ("branch", "Branch name"),
            ("attachBranch", "New branch name"),
            ("base", "Start at HEAD, branch or commit"),
            ("commit", "Commit message"),
            ("client", "OAuth client ID"),
            ("pat", "GitHub access token"),
            ("hub", "https://your-hub.example.com"),
            ("device", "Device name"),
            ("keyName", "OPENAI_API_KEY"),
            ("apiKey", "Key or setting value"),
            ("model", "Type a model ID or search"),
            ("action", "Action name"),
            ("login", "GitHub username"),
            ("env", ".env"),
            ("privateValue", "Value for this machine"),
            ("url", "http://localhost:3000"),
            ("type", "Type in the preview"),
            ("cards", "Find a card"),
            ("folder", "Path to a Git repository"),
        ] {
            let field = cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder(prompt)
                    .masked(matches!(key, "pat" | "apiKey" | "privateValue"))
            });
            cx.subscribe_in(
                &field,
                window,
                move |this, _, event, window, cx| match event {
                    InputEvent::Change => cx.notify(),
                    InputEvent::PressEnter { .. } => this.submit_field(key, window, cx),
                    _ => {}
                },
            )
            .detach();
            single.insert(key, field);
        }
        let script = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(3, 10)
                .placeholder("Enter a portable command or script")
        });
        let automation = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(3, 7)
                .placeholder("Prompt for each new card")
        });
        Self {
            single,
            script,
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
}
