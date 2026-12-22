use base64::{Engine, engine::general_purpose::STANDARD};
use gpui::{Image, ImageFormat};
use image::{ImageFormat as Format, ImageReader};
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};
use std::{collections::HashMap, io::Cursor, sync::Arc};

#[derive(Clone, Debug)]
pub struct Photo {
    pub name: String,
    pub source: Arc<Image>,
    pub width: u32,
    pub height: u32,
}
impl Photo {
    pub fn from_bytes(name: String, bytes: Vec<u8>) -> anyhow::Result<Self> {
        anyhow::ensure!(
            bytes.len() <= 10 * 1024 * 1024,
            "Images must be 10 MB or less."
        );
        let fmt = image::guess_format(&bytes)?;
        let (width, height) =
            ImageReader::with_format(Cursor::new(&bytes), fmt).into_dimensions()?;
        anyhow::ensure!(
            width > 0 && height > 0 && width as u64 * height as u64 <= 40_000_000,
            "Image exceeds 40 megapixels."
        );
        let (kind, data) = match fmt {
            Format::Png => (ImageFormat::Png, bytes),
            Format::Jpeg => (ImageFormat::Jpeg, bytes),
            Format::WebP => (ImageFormat::Webp, bytes),
            Format::Gif => (ImageFormat::Gif, bytes),
            Format::Bmp => (ImageFormat::Bmp, bytes),
            Format::Tiff => {
                let mut png = Cursor::new(Vec::new());
                image::load_from_memory_with_format(&bytes, fmt)?
                    .write_to(&mut png, Format::Png)?;
                (ImageFormat::Png, png.into_inner())
            }
            _ => anyhow::bail!("Choose a PNG, JPEG, GIF, WebP, TIFF or BMP image."),
        };
        Ok(Self {
            name,
            source: Arc::new(Image::from_bytes(kind, data)),
            width,
            height,
        })
    }
    pub fn wire(&self) -> Value {
        let mime = match self.source.format {
            ImageFormat::Jpeg => "image/jpeg",
            ImageFormat::Gif => "image/gif",
            ImageFormat::Webp => "image/webp",
            ImageFormat::Bmp => "image/bmp",
            _ => "image/png",
        };
        json!({"base64":STANDARD.encode(&self.source.bytes),"mime":mime,"name":self.name})
    }
}
#[derive(Deserialize)]
struct WirePhoto {
    base64: String,
    #[serde(default)]
    name: String,
}
impl WirePhoto {
    fn decode(self) -> anyhow::Result<Photo> {
        Photo::from_bytes(self.name, STANDARD.decode(self.base64)?)
    }
}
impl<'de> Deserialize<'de> for Photo {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        WirePhoto::deserialize(deserializer)?
            .decode()
            .map_err(serde::de::Error::custom)
    }
}

