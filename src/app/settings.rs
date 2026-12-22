use super::{inspector::panel_scroll, *};
use gpui::component::{Icon, tooltip::Tooltip};

/// The borrowed inputs an integration's fields are typed into, in order.
const SLOTS: [&str; 6] = ["f0", "f1", "f2", "f3", "f4", "f5"];

impl Torque {
    fn code_panel(&self, code: &str, url: &str, cx: &mut Context<Self>) -> Div {
        let pairing = url == "https://trytorque.dev/pair";
        let copy = code.to_owned();
        let target = url.to_owned();
        inset()
            .child(heading(if pairing { "Pair in your browser" } else { "Confirm in your browser" }))
            .child(dim(if pairing { "Sign in at trytorque.dev, enter this code and check the device details. Expires in ten minutes." } else { "Enter this code at GitHub to finish sign-in." }))
            .child(row().gap(px(9.))
                .child(label(code.to_owned()).font_family(MONO).text_size(px(20.)).line_height(px(28.)))
                .child(icon_button("copy-code", "Copy code", "copy").on_click(move |_,_,cx| {
                    cx.write_to_clipboard(ClipboardItem::new_string(copy.clone()))
                })))
            .child(row().gap(px(7.))
                .child(button("open-gh", if pairing { "Open Torque" } else { "Open GitHub" }, "external-link").on_click(move |_,_,cx| cx.open_url(&target)))
                .child(button("cancel-login","Cancel","x").on_click(cx.listener(|this,_,_,cx| this.issue(json!({"op":"cancelLogin"}),cx)))))
    }
    /// The integration whose form is open, if any.
    fn setup(&self) -> Option<&Integration> {
        let id = self.account.setup.as_ref()?;
        self.workspace.providers.iter().find(|p| &p.id == id)
    }
    fn open_setup(&mut self, id: String, w: &mut Window, cx: &mut Context<Self>) {
        let Some(integration) = self.workspace.providers.iter().find(|p| p.id == id) else {
            return;
        };
        for (field, key) in integration.fields.iter().zip(SLOTS) {
            let prompt = if field.secret && field.set {
                "Saved · type to replace".to_owned()
            } else {
                field.placeholder.clone()
            };
            self.fields
                .dress(key, prompt, field.secret, field.value.clone(), w, cx);
        }
        let refill = id == "openrouter" && integration.connected;
        if refill {
            let value = self
                .prefs()
                .openrouter_refill_cents
                .map(|n| format!("{}.{:02}", n / 100, n % 100))
                .unwrap_or_default();
            self.fields.set("refill", value, w, cx);
        }
        self.account.setup = Some(id);
        self.account.adding = false;
        self.fields
            .focus(if refill { "refill" } else { SLOTS[0] }, w, cx);
        cx.notify();
    }
    /// Enter in the provider search takes the first match.
    pub(super) fn first_integration(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let wanted = self.fields.get("integration", cx).trim().to_lowercase();
        let first = self
            .workspace
            .providers
            .iter()
            .find(|p| {
                !p.connected && (p.title.to_lowercase().contains(&wanted) || p.id.contains(&wanted))
            })
            .map(|p| p.id.clone());
        if let Some(id) = first {
            self.open_setup(id, w, cx)
        }
    }
    pub(super) fn save_integration(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(integration) = self.setup() else {
            return;
        };
        let mut commands = Vec::new();
        let mut warning = None;
        for (field, key) in integration.fields.iter().zip(SLOTS) {
            let value = self.fields.get(key, cx);
            let value = value.trim();
            // An untouched secret keeps what is saved; an untouched setting is not resent.
            if field.secret && value.is_empty() || !field.secret && value == field.value {
                continue;
            }
            if field.name == "OPENAI_BASE_URL" {
                warning = Some((
                    "Change the OpenAI-compatible endpoint?",
                    "Changing this removes the saved key, format, default model and role models for it. Only use a server you trust with prompts, tools and files.".to_owned(),
                ));
            } else if field.name == "AZURE_OPENAI_RESOURCE" {
                warning = Some((
                    "Change the Azure resource?",
                    "Changing your resource clears its saved deployment and credentials. Enter the resource name, not a URL.".to_owned(),
                ));
            } else if field.name == "OPENAI_API_KEY"
                && !self.workspace.endpoint.is_empty()
                && warning.is_none()
            {
                warning = Some((
                    "Use this custom endpoint?",
                    format!(
                        "This key will be sent to {}. Only save a key issued for this server.",
                        self.workspace.endpoint
                    ),
                ));
            }
            commands.push(json!({"op":"apiKey","name":field.name,"value":value}));
        }
        if commands.is_empty() {
            if integration.id != "openrouter" || !integration.connected {
                self.notify("Enter a value to save.", true, cx);
                return;
            }
            let Ok(cents) = usage::refill_cents(&self.fields.get("refill", cx)) else {
                self.notify(
                    "Enter a positive dollar amount, or leave it blank.",
                    true,
                    cx,
                );
                return;
            };
            self.update_prefs(|p| p.openrouter_refill_cents = cents, cx);
            self.notify("Usage reminder saved on this device.", false, cx);
        }
        for key in SLOTS {
            self.fields.set(key, "", w, cx);
        }
        self.account.setup = None;
        match warning {
            Some((title, detail)) => self.prompt(title, detail, "Save", Value::Array(commands), cx),
            None => {
                for command in commands {
                    self.issue(command, cx)
                }
            }
        }
    }
    pub(super) fn save_role(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(role) = self.account.routing.take() else {
            return;
        };
        let value = self.fields.get("roleModel", cx);
        self.fields.set("roleModel", "", w, cx);
        self.issue(
            json!({"op":"apiKey","name":format!("MODEL_{}", role.to_uppercase()),"value":value.trim()}),
            cx,
        );
    }
    pub(super) fn save_harness(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        let Some(id) = self.account.harness.clone() else {
            return;
        };
        let binary = self.fields.get("harnessBinary", cx);
        let profile = self.fields.get("harnessProfile", cx);
        self.issue(
            json!({"op":"harness","id":id,"binary":binary.trim(),"profile":profile.trim()}),
            cx,
        );
    }
    pub(super) fn update_device(&mut self, accepting: bool, cx: &mut Context<Self>) {
        let q = json!({"op":"device","name":self.fields.get("device",cx),"accepting":accepting});
        if accepting && !self.workspace.hardware.accepting {
            self.prompt("Allow remote execution?","Your other signed-in devices can start agents and copy Git changes on this computer, even after you quit the UI. Only enable this on a trusted hub and computer.","Allow",q,cx)
        } else {
            self.issue(q, cx)
        }
    }
    pub(super) fn settings(&self, w: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let mut panel = panel_scroll("settings-view");
        let mut tabs = row().gap(px(4.)).flex_wrap();
        for (tab, name) in ["Account", "Devices", "Providers", "General"]
            .into_iter()
            .enumerate()
        {
            tabs = tabs.child(
                chip(format!("account-{tab}"), name, tab == self.account.tab).on_click(
                    cx.listener(move |this, _, _, cx| {
                        this.account.tab = tab;
                        cx.notify()
                    }),
                ),
            );
        }
        panel = panel.child(tabs);
        match self.account.tab {
            0 => {
                // Signing in again while signed in adds a second account.
                let op = if self.workspace.identity.is_some() {
                    "addAccount"
                } else {
                    "login"
                };
                if let Some(user) = self
                    .workspace
                    .identity
                    .as_ref()
                    .filter(|_| !self.account.joining)
                {
                    panel=panel.child(row().gap(px(10.)).child(glyph("github",20.)).child(heading(user.login.clone())).child(space())
                        .child(button("sign-out","Sign out","").on_click(cx.listener(|this,_,_,cx|this.prompt("Sign out of GitHub?","This device will leave the hub. Your local checkouts and encrypted history stay on disk.","Sign out",json!({"op":"logout"}),cx)))))
                        .child(dim(format!("{} accessible projects",self.projects.len())))
                        .child(button("refresh-account","Refresh repositories","refresh-cw").on_click(cx.listener(|this,_,_,cx|this.issue(json!({"op":"refresh"}),cx))))
                        .child(rule()).child(heading("Torque account"))
                        .child(dim("Pair this computer to sync GitHub projects, conversations, quick actions and shared environments across devices."));
                    let hosted = self.workspace.hub == "https://trytorque.dev";
                    if let Some((code, url)) = &self.account.login_code {
                        panel = panel.child(self.code_panel(code, url, cx));
                    } else if !(hosted && self.workspace.connected) {
                        panel=panel.child(primary("pair-torque",if self.busy("pair"){"Waiting for approval…"}else{"Connect to Torque"},"network")
                            .justify_center().when(!self.busy("pair"),|el|el.on_click(cx.listener(|this,_,_,cx|{
                                this.prompt("Pair with trytorque.dev?", "The hub sends your GitHub credential to GitHub to verify access. It does not store that credential. Shared content is encrypted at rest, but the service can decrypt it. Your local chats stay separate.", "Continue",json!({"op":"pair"}),cx)
                            }))));
                    }
                    panel = panel.child(
                        button(
                            "manage-devices",
                            "Manage devices at trytorque.dev",
                            "external-link",
                        )
                        .on_click(|_, _, cx| cx.open_url("https://trytorque.dev/")),
                    );
                    if self.workspace.hub.is_empty() && self.account.login_code.is_none() {
                        panel=panel.child(section("Self-hosted alternative")).child(self.fields.input("hub"))
                            .child(button("connect-hub",if self.busy("hub"){"Connecting…"}else{"Connect custom hub"},"network").on_click(cx.listener(|this,_,_,cx|{
                                let url=this.fields.get("hub",cx);if url.trim().is_empty(){this.notify("Enter a hub URL.",true,cx);return}
                                this.prompt("Trust this collaboration hub?",format!("{url} will receive your GitHub credential to verify access and can decrypt shared project data. It hosts separate conversations from this device’s local history."),"Connect",json!({"op":"hub","url":url}),cx)
                            })));
                    }
                    if !self.workspace.hub.is_empty() {
                        panel = panel.child(
                            row()
                                .gap(px(7.))
                                .child(dot(if self.workspace.connected {
                                    MINT
                                } else {
                                    AMBER
                                }))
                                .child(dim(self.workspace.hub.clone()).truncate().flex_1())
                                .child(button("disconnect-hub", "Disconnect", "").on_click(
                                    cx.listener(|this, _, _, cx| {
                                        this.issue(json!({"op":"hub","url":""}), cx)
                                    }),
                                )),
                        );
                    }
                } else {
                    if self.account.joining {
                        panel = panel.child(
                            row()
                                .gap(px(8.))
                                .child(heading("Add another account").flex_1())
                                .child(button("cancel-join", "Cancel", "x").on_click(cx.listener(
                                    |this, _, _, cx| {
                                        this.account.joining = false;
                                        cx.notify()
                                    },
                                ))),
                        );
                    }
                    panel=panel.child(section("GitHub")).child(dim(if self.account.joining {"Sign in to a second GitHub account. The one you use now stays signed in; switch between them from the account row in the sidebar."} else {"Connect an account to browse repositories, open project boards and pair your computers."}))
                        .child(primary("login-cli",if self.busy(op){"Signing in…"}else{"Use GitHub CLI"},"github").justify_center().when(!self.busy(op),|el|el.on_click(cx.listener(move |this,_,_,cx|this.issue(json!({"op":op,"method":"gh"}),cx)))))
                        .child(dim("Uses the active account from gh auth login."));
                    if let Some((code, url)) = &self.account.login_code {
                        panel = panel.child(self.code_panel(code, url, cx));
                    } else {
                        panel=panel.child(rule()).child(heading("Device sign-in")).child(dim("Use a GitHub OAuth app with device flow enabled."))
                            .child(self.fields.input("client")).child(button("login-device","Continue in browser","external-link").on_click(cx.listener(move |this,_,_,cx|this.issue(json!({"op":op,"method":"device","clientId":this.fields.get("client",cx)}),cx))))
                            .child(section("Personal access token")).child(dim("Use repo, read:org and project access for all features. Credentials are encrypted on this device."))
                            .child(self.fields.input("pat")).child(button("login-token","Sign in with token","key-round").on_click(cx.listener(move |this,_,w,cx|{
                                this.issue(json!({"op":op,"method":"token","token":this.fields.get("pat",cx)}),cx);this.fields.set("pat","",w,cx)
                            })));
                    }
                }
                panel = panel.child(rule()).child(heading("Local folder")).child(
                    row()
                        .gap(px(6.))
                        .child(div().flex_1().child(self.fields.input("folder")))
                        .child(button("manual-open", "Open", "").on_click(
                            cx.listener(|this, _, w, cx| this.submit_field("folder", w, cx)),
                        )),
                );
            }
            1 => {
                let hardware = &self.workspace.hardware;
                panel=panel.child(section("This device")).child(row().gap(px(6.)).child(div().flex_1().child(self.fields.input("device"))).child(button("save-device","Save","check").on_click(cx.listener(|this,_,_,cx|this.update_device(this.workspace.hardware.accepting,cx)))))
                    .child(dim("Use this name after @ in a message to route a turn here."))
                    .child(option("remote-access","Allow remote execution",if hardware.accepting{"square-check"}else{"square"},hardware.accepting).on_click(cx.listener(|this,_,_,cx|this.update_device(!this.workspace.hardware.accepting,cx))))
                    .child(dim("Your signed-in devices can send work here even after you quit the UI. Other project members can follow the conversation."));
                if !self.workspace.connected {
                    panel = panel.child(
                        button("setup-sync", "Connect a collaboration hub", "network").on_click(
                            cx.listener(|this, _, _, cx| {
                                this.account.tab = 0;
                                cx.notify()
                            }),
                        ),
                    )
                }
                panel = panel.child(rule()).child(heading("Computers"));
                for d in &self.workspace.devices {
                    let local = d.id == hardware.id;
                    let status = if !d.online {
                        "Offline"
                    } else if local {
                        "Here"
                    } else if d.accepting {
                        "Available"
                    } else {
                        "Execution off"
                    };
                    panel = panel.child(
                        col()
                            .gap(px(6.))
                            .flex_shrink_0()
                            .child(
                                row()
                                    .gap(px(7.))
                                    .child(dot(if d.online { MINT } else { FAINT }))
                                    .child(heading(d.name.clone()))
                                    .child(space())
                                    .child(dim(status)),
                            )
                            .child(dim(format!(
                                "{} · {} · {} cores · {} GB",
                                d.os, d.arch, d.cores, d.memory_g_b
                            )))
                            .child(dim(d.cpu.clone()))
                            .when(!d.gpu.is_empty(), |el| {
                                el.child(dim(format!("GPU · {}", d.gpu)))
                            })
                            .child(
                                dim(d
                                    .providers
                                    .iter()
                                    .map(|p| provider_label(p))
                                    .collect::<Vec<_>>()
                                    .join(" · "))
                                .text_color(rgb(ACCENT)),
                            ),
                    );
                }
            }
            2 => panel = self.providers_tab(panel, w, cx),
            _ => panel = self.general_tab(panel, w, cx),
        }
        panel.into_any_element()
    }
    pub(super) fn people_panel(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut panel = panel_scroll("people-panel");
        if !self.workspace.connected || self.project().is_none_or(|p| p.local) {
            return self.needs_hub(panel, cx).into_any_element();
        }
        let owner = self.project().is_some_and(|p| p.role == "owner");
        panel=panel.child(dim("GitHub collaborators join automatically. Manual roles override GitHub permissions inside Torque."));
        for (i, m) in self.account.members.iter().enumerate() {
            let name = m.login.clone();
            panel = panel.child(
                row()
                    .gap(px(8.))
                    .child(glyph("circle-user", 17.))
                    .child(label(name.clone()).truncate().flex_1())
                    .child(dim(m.role.clone()))
                    .when(
                        owner
                            && self
                                .workspace
                                .identity
                                .as_ref()
                                .is_none_or(|u| u.login != m.login),
                        |e| {
                            e.child(
                                icon_button(format!("edit-{i}"), "Edit access", "pencil").on_click(
                                    cx.listener(move |this, _, w, cx| {
                                        this.fields.set("login", name.clone(), w, cx);
                                        this.account.also_github = false;
                                        this.fields.focus("login", w, cx);
                                    }),
                                ),
                            )
                        },
                    ),
            );
        }
        if owner {
            panel = panel
                .child(
                    button("sync-members", "Sync GitHub collaborators", "refresh-cw").on_click(
                        cx.listener(|this, _, _, cx| this.issue(json!({"op":"syncMembers"}), cx)),
                    ),
                )
                .child(rule())
                .child(heading("Invite or change access"))
                .child(self.fields.input("login"));
            let mut roles = row().gap(px(4.)).flex_wrap();
            for (index, label) in ["Viewer", "Editor", "Owner", "Block", "Use GitHub"]
                .into_iter()
                .enumerate()
            {
                roles = roles.child(
                    chip(format!("role-{index}"), label, self.account.role == index).on_click(
                        cx.listener(move |this, _, _, cx| {
                            this.account.role = index;
                            cx.notify()
                        }),
                    ),
                );
            }
            let role = ["viewer", "editor", "owner", "none", "github"][self.account.role];
            panel = panel
                .child(roles)
                .child(dim(match role {
                    "owner" => "Manage access, shared files and agent work.",
                    "editor" => "Run agents and publish changes.",
                    "viewer" => "Read conversations, shared environment files and previews.",
                    "none" => {
                        "Block access to all project data in Torque. GitHub access is unchanged."
                    }
                    _ => "Clear the manual override and use GitHub repository permissions.",
                }))
                .when(self.account.role < 3, |el| {
                    el.child(
                        option(
                            "invite-github",
                            "Also invite to GitHub",
                            if self.account.also_github {
                                "square-check"
                            } else {
                                "square"
                            },
                            self.account.also_github,
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.account.also_github = !this.account.also_github;
                            cx.notify()
                        })),
                    )
                })
                .child(
                    primary("grant", "Apply access", "user-plus").on_click(cx.listener(
                        move |this, _, _, cx| {
                            let login = this.fields.get("login", cx);
                            let github = this.account.also_github && this.account.role < 3;
                            this.prompt(
                                "Change project access?",
                                format!(
                                    "Set {login} to {role} in Torque. {}",
                                    if github {
                                        "This also changes GitHub repository permissions."
                                    } else {
                                        "GitHub repository permissions won’t change."
                                    }
                                ),
                                "Apply",
                                json!({"op":"grant","role":role,"login":login,"github":github}),
                                cx,
                            )
                        },
                    )),
                );
        }
        panel.into_any_element()
    }
    fn needs_hub(&self, panel: Stateful<Div>, cx: &mut Context<Self>) -> Stateful<Div> {
        if self.local_project() {
            return panel
                .child(dim(
                    "Set up project sync before adding people or working on another device.",
                ))
                .child(self.sync_button("people-sync", cx));
        }
        panel.child(dim("Select a GitHub repository on a connected collaboration hub to share this project across devices."))
            .child(button("setup-hub","Account settings","settings").on_click(cx.listener(|this,_,w,cx|{this.account.tab=0;this.open_panel(Panel::Settings,w,cx)})))
    }
}

