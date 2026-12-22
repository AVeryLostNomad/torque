use std::{env, path::PathBuf, process::Command};

fn main() {
    #[cfg(feature = "hot-reload")]
    {
        // dx 0.7 clears this file before every full build, but its fingerprint
        // invalidation misses Cargo 1.100's new layout. Relink only Torque so
        // dx can capture fresh linker arguments on restart and manual rebuild.
        println!("cargo:rerun-if-env-changed=DX_LINK_ARGS_FILE");
        if let Some(path) = env::var_os("DX_LINK_ARGS_FILE") {
            println!("cargo:rerun-if-changed={}", PathBuf::from(path).display());
        }
    }

    if env::var_os("CARGO_CFG_TARGET_OS").as_deref() != Some(std::ffi::OsStr::new("windows")) {
        return;
    }
    println!("cargo:rerun-if-changed=assets/torque.ico");
    println!("cargo:rerun-if-changed=assets/torque.rc");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let msvc = env::var("CARGO_CFG_TARGET_ENV").unwrap() == "msvc";
    let obj = out.join(if msvc { "torque.res" } else { "torque.o" });
    let status = if msvc {
        Command::new("rc.exe")
            .args(["/nologo", "/fo"])
            .arg(&obj)
            .arg("assets/torque.rc")
            .status()
    } else {
        let tool = env::var_os("WINDRES").unwrap_or_else(|| {
            if cfg!(windows) {
                "windres".into()
            } else {
                "x86_64-w64-mingw32-windres".into()
            }
        });
        Command::new(tool)
            .args(["-i", "assets/torque.rc", "-O", "coff", "-o"])
            .arg(&obj)
            .status()
    }
    .expect("Windows builds require the Windows SDK resource compiler or MinGW windres");
    assert!(status.success(), "Resource compilation failed");
    println!("cargo:rustc-link-arg-bin=torque={}", obj.display());
}