// An unreadable image must not discard the entire file reply or conversation.
fn file_image<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Photo>, D::Error> {
    Ok(Option::<WirePhoto>::deserialize(d)?.and_then(|raw| raw.decode().ok()))
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Workspace {
    pub project: String,
    pub thread: String,
    pub actions: Vec<QuickAction>,
    pub cwd: String,
    pub root: String,
    pub hardware: Device,
    pub devices: Vec<Device>,
    pub hub: String,
    pub connected: bool,
    pub identity: Option<Identity>,
    pub keys: Vec<String>,
    pub endpoint: String,
    pub default_model: String,
    pub client_id: String,
    pub provider: String,
    pub model: String,
    pub ui: Value,
    pub version: String,
    pub harnesses: Vec<Harness>,
    pub providers: Vec<Integration>,
    pub roles: Vec<RoleModel>,
    /// Every GitHub account signed in on this device.
    pub accounts: Vec<AccountRow>,
    /// `auto`: a small model clears routine commands; `ask`: every one waits for a person.
    pub approvals: String,
    pub has_approvals: bool,
    /// The model auto mode asks; empty when none is available.
    pub guard_model: String,
    /// The small model that names conversations and makes suggestions.
    pub assist: AssistModel,
    /// Which alerts this device gives, by the engine's name for each choice.
    pub notifications: std::collections::HashMap<String, bool>,
    /// Every spelling of the open conversation's working root, longest first.
    /// Logs show `%ROOT%` in place of any of them.
    pub roots: Vec<String>,
}
/// `provider` and `model` are empty when this device can reach no model for
/// it; `chosen` is false while Torque picks the cheapest one on offer.
#[derive(Deserialize, Default, Clone, PartialEq)]
#[serde(default)]
pub struct AssistModel {
    pub provider: String,
    pub model: String,
    pub chosen: bool,
}
/// A native agent CLI on this device, with the binary and profile Torque uses for it.
#[derive(Deserialize, Default, Clone)]
#[serde(default, rename_all = "camelCase")]
pub struct Harness {
    pub id: String,
    pub installed: bool,
    pub binary: String,
    pub custom_binary: String,
    pub profile: String,
    pub profiles: Vec<ProfileDir>,
    pub profile_variable: String,
    pub version: String,
    pub account: String,
}
#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct ProfileDir {
    pub path: String,
    pub label: String,
}
/// A model provider or service the built-in agent can be connected to.
#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct Integration {
    pub id: String,
    pub title: String,
    pub description: String,
    pub connect: String,
    pub url: String,
    pub fields: Vec<IntegrationField>,
    pub connected: bool,
    pub hint: String,
}
#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct IntegrationField {
    pub name: String,
    pub label: String,
    pub secret: bool,
    pub placeholder: String,
    pub value: String,
    pub set: bool,
}
#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct RoleModel {
    pub role: String,
    pub model: String,
}
/// One choice in the model menu: `id` is sent back, `name` is what people call it.
#[derive(Deserialize, Default, Clone, PartialEq)]
#[serde(default)]
pub struct ModelRow {
    pub id: String,
    pub name: String,
    pub detail: String,
    /// Effort levels the model accepts, lowest first, then its harness's
    /// other ways of working; empty when it has none.
    pub efforts: Vec<String>,
    /// The level used when none is asked for.
    pub effort: String,
    /// The harness's own line about a level, by level.
    pub hints: HashMap<String, String>,
    /// The faster service tier a turn can opt into, when the model has one.
    pub fast: Option<Tier>,
}
/// A model's faster service tier: the id sent back with a turn, and what the
/// harness says it costs.
#[derive(Deserialize, Default, Clone, PartialEq)]
#[serde(default)]
pub struct Tier {
    pub id: String,
    pub detail: String,
}
/// Subscription usage or a prepaid account, compact readout first.
#[derive(Deserialize, Default, Clone, PartialEq)]
#[serde(default)]
pub struct HarnessUsage {
    pub harness: String,
    pub plan: String,
    pub windows: Vec<UsageWindow>,
    /// The balance or spend beside the plan's own limits, in words.
    pub credits: String,
    /// Account credits remaining in USD, distinct from per-key limits.
    pub balance: Option<f64>,
}
/// One limit: how full it is, 0 to 100, and when it empties again; 0 when unknown.
#[derive(Deserialize, Default, Clone, PartialEq)]
#[serde(default)]
pub struct UsageWindow {
    pub label: String,
    pub used: f32,
    pub resets: i64,
    /// What was spent of what, when the limit is money.
    pub note: String,
    /// Dollars left of money that is judged by the amount, not by its share.
    pub left: Option<f64>,
}
/// A newer release, from the moment it is found until it is installed.
#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct Release {
    pub version: String,
    pub state: String,
    pub progress: f32,
    pub message: String,
}
/// What one version changed, as its section of the changelog says it. Each
/// item is a line of Markdown.
#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct Notes {
    pub version: String,
    /// `YYYY-MM-DD`, or empty when the changelog gives none.
    pub date: String,
    pub sections: Vec<NoteGroup>,
}
/// A group of entries under a version: "New", "Fixed", or untitled.
#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct NoteGroup {
    pub title: String,
    pub items: Vec<String>,
}
#[derive(Deserialize, Default, Clone)]
#[serde(default, rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub os: String,
    pub arch: String,
    pub cpu: String,
    pub cores: usize,
    pub memory_g_b: u32,
    pub gpu: String,
    pub online: bool,
    pub accepting: bool,
    pub providers: Vec<String>,
}
#[derive(Deserialize, Clone)]
pub struct Identity {
    pub login: String,
}
#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct AccountRow {
    pub id: String,
    pub login: String,
    pub active: bool,
}
#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub group: String,
    // The tile this user gave it: a Lucide icon and a palette color, or "".
    pub icon: String,
    pub color: String,
    pub role: String,
    // None: an accessible repository that was never placed in the sidebar.
    pub hidden: Option<bool>,
    pub local: bool,
    /// The other view of the same folder: GitHub project or private local chats.
    pub linked: String,
    pub repo: Option<Repo>,
}
impl Project {
    pub fn listed(&self) -> bool {
        self.local || self.hidden == Some(false)
    }
    /// `owner/repo` shows as `repo`; the owner is surfaced on hover.
    pub fn title(&self) -> &str {
        self.name.rsplit('/').next().unwrap_or(&self.name)
    }
    pub fn owner(&self) -> Option<&str> {
        self.name.rsplit_once('/').map(|(owner, _)| owner)
    }
}
#[derive(Deserialize, Default)]
#[serde(default)]
pub struct SyncReview {
    pub project: String,
    pub key: String,
    pub root: String,
    pub branch: String,
    pub head: String,
    pub files: Vec<String>,
    pub excluded: Vec<String>,
    pub existing: String,
    pub private: bool,
    pub retry: String,
}
#[derive(Deserialize, Default, Clone)]
#[serde(default, rename_all = "camelCase")]
pub struct Repo {
    pub default_branch: String,
    pub description: String,
    pub private: bool,
}
#[derive(Deserialize)]
pub struct Thread {
    pub id: String,
    pub title: String,
    pub head: String,
    #[serde(default)]
    pub at: i64,
    pub origin: Option<String>,
    pub card: Option<String>,
    #[serde(default)]
    pub tree: bool,
    pub agent: Option<AgentSummary>,
}
#[derive(Deserialize)]
pub struct AgentSummary {
    pub state: String,
    pub device: String,
    pub provider: String,
    pub model: String,
    pub mine: bool,
    pub usage: Option<String>,
}
#[derive(Deserialize)]
pub struct QuickAction {
    pub id: String,
    pub title: String,
    pub source: String,
    pub author: String,
}
/// One thing the terminal prompt can offer: what is shown, the word that
/// replaces the one being typed when it differs, and a few words about it.
#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct Suggestion {
    pub name: String,
    pub text: String,
    pub detail: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Backup {
    pub head: String,
    pub at: i64,
    pub preview: String,
    pub before_restore: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub role: String,
    pub author: String,
    pub at: i64,
    pub device_name: String,
    /// The device the prompt was typed on; empty on messages older than this field.
    #[serde(default)]
    pub sender_name: String,
    pub provider: String,
    pub model: String,
    pub state: String,
    pub parts: Vec<Part>,
    /// The effort level the turn asked for; empty when it used the model's default.
    #[serde(default)]
    pub effort: String,
    /// The turn ran on its model's faster service tier.
    #[serde(default)]
    pub fast: bool,
}
#[derive(Deserialize)]
pub struct Part {
    pub kind: String,
    pub id: Option<String>,
    pub title: Option<String>,
    pub text: String,
    #[serde(default, deserialize_with = "file_image")]
    pub image: Option<Photo>,
}
#[derive(Deserialize, Default, PartialEq)]
#[serde(default)]
pub struct Git {
    pub branch: String,
    pub head: String,
    pub own: bool,
    pub base: String,
    pub ahead: u32,
    pub behind: u32,
    pub remote: String,
    pub pr: String,
    pub changes: Vec<Change>,
    pub commits: Vec<Commit>,
    pub incoming: Vec<Incoming>,
    pub fetching: bool,
    pub checked: i64,
    #[serde(rename = "fetchError")]
    pub fetch_error: String,
}
#[derive(Deserialize, PartialEq)]
pub struct Incoming {
    pub source: String,
    pub tip: String,
    pub remote: bool,
    pub ahead: u32,
    pub behind: u32,
    pub commits: Vec<IncomingCommit>,
}
#[derive(Deserialize, PartialEq)]
pub struct IncomingCommit {
    pub id: String,
    pub subject: String,
}
#[derive(Deserialize, PartialEq)]
pub struct Commit {
    pub id: String,
    pub subject: String,
    pub author: String,
    pub at: i64,
    #[serde(default)]
    pub ahead: bool,
}
#[derive(Deserialize, PartialEq)]
pub struct Change {
    pub path: String,
    pub index: String,
    pub work: String,
    #[serde(default)]
    pub protected: bool,
}
#[derive(Deserialize)]
pub struct FileEntry {
    pub path: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
}
#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum LinkKind {
    Dir,
    File,
    Image,
}
#[derive(Deserialize)]
pub struct LinkHit {
    pub path: String,
    pub kind: LinkKind,
}
#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Content {
    pub path: String,
    pub text: Option<String>,
    #[serde(default, deserialize_with = "file_image")]
    pub image: Option<Photo>,
    pub truncated: bool,
    pub size: usize,
    pub version: String,
    pub eol: String,
    pub guarded: bool,
    pub error: String,
}
#[derive(Deserialize, Default)]
#[serde(default)]
pub struct BoardData {
    pub boards: Vec<Board>,
    pub issues: Vec<Card>,
    pub warning: String,
    pub rules: Vec<Rule>,
}
#[derive(Deserialize)]
pub struct Board {
    pub id: String,
    pub title: String,
    pub number: u64,
    pub url: String,
    pub columns: Vec<Column>,
    pub cards: Vec<Card>,
}
#[derive(Deserialize)]
pub struct Column {
    pub id: String,
    pub name: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    pub board: String,
    pub prompt: String,
    pub provider: String,
    pub model: String,
}
#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Card {
    pub id: String,
    pub title: String,
    pub number: Option<u64>,
    pub url: String,
    pub status: String,
    pub repo: String,
}
#[derive(Deserialize)]
pub struct Member {
    pub login: String,
    pub role: String,
}
#[derive(Deserialize)]
pub struct EnvRow {
    pub key: String,
    pub value: String,
}
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Environment {
    pub file: String,
    pub files: Vec<String>,
    pub exists: bool,
    pub rows: Vec<EnvRow>,
    pub keys: Vec<String>,
    pub private_keys: Vec<String>,
    pub history: Vec<Version>,
}
#[derive(Deserialize)]
pub struct Version {
    pub id: String,
    pub author: String,
    pub at: i64,
    pub changed: Vec<String>,
}
#[derive(Deserialize)]
pub struct Difference {
    pub key: String,
    pub before: Option<String>,
    pub after: Option<String>,
}
#[derive(Deserialize)]
pub struct Target {
    pub kind: String,
    pub value: String,
    pub label: Option<String>,
}
/// Something the open checkout can run: what a manifest declares, or a
/// command the small model suggests (`detail` then says why).
#[derive(Deserialize, Default, Clone, PartialEq)]
#[serde(default)]
pub struct Runnable {
    pub title: String,
    pub command: String,
    /// The file that declares it; the list is grouped by it.
    pub source: String,
    pub detail: String,
    pub suggested: bool,
}
#[derive(Deserialize)]
pub struct FileMember {
    pub label: String,
    pub kind: String,
    pub detail: Option<String>,
}
/// Only commands launched from the Run menu go to the temporary tab.
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub enum TerminalTab {
    #[default]
    Terminal,
    Run,
}
pub struct Job {
    pub id: String,
    pub tab: TerminalTab,
    pub cwd: String,
    pub thread: String,
    pub project: String,
    pub source: String,
    /// Where it runs; this device's id for local jobs.
    pub device: String,
    pub text: String,
    pub exit: Option<i32>,
}
pub struct Approval {
    pub id: String,
    pub title: String,
    pub detail: String,
    pub options: Option<Vec<String>>,
    /// The conversation whose turn is asking; empty when the engine cannot tell.
    pub project: String,
    pub thread: String,
    /// Auto mode stopped this one: why, and what the agent says it was doing.
    pub flagged: bool,
    pub once_only: bool,
    pub always_scope: Option<String>,
    pub reason: String,
    pub intent: String,
}

