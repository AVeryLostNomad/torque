use crate::model::Event;
use anyhow::{Context, Result};
use serde_json::Value;
use std::{
    env,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::mpsc,
    thread,
};

pub struct Bridge(mpsc::Sender<Value>);
impl Bridge {
    pub fn open() -> Result<(Self, async_channel::Receiver<Event>)> {
        let sidecar = env::current_exe()?.with_file_name(if cfg!(windows) {
            "torque-engine.exe"
        } else {
            "torque-engine"
        });
        let mut cmd = if sidecar.is_file() {
            Command::new(sidecar)
        } else if cfg!(debug_assertions) {
            let mut dev = Command::new("bun");
            dev.arg("--no-env-file");
            dev.arg("run")
                .arg(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("engine/main.ts"));
            dev
        } else {
            anyhow::bail!("The Torque engine is missing. Reinstall both executables together.")
        };
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        // Only the relay belongs to this window. The worker outlives both.
        let mut child = cmd
            .arg("bridge")
            .arg(std::process::id().to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .context("Could not connect to Torque’s background worker")?;
        let stdout = child.stdout.take().unwrap();
        let mut stdin = child.stdin.take().unwrap();
        let (tx, rx) = mpsc::channel();
        let (events, inbox) = async_channel::bounded(96);
        thread::spawn(move || {
            for value in rx {
                if serde_json::to_writer(&mut stdin, &value).is_err()
                    || stdin.write_all(b"\n").is_err()
                {
                    break;
                }
            }
        });
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::new();
            let mut expected = false;
            while let Ok(n) = reader.read_until(b'\n', &mut line) {
                if n == 0 {
                    break;
                }
                let event =
                    serde_json::from_slice::<Event>(&line).unwrap_or_else(|err| Event::Error {
                        message: format!("Invalid engine event: {err}"),
                        op: None,
                    });
                expected |= matches!(event, Event::Fatal { .. } | Event::Quit | Event::Restart);
                if events.send_blocking(event).is_err() {
                    break;
                }
                line.clear();
            }
            let _ = child.wait();
            if !expected {
                let _ = events.send_blocking(Event::Fatal {
                    message: "Worker disconnected. Reopen Torque to reconnect.".into(),
                });
            }
        });
        Ok((Self(tx), inbox))
    }
    pub fn send(&self, command: Value) -> bool {
        self.0.send(command).is_ok()
    }
}
