use base64::{Engine, engine::general_purpose::STANDARD};
use gpui::{Image, ImageFormat};
use image::{ImageFormat as Format, ImageReader};
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};
use std::{io::Cursor, sync::Arc};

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
impl<'de> Deserialize<'de> for Photo {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Wire {
            base64: String,
            #[serde(default)]
            name: String,
        }
        let raw = Wire::deserialize(deserializer)?;
        let bytes = STANDARD
            .decode(raw.base64)
            .map_err(serde::de::Error::custom)?;
        Photo::from_bytes(raw.name, bytes).map_err(serde::de::Error::custom)
    }
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Workspace {
    pub project: String,
    pub thread: String,
    pub threads: Vec<Thread>,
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
pub struct Project {
    pub id: String,
    pub name: String,
    pub group: String,
    pub role: String,
    pub hidden: bool,
    pub local: bool,
    pub repo: Option<Repo>,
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
    pub origin: Option<String>,
    pub card: Option<String>,
    pub agent: Option<AgentSummary>,
}
impl Thread {
    pub fn running(&self) -> bool {
        self.agent.as_ref().is_some_and(|a| a.state == "running")
    }
}
#[derive(Deserialize)]
pub struct AgentSummary {
    pub prompt: Option<String>,
    pub state: String,
    pub device: String,
    pub provider: String,
    pub model: String,
    pub at: i64,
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
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub role: String,
    pub author: String,
    pub at: i64,
    pub device_name: String,
    pub provider: String,
    pub model: String,
    pub state: String,
    pub parts: Vec<Part>,
}
#[derive(Deserialize)]
pub struct Part {
    pub kind: String,
    pub id: Option<String>,
    pub title: Option<String>,
    pub text: String,
    pub image: Option<Photo>,
}
#[derive(Deserialize, Default, PartialEq)]
pub struct Git {
    pub branch: String,
    pub head: String,
    pub trees: Vec<Tree>,
    pub changes: Vec<Change>,
}
#[derive(Deserialize, PartialEq)]
pub struct Tree {
    pub path: String,
    pub branch: String,
    pub head: String,
    #[serde(default)]
    pub locked: bool,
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
#[derive(Deserialize)]
pub struct Content {
    pub path: String,
    pub text: Option<String>,
    pub image: Option<Photo>,
    #[serde(default)]
    pub truncated: bool,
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
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Environment {
    pub file: String,
    pub files: Vec<String>,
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
pub struct Job {
    pub id: String,
    pub thread: String,
    pub project: String,
    pub source: String,
    pub text: String,
    pub exit: Option<i32>,
}
pub struct Approval {
    pub id: String,
    pub title: String,
    pub detail: String,
    pub options: Option<Vec<String>>,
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
    History {
        thread: String,
        project: String,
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
    Files {
        project: String,
        path: String,
        entries: Vec<FileEntry>,
    },
    File {
        project: String,
        content: Content,
    },
    Diff {
        project: String,
        path: String,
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
        label: Option<String>,
        device: Option<String>,
        thread: Option<String>,
    },
    Targets {
        project: String,
        targets: Vec<Target>,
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
        models: Vec<String>,
    },
    Compiled {
        script: String,
    },
    Job {
        id: String,
        project: String,
        thread: String,
        source: String,
    },
    Terminal {
        id: String,
        text: String,
    },
    JobExit {
        id: String,
        code: i32,
    },
    Approval {
        id: String,
        title: String,
        detail: String,
        options: Option<Vec<String>>,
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