fn harness_title(id: &str) -> &'static str {
    match id {
        "codex" => "ChatGPT · Codex",
        "claude" => "Claude Code",
        _ => "Antigravity",
    }
}
/// The command each CLI signs in with, and where it is documented.
fn harness_help(id: &str) -> (&'static str, &'static str) {
    match id {
        "codex" => ("codex login", "https://developers.openai.com/codex/cli/"),
        "claude" => (
            "claude auth login",
            "https://code.claude.com/docs/en/overview",
        ),
        _ => ("agy", "https://antigravity.google/docs/cli/overview"),
    }
}
/// An integration's own logo, or a plug for one whose logo is not bundled.
fn integration_glyph(id: &str, size: f32) -> Icon {
    provider_logo(id, size).unwrap_or_else(|| glyph("plug", size).text_color(rgb(MUTED)))
}
/// Whose mark stands for a model: its harness, or for the built-in agent the
/// API that serves it.
fn assist_mark<'a>(provider: &'a str, model: &'a str) -> &'a str {
    match (provider, model.split_once('/')) {
        ("omp", Some((api, _))) => api,
        _ => provider,
    }
}
/// What a model is called: its harness's own name for it when it gave one.
fn assist_name(provider: &str, model: &str, row: Option<&ModelRow>) -> String {
    match row {
        Some(row) if !row.name.is_empty() && row.name != row.id && model != "default" => {
            row.name.clone()
        }
        _ => composer::model_title(provider, model),
    }
}
/// One line of the list a model for names and suggestions is chosen from.
/// No provider: Torque's own pick.
struct AssistChoice {
    provider: &'static str,
    model: String,
    name: String,
    detail: String,
    chosen: bool,
}
/// The same in a tile: lit in the brand's colour, or in `tone` without a logo.
fn integration_tile(id: &str, size: f32, tone: u32) -> Div {
    match provider_logo(id, 16.) {
        Some(logo) => tile(size, provider_tone(id)).child(logo),
        None => tile(size, tone).child(glyph("plug", 16.)),
    }
}

