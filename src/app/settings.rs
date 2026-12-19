use super::{inspector::panel_scroll, *};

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
    pub(super) fn save_provider_setting(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let key = self.fields.get("keyName", cx).trim().to_ascii_uppercase();
        let value = self.fields.get("apiKey", cx);
        if value.trim().is_empty() || key.is_empty() {
            self.notify("Enter a provider setting and value.", true, cx);
            return;
        }
        self.fields.set("apiKey", "", w, cx);
        let command = json!({"op":"apiKey","name":key,"value":value});
        if key == "OPENAI_BASE_URL" {
            self.prompt("Change OpenAI-compatible endpoint?", "Changing this removes the saved OpenAI key, format, default and associated role models. Only use a server you trust with prompts, tools and files.", "Change endpoint", command,cx)
        } else if key == "AZURE_OPENAI_RESOURCE" {
            self.prompt("Change Azure resource?", "Changing your resource clears its saved deployment and credentials. Enter the resource name, not a URL.", "Save resource", command,cx)
        } else if key == "OPENAI_API_KEY" && !self.workspace.endpoint.is_empty() {
            self.prompt(
                "Use this custom endpoint?",
                format!(
                    "This key will be sent to {}. Only save a key issued for this server.",
                    self.workspace.endpoint
                ),
                "Save key",
                command,
                cx,
            )
        } else {
            self.issue(command, cx)
        }
    }
    pub(super) fn update_device(&mut self, accepting: bool, cx: &mut Context<Self>) {
        let q = json!({"op":"device","name":self.fields.get("device",cx),"accepting":accepting});
        if accepting && !self.workspace.hardware.accepting {
            self.prompt("Allow remote execution?","Your other signed-in devices can start agents and copy Git changes on this computer. Only enable this on a trusted hub and computer.","Allow",q,cx)
        } else {
            self.issue(q, cx)
        }
    }
    pub(super) fn settings(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut panel = panel_scroll("settings-view");
        let mut tabs = row().gap(px(4.)).flex_wrap();
        for (tab, name) in ["Account", "Devices", "Providers"].into_iter().enumerate() {
            tabs = tabs.child(
                control(format!("account-{tab}"), name)
                    .px(px(10.))
                    .when(tab == self.account.tab, |el| {
                        el.bg(rgba(SELECT)).text_color(rgb(ACCENT))
                    })
                    .child(name)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.account.tab = tab;
                        cx.notify()
                    })),
            );
        }
        panel = panel.child(tabs);
        match self.account.tab {
            0 => {
                if let Some(user) = &self.workspace.identity {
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
                    panel=panel.child(section("GitHub")).child(dim("Connect an account to browse repositories, open project boards and pair your computers."))
                        .child(primary("login-cli",if self.busy("login"){"Signing in…"}else{"Use GitHub CLI"},"github").justify_center().when(!self.busy("login"),|el|el.on_click(cx.listener(|this,_,_,cx|this.issue(json!({"op":"login","method":"gh"}),cx)))))
                        .child(dim("Uses the active account from gh auth login."));
                    if let Some((code, url)) = &self.account.login_code {
                        panel = panel.child(self.code_panel(code, url, cx));
                    } else {
                        panel=panel.child(rule()).child(heading("Device sign-in")).child(dim("Use a GitHub OAuth app with device flow enabled."))
                            .child(self.fields.input("client")).child(button("login-device","Continue in browser","external-link").on_click(cx.listener(|this,_,_,cx|this.issue(json!({"op":"login","method":"device","clientId":this.fields.get("client",cx)}),cx))))
                            .child(section("Personal access token")).child(dim("Use repo, read:org and project access for all features. Credentials are encrypted on this device."))
                            .child(self.fields.input("pat")).child(button("login-token","Sign in with token","key-round").on_click(cx.listener(|this,_,w,cx|{
                                this.issue(json!({"op":"login","method":"token","token":this.fields.get("pat",cx)}),cx);this.fields.set("pat","",w,cx)
                            })));
                    }
                }
                panel = panel
                    .child(rule())
                    .child(heading("Local Git folder"))
                    .child(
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
                    .child(dim("Only devices signed in to your account can request execution. Other project members can follow the conversation."));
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
            _ => {
                panel=panel.child(heading("Torque · Built in"))
                    .child(dim("Use a provider key or run Ollama or LM Studio locally. Choose a model in the composer. Type / for planning, review and other commands."))
                    .child(section("Provider settings"))
                    .child(dim("Encrypted on this computer. Keys are used only by the built-in agent on this device."));
                let mut presets = row().flex_wrap().gap(px(5.));
                for (title, key) in [
                    ("OpenAI", "OPENAI_API_KEY"),
                    ("Anthropic", "ANTHROPIC_API_KEY"),
                    ("Gemini", "GEMINI_API_KEY"),
                    ("OpenRouter", "OPENROUTER_API_KEY"),
                    ("Firecrawl", "FIRECRAWL_API_KEY"),
                    ("GitHub", "GH_TOKEN"),
                    ("Endpoint", "OPENAI_BASE_URL"),
                    ("Model ID", "OPENAI_MODEL"),
                    ("API format", "OPENAI_FORMAT"),
                    ("Azure resource", "AZURE_OPENAI_RESOURCE"),
                    ("Deployment", "AZURE_OPENAI_DEPLOYMENT"),
                    ("Azure key", "AZURE_OPENAI_API_KEY"),
                    ("Vertex project", "GOOGLE_CLOUD_PROJECT"),
                    ("Vertex token", "GOOGLE_CLOUD_ACCESS_TOKEN"),
                    ("AWS region", "AWS_REGION"),
                    ("Bedrock", "AWS_BEARER_TOKEN_BEDROCK"),
                ] {
                    presets = presets.child(button(format!("key-{key}"), title, "").on_click(
                        cx.listener(move |this, _, w, cx| {
                            this.fields.set("keyName", key, w, cx);
                            this.fields.set("apiKey", "", w, cx);
                            this.fields.focus("apiKey", w, cx)
                        }),
                    ))
                }
                panel=panel.child(presets)
                    .child(dim("Custom OpenAI service: set the endpoint first, then its key and model. Set API format to responses if your service doesn’t use chat completions."))
                    .child(section("Model roles"))
                    .child(dim("With Provider default selected, route work to a provider/model. A fallback asks before switching on a rate limit."))
                    .child(["DEFAULT","CHAT","PLAN","REVIEW","VISION","TASK","ADVISOR","FAST","DEEP","COMPACT","FALLBACK"].into_iter().fold(row().flex_wrap().gap(px(5.)), |row, role| {
                        let setting = format!("MODEL_{role}");
                        row.child(button(format!("key-{setting}"), role.to_ascii_lowercase(), "").on_click(cx.listener(move |this,_,w,cx| {
                            this.fields.set("keyName", setting.clone(),w,cx);
                            this.fields.set("apiKey", "",w,cx);
                            this.fields.focus("apiKey",w,cx);
                        })))
                    }))
                    .when(!self.workspace.endpoint.is_empty(),|el|el.child(dim(format!("Endpoint · {}",self.workspace.endpoint))))
                    .when(!self.workspace.default_model.is_empty(),|el|el.child(dim(format!("Model · {}",self.workspace.default_model))))
                    .child(self.fields.input("keyName")).child(self.fields.input("apiKey"))
                    .child(primary("save-key","Save on this computer","lock-keyhole").on_click(cx.listener(|this,_,w,cx|this.save_provider_setting(w,cx))));
                for key in &self.workspace.keys {
                    let name = key.clone();
                    panel=panel.child(row().child(dim(key.clone()).font_family(MONO).truncate().flex_1())
                        .child(icon_button(format!("remove-key-{name}"),"Remove saved setting","trash-2").on_click(cx.listener(move|this,_,_,cx|{
                            let message=match name.as_str() {
                                "OPENAI_BASE_URL" => "Restore the OpenAI endpoint? Its key, format, default and associated role models will be removed.".to_string(),
                                "AZURE_OPENAI_RESOURCE" => "Remove the Azure resource, deployment and credentials?".to_string(),
                                _ => name.clone(),
                            };
                            this.prompt("Remove this setting?",message,"Remove",json!({"op":"apiKey","name":name,"value":""}),cx)
                        }))));
                }
                panel=panel.child(rule()).child(section("Native integrations")).child(dim("These use the official tools and existing sign-ins on the executing computer."));
                for (p, title, login, url) in [
                    (
                        "codex",
                        "Codex · ChatGPT",
                        "codex login",
                        "https://developers.openai.com/codex/cli/",
                    ),
                    (
                        "claude",
                        "Claude Code",
                        "claude auth login",
                        "https://code.claude.com/docs/en/overview",
                    ),
                    (
                        "agy",
                        "Antigravity",
                        "agy",
                        "https://antigravity.google/docs/cli/overview",
                    ),
                ] {
                    let installed = self.workspace.hardware.providers.iter().any(|s| s == p);
                    panel = panel.child(
                        row()
                            .gap(px(9.))
                            .child(glyph(provider_icon(p), 17.).text_color(rgb(ACCENT)))
                            .child(
                                col()
                                    .flex_1()
                                    .child(label(title))
                                    .child(dim(login).font_family(MONO).text_size(px(11.))),
                            )
                            .child(
                                dim(if installed { "Installed" } else { "Get CLI" })
                                    .text_color(rgb(if installed { MINT } else { TEXT })),
                            )
                            .child(
                                icon_button(
                                    format!("install-{p}"),
                                    "Setup instructions",
                                    "external-link",
                                )
                                .on_click(move |_, _, cx| cx.open_url(url)),
                            ),
                    );
                }
                panel = panel.child(button("rescan", "Scan again", "refresh-cw").on_click(
                    cx.listener(|this, _, _, cx| {
                        this.update_device(this.workspace.hardware.accepting, cx)
                    }),
                ));
            }
        }
        panel.into_any_element()
    }
    pub(super) fn projects_panel(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut panel = panel_scroll("manage-list");
        if let Some(p) = self.projects.iter().find(|p| p.id == self.manage_id) {
            let key = p.id.clone();
            let hidden = p.hidden;
            let group = p.group.clone();
            panel = panel
                .child(heading(p.name.clone()))
                .child(dim("Group and visibility preferences are personal."))
                .child(
                    row()
                        .gap(px(7.))
                        .child(div().flex_1().child(self.fields.input("group")))
                        .child(
                            button("save-group", "Save", "check")
                                .on_click(cx.listener(|this, _, _, cx| this.set_group(cx))),
                        ),
                )
                .child(
                    button(
                        "hide-project",
                        if hidden {
                            "Show project"
                        } else {
                            "Hide project"
                        },
                        if hidden { "eye" } else { "eye-off" },
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.issue(
                            json!({"op":"layout","id":key,"group":group,"hidden":!hidden}),
                            cx,
                        )
                    })),
                )
                .child(rule());
        }
        panel = panel.child(heading("All projects"));
        for p in &self.projects {
            let key = p.id.clone();
            let group = p.group.clone();
            panel = panel.child(
                option(
                    format!("organize-{key}"),
                    p.name.clone(),
                    if p.hidden { "eye-off" } else { "folder" },
                    key == self.manage_id,
                )
                .child(dim(short(&group, 13)))
                .on_click(cx.listener(move |this, _, w, cx| {
                    this.fields.set("group", group.clone(), w, cx);
                    this.manage_id = key.clone();
                    cx.notify()
                })),
            );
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
                    control(format!("role-{index}"), label)
                        .px(px(7.))
                        .when(self.account.role == index, |e| {
                            e.bg(rgba(SELECT)).text_color(rgb(ACCENT))
                        })
                        .child(label)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.account.role = index;
                            cx.notify()
                        })),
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
        panel.child(dim("Select a GitHub repository on a connected collaboration hub to share this project across devices."))
            .child(button("setup-hub","Account settings","settings").on_click(cx.listener(|this,_,w,cx|{this.account.tab=0;this.open_panel(Panel::Settings,w,cx)})))
    }
    pub(super) fn env_panel(&self, cx: &mut Context<Self>) -> AnyElement {
        let data = &self.vault.data;
        let mut panel = panel_scroll("env-panel");
        if !self.workspace.connected || self.project().is_some_and(|p| p.local) {
            panel = self
                .needs_hub(
                    panel.child(dim("Local encrypted history only.").text_color(rgb(AMBER))),
                    cx,
                )
                .child(rule());
        }
        panel = panel.child(
            row()
                .gap(px(6.))
                .child(div().flex_1().child(self.fields.input("env")))
                .child(
                    button("load-env", "Load", "")
                        .on_click(cx.listener(|this, _, w, cx| this.submit_field("env", w, cx))),
                ),
        );
        if data.files.len() > 1 {
            let mut files = row().gap(px(4.)).flex_wrap();
            for name in &data.files {
                let file = name.clone();
                files = files.child(button(format!("env-{name}"), name.clone(), "").on_click(
                    cx.listener(move |this, _, _, cx| {
                        this.issue(json!({"op":"environment","file":file}), cx)
                    }),
                ));
            }
            panel = panel.child(files);
        }
        if self.workspace.cwd.is_empty() {
            panel = panel.child(self.checkout_prompt(cx));
        }
        if self.vault.stale {
            panel = panel.child(
                dim("A new version is available. Reload before publishing.").text_color(rgb(AMBER)),
            );
        }
        if !data.file.is_empty() && !self.workspace.cwd.is_empty() {
            panel=panel.child(heading("Machine-only rows")).child(dim("Select values that must stay on this computer. Other rows sync with everyone who has project access. New keys require review."));
            if data.keys.is_empty() {
                panel=panel.child(dim(format!("Add assignments to {} in the project folder, then reload. On macOS use chmod 600.",data.file)))
            }
            let mut list = col().flex_shrink_0();
            for key in &data.keys {
                let private = self.vault.selected.contains(key);
                let name = key.clone();
                let mut line = row().gap(px(5.)).child(
                    div().flex_1().min_w_0().child(
                        option(
                            format!("private-{name}"),
                            name.clone(),
                            if private { "square-check" } else { "square" },
                            private,
                        )
                        .font_family(MONO)
                        .child(dim(if private { "Local" } else { "Shared" }))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if this.readonly() {
                                return;
                            }
                            if !this.vault.selected.remove(&name) {
                                this.vault.selected.insert(name.clone());
                            }
                            cx.notify()
                        })),
                    ),
                );
                let editable = private && data.private_keys.contains(key) && !self.vault.stale;
                if editable {
                    let name = key.clone();
                    line = line.child(
                        icon_button(
                            format!("edit-private-{key}"),
                            "Set value on this machine",
                            "pencil",
                        )
                        .on_click(cx.listener(move |this, _, w, cx| {
                            this.vault.editing = Some(name.clone());
                            this.fields.set("privateValue", "", w, cx);
                            this.fields.focus("privateValue", w, cx);
                            cx.notify();
                        })),
                    );
                }
                list = list.child(line);
                if editable && self.vault.editing.as_ref() == Some(key) {
                    list = list.child(
                        row()
                            .gap(px(6.))
                            .py(px(5.))
                            .child(div().flex_1().child(self.fields.input("privateValue")))
                            .child(button("save-private", "Save locally", "check").on_click(
                                cx.listener(|this, _, w, cx| {
                                    this.submit_field("privateValue", w, cx)
                                }),
                            ))
                            .child(icon_button("cancel-private", "Cancel", "x").on_click(
                                cx.listener(|this, _, w, cx| {
                                    this.vault.editing = None;
                                    this.fields.set("privateValue", "", w, cx);
                                    cx.notify();
                                }),
                            )),
                    );
                }
            }
            panel = panel.child(list);
            if !self.readonly() && !data.keys.is_empty() {
                panel=panel.child(primary("publish-env",if data.history.is_empty(){"Start sharing"}else{"Publish changes"},"lock-keyhole").on_click(cx.listener(|this,_,_,cx|{
                    let v=&this.vault.data;
                    this.prompt(format!("Share {}?",v.file),"Unselected values and file comments will be visible to all project members. Changes stay in encrypted version history, even if you make a key private later.","Publish",json!({"op":"publishEnv","file":v.file,"privateKeys":this.vault.selected,"previous":v.history.first().map(|h|h.id.as_str()).unwrap_or("")}),cx);
                })));
            }
        }
        if !data.history.is_empty() {
            panel = panel
                .child(rule())
                .child(heading("Version history"))
                .child(dim("Open a version to reveal its changed values."));
            for version in &data.history {
                let key = version.id.clone();
                let open = self.vault.diff.as_ref().is_some_and(|(id, _)| id == &key);
                panel = panel.child(
                    option(
                        format!("version-{key}"),
                        format!("{} · {}", version.author, format_time(version.at, true)),
                        if open { "eye-off" } else { "eye" },
                        open,
                    )
                    .child(dim(format!("{} keys", version.changed.len())))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if open {
                            this.vault.diff = None;
                            cx.notify()
                        } else {
                            this.issue(json!({"op":"compare","id":key}), cx)
                        }
                    })),
                );
                if open && let Some((_, changes)) = &self.vault.diff {
                    for change in changes {
                        panel = panel.child(
                            col()
                                .gap(px(3.))
                                .flex_shrink_0()
                                .child(label(change.key.clone()).font_family(MONO))
                                .when_some(change.before.clone(), |e, s| {
                                    e.child(
                                        dim(format!("− {s}"))
                                            .text_color(rgb(RED))
                                            .font_family(MONO),
                                    )
                                })
                                .when_some(change.after.clone(), |e, s| {
                                    e.child(
                                        dim(format!("+ {s}"))
                                            .text_color(rgb(MINT))
                                            .font_family(MONO),
                                    )
                                }),
                        );
                    }
                }
            }
            if !self.workspace.cwd.is_empty() {
                panel=panel.child(button("force-sync","Use shared version","download").on_click(cx.listener(|this,_,_,cx|this.prompt("Replace conflicting local edits?","The newest shared version will replace local changes to shared rows. Machine-only values are preserved.","Use shared",json!({"op":"acceptEnv","file":this.vault.data.file}),cx))))
            }
        }
        panel.into_any_element()
    }
}