/// A worker can outlive the UI version that launched it. An omitted address
/// is distinct from a worker explicitly reporting no link for this frame.
#[derive(Default, Deserialize)]
#[serde(untagged)]
pub enum FrameUrl {
    Page(String),
    Unavailable,
    #[default]
    #[serde(skip)]
    Unreported,
}

#[derive(Deserialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum Event {
    Fatal {
        message: String,
    },
    Error {
        message: String,
        op: Option<String>,
    },
    Notice {
        message: String,
    },
    /// Attached to a worker, which may already be running a turn.
    Boot {
        worker: u32,
    },
    Complete {
        ticket: u64,
        op: String,
    },
    State {
        #[serde(flatten)]
        state: Workspace,
    },
    Projects {
        projects: Vec<Project>,
    },
    ProjectReady {
        project: String,
    },
    SyncReview {
        #[serde(flatten)]
        review: SyncReview,
    },
    SyncNeeded {
        project: String,
        device: String,
        source: Option<String>,
    },
    Threads {
        project: String,
        threads: Vec<Thread>,
    },
    Browse {
        url: String,
    },
    History {
        thread: String,
        project: String,
        messages: Vec<Message>,
        #[serde(default)]
        backups: Vec<Backup>,
    },
    HistoryPreview {
        thread: String,
        project: String,
        head: String,
        messages: Vec<Message>,
    },
    Message {
        thread: String,
        message: Message,
    },
    Sent {
        thread: String,
        project: String,
    },
    Git {
        project: String,
        state: Option<Git>,
    },
    Members {
        project: String,
        members: Vec<Member>,
    },
    MentionFiles {
        request: u64,
        entries: Vec<FileEntry>,
    },
    Files {
        project: String,
        path: String,
        #[serde(default)]
        query: String,
        entries: Vec<FileEntry>,
    },
    File {
        project: String,
        cwd: String,
        id: String,
        content: Content,
    },
    FileChanged {
        cwd: String,
        path: String,
        version: String,
    },
    FileSaved {
        id: String,
        #[serde(default)]
        version: String,
        #[serde(default)]
        conflict: bool,
        #[serde(default)]
        error: String,
    },
    FileMembers {
        id: String,
        items: Vec<FileMember>,
    },
    FileSuggestion {
        id: String,
        text: String,
        error: String,
    },
    ResolvedLinks {
        cwd: String,
        request: u64,
        hits: Vec<LinkHit>,
    },
    Thumbnail {
        cwd: String,
        request: u64,
        image: Option<Photo>,
    },
    Diff {
        project: String,
        path: String,
        #[serde(default)]
        commit: String,
        #[serde(default)]
        title: String,
        diff: String,
    },
    Boards {
        project: String,
        #[serde(flatten)]
        data: BoardData,
    },
    Environment {
        project: String,
        #[serde(flatten)]
        data: Environment,
    },
    EnvironmentDiff {
        project: String,
        id: String,
        changes: Vec<Difference>,
    },
    EnvironmentChanged {
        project: String,
        file: String,
    },
    Frame {
        image: Option<Photo>,
        #[serde(default)]
        url: FrameUrl,
        label: Option<String>,
        device: Option<String>,
        thread: Option<String>,
    },
    Targets {
        project: String,
        targets: Vec<Target>,
    },
    Runnables {
        project: String,
        cwd: String,
        items: Vec<Runnable>,
        /// The model is still being asked for more.
        #[serde(default)]
        suggesting: bool,
    },
    PreviewStarted {
        thread: String,
        label: String,
    },
    Inspection {
        image: Option<Photo>,
        text: String,
    },
    Attachment {
        image: Photo,
    },
    Models {
        provider: String,
        device: String,
        models: Vec<ModelRow>,
    },
    Usage {
        harnesses: Vec<HarnessUsage>,
    },
    Changelog {
        releases: Vec<Notes>,
        #[serde(default)]
        pending: Vec<Notes>,
    },
    Update {
        #[serde(flatten)]
        release: Release,
    },
    Restart,
    Quit,
    Compiled {
        script: String,
    },
    Job {
        id: String,
        #[serde(default)]
        cwd: String,
        project: String,
        thread: String,
        source: String,
        #[serde(default)]
        device: String,
        #[serde(default)]
        tag: String,
        #[serde(default)]
        restored: bool,
        #[serde(default)]
        text: String,
        exit: Option<i32>,
    },
    Terminal {
        id: String,
        text: String,
    },
    JobExit {
        id: String,
        code: i32,
    },
    /// A list the terminal prompt asked for; `kind` and `dir` name the question.
    Completions {
        kind: String,
        cwd: String,
        #[serde(default)]
        dir: String,
        items: Vec<Suggestion>,
    },
    /// What the small model says `line` will do on `device`; empty when it could not say.
    Explained {
        line: String,
        #[serde(default)]
        device: String,
        summary: String,
        destructive: bool,
    },
    /// The command drafted for a request in plain language, or why there is none.
    Drafted {
        request: String,
        command: String,
        explanation: String,
        #[serde(default)]
        error: String,
    },
    Approval {
        id: String,
        title: String,
        detail: String,
        options: Option<Vec<String>>,
        #[serde(default)]
        project: String,
        #[serde(default)]
        thread: String,
        #[serde(default)]
        flagged: bool,
        #[serde(default, rename = "onceOnly")]
        once_only: bool,
        #[serde(rename = "alwaysScope")]
        always_scope: Option<String>,
        #[serde(default)]
        reason: String,
        #[serde(default)]
        intent: String,
    },
    ApprovalClosed {
        id: String,
    },
    LoginCode {
        code: Option<String>,
        url: Option<String>,
    },
    AccountChanged,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unreadable_photo_does_not_hide_the_conversation() {
        let parts: Vec<Part> = serde_json::from_value(json!([
            {"kind": "image", "text": "", "image": {"base64": "bm90IGFuIGltYWdl"}},
            {"kind": "text", "text": "After the image"}
        ]))
        .unwrap();
        assert!(parts[0].image.is_none());
        assert_eq!(parts[1].text, "After the image");
    }
}