impl Torque {
    /// One native CLI: what was found, and which binary and profile to use.
    fn harness_card(&self, harness: &Harness, w: &mut Window, cx: &mut Context<Self>) -> Div {
        let id = harness.id.clone();
        let tone = provider_tone(&harness.id);
        let (login, docs) = harness_help(&harness.id);
        let editing = self.account.harness.as_deref() == Some(harness.id.as_str());
        let profile = harness
            .profiles
            .iter()
            .find(|p| p.path == harness.profile)
            .map(|p| p.label.clone())
            .filter(|_| !harness.profile.is_empty());
        let status = if !harness.installed {
            "Not installed".to_owned()
        } else {
            [harness.version.as_str(), harness.account.as_str()]
                .into_iter()
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join(" · ")
        };
        let toggle = id.clone();
        let (binary, saved) = (harness.custom_binary.clone(), harness.profile.clone());
        let head = row()
            .gap(px(11.))
            .child(tile(36., tone).child(provider_glyph(&harness.id, 18.)))
            .child(
                col()
                    .flex_1()
                    .gap(px(1.))
                    .child(
                        row()
                            .gap(px(7.))
                            .child(heading(harness_title(&harness.id)))
                            .when_some(profile, |el, name| el.child(kbd(name))),
                    )
                    .child(
                        dim(if status.is_empty() {
                            "Installed".to_owned()
                        } else {
                            status
                        })
                        .truncate(),
                    ),
            )
            .child(dot(if harness.installed { MINT } else { FAINT }))
            .child(if harness.installed {
                icon_button(
                    format!("customize-{id}"),
                    "Binary and profile",
                    "sliders-horizontal",
                )
                .when(editing, |el| el.text_color(rgb(ACCENT)))
                .on_click(cx.listener(move |this, _, w, cx| {
                    if this.account.harness.as_deref() == Some(toggle.as_str()) {
                        this.account.harness = None;
                    } else {
                        this.fields.set("harnessBinary", binary.clone(), w, cx);
                        this.fields.set("harnessProfile", saved.clone(), w, cx);
                        this.account.harness = Some(toggle.clone());
                    }
                    cx.notify()
                }))
            } else {
                icon_button(format!("install-{id}"), "Get the CLI", "external-link")
                    .on_click(move |_, _, cx| cx.open_url(docs))
            });
        let mut card = inset().gap(px(0.)).p(px(10.)).child(head);
        let open = reveal(
            SharedString::from(format!("harness-{id}")),
            editing && harness.installed,
            280,
            w,
            cx,
        );
        if open <= 0.001 {
            return card;
        }
        let mut editor = col().gap(px(8.)).pt(px(12.));
        if !harness.profile_variable.is_empty() {
            let mut choices = row().gap(px(5.)).flex_wrap();
            for (index, choice) in harness.profiles.iter().enumerate() {
                let default = index == 0;
                let chosen = if default {
                    harness.profile.is_empty() || harness.profile == choice.path
                } else {
                    harness.profile == choice.path
                };
                let (target, path) = (id.clone(), choice.path.clone());
                let binary = harness.custom_binary.clone();
                let hint = choice.path.clone();
                choices = choices.child(
                    control(format!("profile-{id}-{index}"), choice.label.clone())
                        .h(px(28.))
                        .px(px(11.))
                        .rounded_full()
                        .bg(rgba(TINT))
                        .aria_selected(chosen)
                        .when(chosen, |el| picked(el).text_color(rgb(ACCENT)))
                        .child(choice.label.clone())
                        .tooltip(move |w, c| Tooltip::new(hint.clone()).build(w, c))
                        .on_click(cx.listener(move |this, _, w, cx| {
                            let profile = if default { "" } else { path.as_str() };
                            this.fields.set("harnessProfile", profile.to_owned(), w, cx);
                            this.issue(
                                json!({"op":"harness","id":target,"binary":binary,"profile":profile}),
                                cx,
                            )
                        })),
                );
            }
            editor = editor
                .child(eyebrow("Profile"))
                .child(choices)
                .child(self.fields.input("harnessProfile"))
                .child(
                    dim(format!(
                        "Sign-ins, settings and history come from this folder ({}).",
                        harness.profile_variable
                    ))
                    .text_color(rgb(FAINT)),
                );
        }
        let reset = id.clone();
        let sign_in = id.clone();
        editor = editor
            .child(eyebrow("Binary"))
            .child(self.fields.input("harnessBinary"))
            .child(
                dim(if harness.binary.is_empty() {
                    "Not found on this device.".to_owned()
                } else {
                    format!("Using {}", harness.binary)
                })
                .font_family(MONO)
                .text_size(px(11.))
                .text_color(rgb(FAINT)),
            )
            .child(
                row()
                    .gap(px(6.))
                    .flex_wrap()
                    .child(
                        primary(format!("save-harness-{id}"), "Save", "check")
                            .on_click(cx.listener(|this, _, w, cx| this.save_harness(w, cx))),
                    )
                    .child(
                        button(format!("login-{id}"), "Sign in in browser", "external-link")
                            .tooltip(move |w, c| Tooltip::new(format!("Runs {login}")).build(w, c))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.issue(json!({"op":"harnessLogin","id":sign_in}), cx)
                            })),
                    )
                    .when(
                        !harness.custom_binary.is_empty() || !harness.profile.is_empty(),
                        |el| {
                            el.child(
                                button(format!("reset-{id}"), "Use defaults", "rotate-ccw")
                                    .on_click(cx.listener(move |this, _, w, cx| {
                                        this.fields.set("harnessBinary", "", w, cx);
                                        this.fields.set("harnessProfile", "", w, cx);
                                        let op = json!({"op": "harness", "id": reset});
                                        this.issue(op, cx)
                                    })),
                            )
                        },
                    )
                    .child(
                        icon_button(format!("docs-{id}"), "Documentation", "book-open")
                            .on_click(move |_, _, cx| cx.open_url(docs)),
                    ),
            );
        card = card.child(unfold(
            SharedString::from(format!("harness-editor-{id}")),
            open,
            editor,
        ));
        card
    }
    /// The form for the integration being added or edited.
    fn setup_card(&self, integration: &Integration, cx: &mut Context<Self>) -> Div {
        let id = integration.id.clone();
        let url = integration.url.clone();
        let browser = integration.connect == "browser";
        let connecting = self.busy("connect");
        let mut card = inset().border_color(rgba((ACCENT << 8) | 0x47)).child(
            row()
                .gap(px(10.))
                .child(integration_tile(&integration.id, 32., CYAN))
                .child(
                    col()
                        .flex_1()
                        .child(heading(integration.title.clone()))
                        .child(dim(integration.description.clone())),
                ),
        );
        if browser {
            card = card
                .child(
                    primary(
                        "connect-browser",
                        if connecting {
                            "Waiting for your browser…"
                        } else {
                            "Connect in browser"
                        },
                        "external-link",
                    )
                    .justify_center()
                    .when(!connecting, |el| {
                        el.on_click(cx.listener(move |this, _, _, cx| {
                            this.issue(json!({"op":"connect","id":id}), cx)
                        }))
                    }),
                )
                .when(connecting, |el| {
                    el.child(button("cancel-connect", "Cancel", "x").on_click(
                        cx.listener(|this, _, _, cx| this.issue(json!({"op":"cancelConnect"}), cx)),
                    ))
                })
                .child(dim("Or paste a key you already have.").text_color(rgb(FAINT)));
        } else if !url.is_empty() {
            card = card.child(
                button("get-key", "Get a key", "external-link")
                    .on_click(move |_, _, cx| cx.open_url(&url)),
            );
        }
        for (field, key) in integration.fields.iter().zip(SLOTS) {
            card = card
                .child(eyebrow(&field.label))
                .child(self.fields.input(key));
        }
        if integration.id == "openrouter" && integration.connected {
            card = card
                .child(eyebrow("Auto-refill threshold · USD"))
                .child(self.fields.input("refill"))
                .child(dim(
                    "Copy the threshold from OpenRouter to track it here. This doesn’t change billing. Replacing the key clears this reminder.",
                ));
        }
        if integration.fields.is_empty() {
            return card.child(row().justify_end().child(
                button("close-setup", "Done", "check").on_click(cx.listener(|this, _, _, cx| {
                    this.account.setup = None;
                    cx.notify()
                })),
            ));
        }
        card.child(dim("Saved encrypted on this device.").text_color(rgb(FAINT)))
            .child(
                row()
                    .justify_end()
                    .gap(px(6.))
                    .child(button("cancel-setup", "Cancel", "").on_click(cx.listener(
                        |this, _, _, cx| {
                            this.account.setup = None;
                            cx.notify()
                        },
                    )))
                    .child(
                        primary("save-integration", "Save", "lock-keyhole")
                            .on_click(cx.listener(|this, _, w, cx| this.save_integration(w, cx))),
                    ),
            )
    }
    /// The models this device offers. The composer keeps them, unless it is
    /// listing another device's.
    fn local_models(&self) -> &HashMap<String, Vec<ModelRow>> {
        if self.composer.catalog_device == self.workspace.hardware.id {
            &self.composer.catalog
        } else {
            &self.account.catalog
        }
    }
    /// Every model a one-shot question can be put to, best match first, under
    /// "Use automatic". Antigravity only runs whole agent turns.
    fn assist_choices(&self, cx: &App) -> Vec<AssistChoice> {
        let text = self.fields.get("assistModel", cx);
        let query = fuzzy::query(&text);
        let assist = &self.workspace.assist;
        let mut found = Vec::new();
        if query.is_empty() || query.score("use automatic cheapest small").is_some() {
            found.push((
                f32::MIN,
                AssistChoice {
                    provider: "",
                    model: String::new(),
                    name: "Use automatic".into(),
                    detail: "The cheapest small model on offer".into(),
                    chosen: !assist.chosen,
                },
            ));
        }
        for provider in ["claude", "codex", "omp"] {
            for row in self.local_models().get(provider).into_iter().flatten() {
                let section = composer::section(provider, &row.id);
                let score = if query.is_empty() {
                    0.
                } else {
                    let text = format!("{section} {provider} {} {}", row.name, row.id);
                    match query.score(&text) {
                        Some(score) => score,
                        None => continue,
                    }
                };
                let name = assist_name(provider, &row.id, Some(row));
                let detail = if row.id == "default" || row.id.ends_with(&name) {
                    section
                } else {
                    format!("{} · {section}", row.id)
                };
                found.push((
                    score,
                    AssistChoice {
                        provider,
                        chosen: assist.chosen
                            && assist.provider == provider
                            && assist.model == row.id,
                        model: row.id.clone(),
                        name,
                        detail,
                    },
                ));
            }
        }
        // Stable: without a search every model keeps its harness's order.
        found.sort_by(|a, b| a.0.total_cmp(&b.0));
        found.into_iter().map(|(_, choice)| choice).collect()
    }
    fn choose_assist(
        &mut self,
        provider: &str,
        model: &str,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.account.assisting = false;
        // The search folds away: it does not keep the keyboard, or its caret.
        w.focus(&self.focus, cx);
        self.issue(json!({"op":"assist","provider":provider,"model":model}), cx)
    }
    /// Enter in the model search takes the first match.
    pub(super) fn first_assist_model(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if let Some(choice) = self.assist_choices(cx).first() {
            let (provider, model) = (choice.provider, choice.model.clone());
            self.choose_assist(provider, &model, w, cx)
        }
    }
    /// The small model behind names and suggestions: which one is in force,
    /// whether Torque picked it, and the list to choose another from.
    fn assist_section(&self, w: &mut Window, cx: &mut Context<Self>) -> Div {
        let assist = &self.workspace.assist;
        let open = self.account.assisting;
        let none = assist.model.is_empty();
        let mark = assist_mark(&assist.provider, &assist.model);
        let known = self
            .local_models()
            .get(&assist.provider)
            .and_then(|rows| rows.iter().find(|row| row.id == assist.model));
        let (name, detail) = if none {
            (
                "No model available".to_owned(),
                "Names and suggestions are off".to_owned(),
            )
        } else {
            let name = assist_name(&assist.provider, &assist.model, known);
            let section = composer::section(&assist.provider, &assist.model);
            let detail = if assist.model == "default" || assist.model.ends_with(&name) {
                section
            } else {
                format!("{} · {section}", assist.model)
            };
            (name, detail)
        };
        let current = control("assist-model", "Choose the model for names and suggestions")
            .w_full()
            .h(px(52.))
            .pl(px(8.))
            .pr(px(11.))
            .gap(px(10.))
            .rounded(px(14.))
            .bg(rgba(TINT))
            .border_color(rgba(if open { 0xffe60047 } else { LINE }))
            .aria_expanded(open)
            .child(if none {
                tile(34., FAINT).child(glyph("sparkles", 16.))
            } else {
                tile(34., provider_tone(mark)).child(provider_glyph(mark, 17.))
            })
            .child(
                col()
                    .flex_1()
                    .child(label(name).text_color(rgb(FG)).truncate())
                    .child(dim(detail).font_family(MONO).text_size(px(11.)).truncate()),
            )
            .when(!none && !assist.chosen, |el| {
                el.child(
                    kbd("Automatic")
                        .text_color(rgb(MINT))
                        .border_color(rgba(0x8dff3a47)),
                )
            })
            .child(
                glyph(if open { "chevron-up" } else { "chevron-down" }, 14.).text_color(rgb(FAINT)),
            )
            .on_click(cx.listener(|this, _, w, cx| {
                this.account.assisting = !this.account.assisting;
                if this.account.assisting {
                    this.fields.set("assistModel", "", w, cx);
                    this.fields.focus("assistModel", w, cx);
                    // What is listed is shown at once; this brings it up to date.
                    let device = this.workspace.hardware.id.clone();
                    this.issue(json!({"op":"models","device":device}), cx);
                } else {
                    w.focus(&this.focus, cx);
                }
                cx.notify()
            }));
        let mut section = col()
            .gap(px(8.))
            .flex_shrink_0()
            .child(
                col()
                    .gap(px(3.))
                    .child(heading("Simple completions & suggestions"))
                    .child(dim(
                        "A small model names conversations, suggests and drafts terminal commands, finds runnable tasks and drafts release notes. It answers one short question at a time, without tools.",
                    )),
            )
            .child(current);
        let listing = reveal("assist-list", open, 280, w, cx);
        if listing > 0.001 {
            let choices = self.assist_choices(cx);
            let count = choices.len();
            let tall = glide(
                "assist-list-height",
                (count as f32 * 38.).min(304.),
                180,
                w,
                cx,
            );
            let rows = uniform_list(
                "assist-choices",
                count,
                cx.processor(move |_, range: std::ops::Range<usize>, _, cx| {
                    range
                        .map(|index| {
                            let choice = &choices[index];
                            let (provider, model) = (choice.provider, choice.model.clone());
                            let id = if provider.is_empty() {
                                "assist-auto".to_owned()
                            } else {
                                format!("assist-{provider}-{model}")
                            };
                            let icon = if provider.is_empty() {
                                glyph("wand-sparkles", 15.).text_color(rgb(MINT))
                            } else {
                                provider_glyph(assist_mark(provider, &model), 15.)
                            };
                            control(id, choice.name.clone())
                                .w_full()
                                .h(px(38.))
                                .px(px(9.))
                                .gap(px(9.))
                                .rounded(px(12.))
                                .aria_selected(choice.chosen)
                                .when(choice.chosen, picked)
                                .icon(icon)
                                .child(
                                    div()
                                        .flex_shrink_0()
                                        .max_w(relative(0.6))
                                        .truncate()
                                        .text_color(rgb(FG))
                                        .child(choice.name.clone()),
                                )
                                .child(
                                    dim(choice.detail.clone())
                                        .flex_1()
                                        .min_w_0()
                                        .truncate()
                                        .text_color(rgb(FAINT)),
                                )
                                .when(choice.chosen, |el| {
                                    el.child(glyph("check", 13.).text_color(rgb(MINT)))
                                })
                                .on_click(cx.listener(move |this, _, w, cx| {
                                    this.choose_assist(provider, &model, w, cx)
                                }))
                                .into_any_element()
                        })
                        .collect()
                }),
            )
            .w_full()
            .h(px(tall))
            .when(count > 8, |list| {
                list.on_scroll(|_, _, cx| cx.stop_propagation())
            });
            section = section.child(unfold(
                "assist-list-fold",
                listing,
                // A list has no width of its own for the fold to measure.
                glass()
                    .w_full()
                    .rounded(px(16.))
                    .shadow(rim())
                    .gap(px(4.))
                    .child(
                        row()
                            .mx(px(3.))
                            .mt(px(3.))
                            .pl(px(11.))
                            .pr(px(6.))
                            .h(px(34.))
                            .flex_shrink_0()
                            .rounded_full()
                            .bg(rgba(WELL))
                            .border_1()
                            .border_color(rgba(LINE))
                            .gap(px(6.))
                            .child(glyph("search", 14.).text_color(rgb(MUTED)))
                            .child(
                                div().flex_1().child(
                                    self.fields
                                        .input("assistModel")
                                        .appearance(false)
                                        .bordered(false)
                                        .cleanable(true),
                                ),
                            ),
                    )
                    .child(rows)
                    .when(count == 0, |el| {
                        el.child(dim("No model by that name on this device.").p(px(9.)))
                    }),
            ));
        }
        section.child(dim(if none {
            "Nothing on this device can answer yet. Connect a provider above, or sign in to Claude Code or Codex, and names and suggestions start working."
        } else if assist.chosen {
            "Chosen by you. “Use automatic” hands the choice back to Torque."
        } else {
            "Torque picks the cheapest small model on offer: DeepSeek, Luna, Haiku and the like. Choose one to always use it."
        }))
    }
    fn providers_tab(
        &self,
        mut panel: Stateful<Div>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        panel = panel
            .child(
                col()
                    .gap(px(3.))
                    .flex_shrink_0()
                    .child(heading("Agents on this device"))
                    .child(dim(
                        "Torque drives the official CLIs with their own sign-ins. Pick the binary and profile each one uses.",
                    )),
            );
        for harness in &self.workspace.harnesses {
            panel = panel.child(self.harness_card(harness, w, cx).flex_shrink_0());
        }
        panel = panel
            .child(
                row().flex_shrink_0().child(
                    button("rescan", "Scan again", "refresh-cw").on_click(cx.listener(
                        |this, _, _, cx| this.update_device(this.workspace.hardware.accepting, cx),
                    )),
                ),
            )
            .child(rule())
            .child(
                col()
                    .gap(px(3.))
                    .flex_shrink_0()
                    .child(heading("Model providers"))
                    .child(dim(
                        "Connect a provider and Torque's built-in agent can use its models. Pick one in the composer.",
                    )),
            );
        let wanted = self.fields.get("integration", cx).trim().to_lowercase();
        let available = self
            .workspace
            .providers
            .iter()
            .filter(|p| {
                !p.connected
                    && (wanted.is_empty()
                        || p.title.to_lowercase().contains(&wanted)
                        || p.id.contains(&wanted))
            })
            .collect::<Vec<_>>();
        let adding = self.account.adding;
        panel = panel.child(
            control("add-integration", "Add an integration")
                .w_full()
                .h(px(40.))
                .px(px(12.))
                .gap(px(9.))
                .rounded(px(14.))
                .bg(rgba(WELL))
                .border_color(rgba(if adding { 0xffe60047 } else { LINE }))
                .aria_expanded(adding)
                .child(glyph("plus", 15.).text_color(rgb(ACCENT)))
                .child(
                    div()
                        .flex_1()
                        .text_color(rgb(FG))
                        .child("Add an integration"),
                )
                .child(
                    glyph(if adding { "chevron-up" } else { "chevron-down" }, 14.)
                        .text_color(rgb(FAINT)),
                )
                .on_click(cx.listener(|this, _, w, cx| {
                    this.account.adding = !this.account.adding;
                    if this.account.adding {
                        this.fields.set("integration", "", w, cx);
                        this.fields.focus("integration", w, cx);
                    }
                    cx.notify()
                })),
        );
        let listing = reveal("integration-list", adding, 280, w, cx);
        if listing > 0.001 {
            let mut choices = nested_scroll(col(), "integration-choices", w, cx)
                .gap(px(2.))
                .max_h(px(300.));
            for integration in &available {
                let id = integration.id.clone();
                // `option` with a logo where its stock glyph would be.
                choices = choices.child(
                    control(format!("integration-{id}"), integration.title.clone())
                        .w_full()
                        .flex_shrink_0()
                        .h(px(38.))
                        .px(px(9.))
                        .gap(px(9.))
                        .rounded(px(12.))
                        .icon(integration_glyph(&integration.id, 15.))
                        .child(div().flex_1().truncate().child(integration.title.clone()))
                        .child(
                            dim(integration.description.clone())
                                .max_w(relative(0.6))
                                .truncate()
                                .text_color(rgb(FAINT)),
                        )
                        .on_click(
                            cx.listener(move |this, _, w, cx| this.open_setup(id.clone(), w, cx)),
                        ),
                );
            }
            if available.is_empty() {
                choices = choices.child(
                    dim(if wanted.is_empty() {
                        "Everything Torque supports is connected."
                    } else {
                        "No provider by that name."
                    })
                    .p(px(9.)),
                );
            }
            panel = panel.child(unfold(
                "integration-list-fold",
                listing,
                glass()
                    .rounded(px(16.))
                    .shadow(rim())
                    .gap(px(4.))
                    .child(
                        row()
                            .mx(px(3.))
                            .mt(px(3.))
                            .pl(px(11.))
                            .pr(px(6.))
                            .h(px(34.))
                            .flex_shrink_0()
                            .rounded_full()
                            .bg(rgba(WELL))
                            .border_1()
                            .border_color(rgba(LINE))
                            .gap(px(6.))
                            .child(glyph("search", 14.).text_color(rgb(MUTED)))
                            .child(
                                div().flex_1().child(
                                    self.fields
                                        .input("integration")
                                        .appearance(false)
                                        .bordered(false)
                                        .cleanable(true),
                                ),
                            ),
                    )
                    .child(choices),
            ));
        }
        let setting = reveal(
            "integration-setup",
            self.account.setup.is_some(),
            280,
            w,
            cx,
        );
        if setting > 0.001
            && let Some(integration) = self.setup()
        {
            panel = panel.child(unfold(
                "integration-setup-fold",
                setting,
                self.setup_card(integration, cx),
            ));
        }
        let connected = self
            .workspace
            .providers
            .iter()
            .filter(|p| p.connected)
            .collect::<Vec<_>>();
        panel = panel.child(eyebrow("Connected").mt(px(4.)));
        if connected.is_empty() {
            panel = panel.child(dim(
                "Nothing connected yet. Add a provider above, or start Ollama or LM Studio.",
            ));
        }
        for integration in connected {
            let (edit, remove) = (integration.id.clone(), integration.id.clone());
            let title = integration.title.clone();
            let local = integration.connect == "local";
            panel = panel.child(
                row()
                    .flex_shrink_0()
                    .h(px(46.))
                    .pl(px(8.))
                    .pr(px(4.))
                    .gap(px(10.))
                    .rounded(px(14.))
                    .bg(rgba(TINT))
                    .border_1()
                    .border_color(rgba(LINE))
                    .child(integration_tile(&integration.id, 30., MINT))
                    .child(
                        col()
                            .flex_1()
                            .child(label(title.clone()).text_color(rgb(FG)).truncate())
                            .child(
                                dim(if integration.hint.is_empty() {
                                    if local { "Running" } else { "Connected" }.to_owned()
                                } else {
                                    integration.hint.clone()
                                })
                                .font_family(MONO)
                                .text_size(px(11.))
                                .truncate(),
                            ),
                    )
                    .when(!integration.fields.is_empty(), |el| {
                        el.child(
                            icon_button(format!("edit-{edit}"), "Change", "pencil")
                                .size(px(28.))
                                .on_click(cx.listener(move |this, _, w, cx| {
                                    this.open_setup(edit.clone(), w, cx)
                                })),
                        )
                        .child(
                            icon_button(format!("remove-{remove}"), "Disconnect", "trash")
                                .size(px(28.))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.prompt(
                                        format!("Disconnect {title}?"),
                                        "Its saved key and settings are removed from this device.",
                                        "Disconnect",
                                        json!({"op":"disconnect","id":remove}),
                                        cx,
                                    )
                                })),
                        )
                    }),
            );
        }
        panel = panel.child(rule()).child(self.assist_section(w, cx));
        // Routing work to particular models is for people who want it.
        panel = panel.child(rule()).child(
            col()
                .gap(px(3.))
                .flex_shrink_0()
                .child(heading("Model roles"))
                .child(dim(
                    "With the default model selected, send each kind of work to a provider/model of your choice.",
                )),
        );
        let mut roles = row().flex_wrap().gap(px(5.)).flex_shrink_0();
        for role in [
            "default", "chat", "plan", "review", "vision", "task", "advisor", "fast", "deep",
            "compact", "fallback", "guard",
        ] {
            let model = self
                .workspace
                .roles
                .iter()
                .find(|r| r.role == role)
                .map(|r| r.model.clone())
                .unwrap_or_default();
            let chosen = self.account.routing.as_deref() == Some(role);
            let current = model.clone();
            roles = roles.child(
                control(format!("role-model-{role}"), role)
                    .h(px(28.))
                    .px(px(10.))
                    .gap(px(6.))
                    .rounded_full()
                    .bg(rgba(TINT))
                    .when(chosen, |el| picked(el).text_color(rgb(ACCENT)))
                    .child(role)
                    .when(!model.is_empty(), |el| {
                        el.child(
                            dim(short(model.rsplit('/').next().unwrap_or(&model), 22))
                                .font_family(MONO)
                                .text_size(px(11.))
                                .text_color(rgb(MINT)),
                        )
                    })
                    .on_click(cx.listener(move |this, _, w, cx| {
                        this.account.routing = (!chosen).then(|| role.to_owned());
                        this.fields.set("roleModel", current.clone(), w, cx);
                        if !chosen {
                            this.fields.focus("roleModel", w, cx)
                        }
                        cx.notify()
                    })),
            );
        }
        panel = panel.child(roles);
        let routing = reveal("role-editor", self.account.routing.is_some(), 240, w, cx);
        if routing > 0.001 {
            panel = panel.child(unfold(
                "role-editor-fold",
                routing,
                row()
                    .gap(px(6.))
                    .child(div().flex_1().child(self.fields.input("roleModel")))
                    .child(
                        button("save-role", "Save", "check")
                            .on_click(cx.listener(|this, _, w, cx| this.save_role(w, cx))),
                    ),
            ));
        }
        panel
    }
    fn general_tab(
        &self,
        panel: Stateful<Div>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let stay = !self.prefs().quit_on_close;
        let tray = crate::tray::available();
        let auto = self.workspace.approvals != "ask";
        let guard = self.workspace.guard_model.as_str();
        let release = self.release.as_ref();
        let status = match release.map(|r| r.state.as_str()) {
            Some("downloading") => format!(
                "Downloading {}…",
                release.map(|r| r.version.as_str()).unwrap_or_default()
            ),
            Some("ready") => format!(
                "{} is ready. Restart to finish.",
                release.map(|r| r.version.as_str()).unwrap_or_default()
            ),
            Some("installing") => "Installing…".to_owned(),
            Some("failed") => release.map(|r| r.message.clone()).unwrap_or_default(),
            _ if self.busy("checkUpdate") => "Checking…".to_owned(),
            _ => "Updates install when you restart or quit with no active work.".to_owned(),
        };
        panel
            .child(
                row()
                    .gap(px(11.))
                    .flex_shrink_0()
                    .child(mark(36.))
                    .child(
                        col()
                            .flex_1()
                            .child(heading(if self.workspace.version.is_empty() {
                                "Torque".to_owned()
                            } else {
                                format!("Torque {}", self.workspace.version)
                            }))
                            .child(dim(status)),
                    ),
            )
            .child(
                row()
                    .gap(px(6.))
                    .flex_shrink_0()
                    .flex_wrap()
                    .child(
                        button("check-update", "Check for updates", "refresh-cw").on_click(
                            cx.listener(|this, _, _, cx| {
                                this.skipped.clear();
                                this.issue(json!({"op":"checkUpdate"}), cx)
                            }),
                        ),
                    )
                    .child(self.changelog_button(cx))
                    .when(release.is_some_and(|r| r.state == "ready"), |el| {
                        el.child(
                            primary("restart-update", "Restart to update", "rotate-cw").on_click(
                                cx.listener(|this, _, _, cx| {
                                    this.issue(json!({"op":"installUpdate"}), cx)
                                }),
                            ),
                        )
                    }),
            )
            .child(rule())
            .child(heading("Approvals"))
            .child(
                option(
                    "approvals-auto",
                    "Auto: only stop for serious red flags",
                    "shield-check",
                    auto,
                )
                .on_click(cx.listener(|this, _, _, cx| {
                    this.issue(json!({"op":"approvals","mode":"auto"}), cx)
                })),
            )
            .child(
                option(
                    "approvals-ask",
                    "Ask before running commands",
                    "hand",
                    !auto,
                )
                .on_click(cx.listener(|this, _, _, cx| {
                    this.issue(json!({"op":"approvals","mode":"ask"}), cx)
                })),
            )
            .child(dim(if !auto {
                "Approve Always covers a whole category for file reads or image previews in this project. Commands still match their exact arguments.".to_owned()
            } else if guard.is_empty() {
                "Without a reviewer, Torque asks about actions you haven’t approved. Connect a provider or set the guard model under Providers › Model roles.".to_owned()
            } else {
                format!("{guard} reads each command before it runs. Routine work goes ahead; anything alarming stops and shows you why, with a Run anyway button. Change the model under Providers › Model roles › guard.")
            }))
            .when(self.workspace.has_approvals, |panel| {
                panel.child(
                    button("forget-approvals", "Forget saved approvals for this project", "rotate-ccw")
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.issue(json!({"op":"clearApprovals","project":this.workspace.project}), cx)
                        })),
                )
            })
            .child(rule())
            .map(|panel| self.notification_settings(panel, w, cx))
            .child(rule())
            .child(heading("Background worker"))
            .child(dim(format!(
                "Worker {} keeps agents, commands and previews running even after you quit the UI. Reopen Torque to pick up where you left off.",
                self.worker
            )))
            .child(
                button("stop-worker", "Stop worker and quit", "square")
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.prompt(
                            "Stop the background worker?",
                            "This cancels agents, commands and previews on this device and closes Torque. To keep work running, cancel and quit the UI instead.",
                            "Stop worker and quit",
                            json!({"op":"stopWorker"}),
                            cx,
                        )
                    })),
            )
            .child(rule())
            .child(heading("When the window closes"))
            .child(
                option(
                    "stay-running",
                    "Keep the UI in the tray",
                    if stay && tray {
                        "square-check"
                    } else {
                        "square"
                    },
                    stay && tray,
                )
                .map(|el| {
                    if !tray {
                        return el.still().opacity(0.5);
                    }
                    el.on_click(cx.listener(|this, _, _, cx| {
                        this.update_prefs(|prefs| prefs.quit_on_close = !prefs.quit_on_close, cx)
                    }))
                }),
            )
            .child(dim(if tray {
                "Close the window to hide it. Use the tray icon to reopen it or quit the UI."
            } else {
                "No tray is available here. Closing the window quits the UI, not the worker."
            }))
    }
}
