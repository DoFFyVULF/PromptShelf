//! "Open in ComfyUI": push a saved workflow into the running local ComfyUI
//! and open it either in the browser (Portable) or in the ComfyUI Desktop
//! window.
//!
//! ComfyUI keeps user files (and workflows) under its server-side userdata
//! folder, reachable through the HTTP API for both the Portable server (8188)
//! and ComfyUI Desktop (8000 or 8188, depending on the Desktop version),
//! regardless of where each install stores its user directory on disk.
//!
//! Current ComfyUI frontends open `/?workflows=<folder>` directly, but older
//! frontends (1.51.x, paired with ComfyUI 0.35) have no workflow URL loader.
//! They also cannot load API-format graphs (`{id: {class_type, inputs}}`) from
//! the Workflows sidebar; only drag-and-drop / `loadApiJson` understands that
//! format. To support both, we place a tiny extension in the local frontend's
//! `extensions/` folder.
//!
//! For Portable/browser ComfyUI we open
//! `/?promptshelf=<userdata file>&...`; the extension waits for startup, fetches
//! the uploaded JSON, and loads it with `loadApiJson` or `loadGraphData`.
//!
//! ComfyUI Desktop must load the workflow inside its own embedded window, so
//! we cannot just open a browser URL. Instead we write a one-shot request file
//! into userdata, bring the Desktop window forward, and let the extension poll
//! and acknowledge that request. If the Desktop page predates the extension,
//! we reload it once (triggered through the window's renderer) so the newly
//! installed extension is picked up.

use crate::models::{es, WorkflowInfo};
use rusqlite::OptionalExtension;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Ports where a local ComfyUI listens: Portable first, then legacy Desktop.
const COMFY_PORTS: [u16; 2] = [8188, 8000];
const EXTENSION_FILE: &str = "promptshelf.js";
const EXTENSION_JS: &str = include_str!("promptshelf_extension.js");
/// Bump together with EXTENSION_VERSION in promptshelf_extension.js.
const EXTENSION_VERSION: u32 = 2;
const READY_FILE: &str = "promptshelf/_state/ready.json";
const REQUEST_FILE: &str = "promptshelf/_state/request.json";
const ACK_FILE: &str = "promptshelf/_state/ack.json";
const DESKTOP_ACK_TIMEOUT: Duration = Duration::from_secs(45);
const DESKTOP_REQUEST_TTL_MS: u64 = 120_000;

/// Executable names used by ComfyUI Desktop on Windows and macOS.
fn looks_like_desktop_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    lower.contains("comfy desktop")
        || lower.contains("comfyui desktop")
        || lower.contains("comfy-desktop")
        || lower.contains("comfyui-desktop")
}

#[cfg(windows)]
mod desktop_window {
    use super::looks_like_desktop_name;
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::path::PathBuf;
    use std::process::Command;
    use std::ptr;
    use std::thread;
    use std::time::{Duration, Instant};

    use windows_sys::core::BOOL;
    use windows_sys::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT};
    use windows_sys::Win32::System::Threading::{
        AttachThreadInput, GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        keybd_event, MapVirtualKeyW, KEYEVENTF_KEYUP, MAPVK_VK_TO_VSC, VK_F5, VK_MENU,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, EnumChildWindows, EnumWindows, GetClassNameW, GetForegroundWindow,
        GetWindowRect, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
        IsWindowVisible, PostMessageW, SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW,
        WM_KEYDOWN, WM_KEYUP,
    };

    #[derive(Clone, Copy)]
    pub struct DesktopWindow(HWND);

    fn window_title(hwnd: HWND) -> String {
        unsafe {
            let len = GetWindowTextLengthW(hwnd);
            if len <= 0 {
                return String::new();
            }
            let mut buf = vec![0u16; len as usize + 1];
            let n = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            String::from_utf16_lossy(&buf[..n.max(0) as usize])
        }
    }

    fn class_name(hwnd: HWND) -> String {
        let mut buf = [0u16; 256];
        let n = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }

    fn window_area(hwnd: HWND) -> i64 {
        let mut rect = RECT::default();
        unsafe {
            if GetWindowRect(hwnd, &mut rect) == 0 {
                return 0;
            }
        }
        (rect.right - rect.left) as i64 * (rect.bottom - rect.top) as i64
    }

    fn process_image_path(pid: u32) -> Option<PathBuf> {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return None;
        }
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) };
        unsafe {
            CloseHandle(handle);
        }
        if ok == 0 {
            return None;
        }
        Some(PathBuf::from(OsString::from_wide(&buf[..len as usize])))
    }

    pub fn is_desktop_process(pid: u32) -> bool {
        process_image_path(pid)
            .and_then(|path| {
                path.file_name()
                    .map(|name| looks_like_desktop_name(&name.to_string_lossy()))
            })
            .unwrap_or(false)
    }

    struct FindState {
        pid: Option<u32>,
        best: HWND,
        best_area: i64,
    }

    unsafe extern "system" fn enum_top(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam as *mut FindState);
        if IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == std::process::id() {
            return 1;
        }
        let title = window_title(hwnd);
        if title.is_empty() {
            return 1;
        }
        let exe_name = process_image_path(pid).and_then(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().to_lowercase())
        });
        let matches = if let Some(target) = state.pid {
            pid == target
                && exe_name
                    .as_deref()
                    .map(looks_like_desktop_name)
                    .unwrap_or(true)
        } else {
            let exe_match = exe_name
                .as_deref()
                .is_some_and(looks_like_desktop_name);
            let title_match = {
                let lower = title.to_lowercase();
                lower.contains("comfy desktop") || lower.contains("comfyui desktop")
            };
            exe_match || (exe_name.is_none() && title_match)
        };
        if matches {
            let area = window_area(hwnd);
            if state.best.is_null() || area > state.best_area {
                state.best = hwnd;
                state.best_area = area;
            }
        }
        1
    }

    pub fn find(pid: Option<u32>) -> Option<DesktopWindow> {
        let mut state = FindState {
            pid,
            best: ptr::null_mut(),
            best_area: 0,
        };
        unsafe {
            EnumWindows(Some(enum_top), &mut state as *mut FindState as LPARAM);
        }
        if state.best.is_null() {
            None
        } else {
            Some(DesktopWindow(state.best))
        }
    }

    pub fn focus(window: DesktopWindow) {
        let hwnd = window.0;
        unsafe {
            if IsIconic(hwnd) != 0 {
                ShowWindow(hwnd, SW_RESTORE);
            } else {
                ShowWindow(hwnd, SW_SHOW);
            }
            let foreground = GetForegroundWindow();
            let mut fg_pid = 0u32;
            let fg_thread = if foreground.is_null() {
                0
            } else {
                GetWindowThreadProcessId(foreground, &mut fg_pid)
            };
            let me = GetCurrentThreadId();
            let attached =
                fg_thread != 0 && fg_thread != me && AttachThreadInput(me, fg_thread, 1) != 0;
            // A synthetic Alt tap releases Windows' foreground lock when the
            // focused window belongs to another process.
            keybd_event(VK_MENU as u8, 0, 0, 0);
            keybd_event(VK_MENU as u8, 0, KEYEVENTF_KEYUP, 0);
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
            if attached {
                AttachThreadInput(me, fg_thread, 0);
            }
        }
    }

    struct ChildState {
        best: HWND,
        best_area: i64,
    }

    unsafe extern "system" fn enum_child(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam as *mut ChildState);
        if IsWindowVisible(hwnd) == 0 || class_name(hwnd) != "Chrome_RenderWidgetHostHWND" {
            return 1;
        }
        let area = window_area(hwnd);
        if state.best.is_null() || area > state.best_area {
            state.best = hwnd;
            state.best_area = area;
        }
        1
    }

    /// Posts F5 to the main Chromium renderer widget of the window.
    pub fn reload(window: DesktopWindow) -> bool {
        let mut state = ChildState {
            best: ptr::null_mut(),
            best_area: 0,
        };
        unsafe {
            EnumChildWindows(
                window.0,
                Some(enum_child),
                &mut state as *mut ChildState as LPARAM,
            );
        }
        let target = if state.best.is_null() {
            window.0
        } else {
            state.best
        };
        let vk = VK_F5 as u32;
        unsafe {
            let scan = MapVirtualKeyW(vk, MAPVK_VK_TO_VSC) as isize;
            let down = 1isize | ((scan & 0xff) << 16);
            let up = 1isize | ((scan & 0xff) << 16) | (1isize << 30) | (1isize << 31);
            let ok = PostMessageW(target, WM_KEYDOWN, vk as usize, down);
            thread::sleep(Duration::from_millis(60));
            PostMessageW(target, WM_KEYUP, vk as usize, up);
            ok != 0
        }
    }

    fn common_exe_paths() -> Vec<PathBuf> {
        let mut out = Vec::new();
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let programs = PathBuf::from(local).join("Programs");
            for dir in [
                "Comfy Desktop",
                "comfy-desktop",
                "ComfyUI Desktop",
                "ComfyUI-Desktop",
            ] {
                out.push(programs.join(dir).join("Comfy Desktop.exe"));
                out.push(programs.join(dir).join("ComfyUI Desktop.exe"));
            }
        }
        out
    }

    /// Re-launches the Desktop executable without arguments so its
    /// single-instance handler restores the existing window.
    pub fn launch(pid: Option<u32>) -> Option<DesktopWindow> {
        let exe = pid
            .and_then(process_image_path)
            .filter(|path| {
                path.file_name()
                    .map(|name| looks_like_desktop_name(&name.to_string_lossy()))
                    .unwrap_or(false)
            })
            .or_else(|| common_exe_paths().into_iter().find(|path| path.is_file()))?;
        Command::new(exe).spawn().ok()?;
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(window) = find(pid) {
                return Some(window);
            }
            if Instant::now() >= deadline {
                return None;
            }
            thread::sleep(Duration::from_millis(150));
        }
    }
}

/// macOS has no window handles, so Desktop is addressed through its process
/// id: `ps` finds/validates the app, `open` activates it (LaunchServices
/// delivers a reopen event that brings the ComfyUI window forward), and a
/// reload is the app's own Cmd+R (View > Reload) sent through System Events.
#[cfg(target_os = "macos")]
mod desktop_window {
    use super::looks_like_desktop_name;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::thread;
    use std::time::{Duration, Instant};

    #[derive(Clone, Copy)]
    pub struct DesktopWindow {
        pid: u32,
    }

    /// `ps -p <pid> -o comm=` returns the full executable path on macOS.
    fn process_image_path(pid: u32) -> Option<PathBuf> {
        let output = Command::new("/bin/ps")
            .args(["-p", &pid.to_string(), "-o", "comm="])
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&output.stdout);
        let path = text.trim();
        if path.is_empty() {
            None
        } else {
            Some(PathBuf::from(path))
        }
    }

    /// `/Applications/Comfy Desktop.app/Contents/MacOS/Comfy Desktop` ->
    /// `/Applications/Comfy Desktop.app`
    fn app_bundle(path: &Path) -> Option<PathBuf> {
        path.ancestors()
            .find(|ancestor| ancestor.extension().and_then(|ext| ext.to_str()) == Some("app"))
            .map(Path::to_path_buf)
    }

    pub fn is_desktop_process(pid: u32) -> bool {
        process_image_path(pid)
            .and_then(|path| {
                path.file_name()
                    .map(|name| looks_like_desktop_name(&name.to_string_lossy()))
            })
            .unwrap_or(false)
    }

    fn running_desktop_pid() -> Option<u32> {
        let output = Command::new("/bin/ps")
            .args(["-axo", "pid=,comm="])
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&output.stdout);
        for line in text.lines() {
            let line = line.trim();
            let Some((pid, comm)) = line.split_once(char::is_whitespace) else {
                continue;
            };
            let Ok(pid) = pid.trim().parse::<u32>() else {
                continue;
            };
            let comm = comm.trim();
            let name = Path::new(comm)
                .file_name()
                .map(|name| name.to_string_lossy())
                .unwrap_or_default();
            if looks_like_desktop_name(&name) && app_bundle(Path::new(comm)).is_some() {
                return Some(pid);
            }
        }
        None
    }

    pub fn find(pid: Option<u32>) -> Option<DesktopWindow> {
        match pid {
            Some(pid) if is_desktop_process(pid) => Some(DesktopWindow { pid }),
            Some(_) => None,
            None => running_desktop_pid().map(|pid| DesktopWindow { pid }),
        }
    }

    pub fn focus(window: DesktopWindow) {
        let bundle = process_image_path(window.pid).and_then(|path| app_bundle(&path));
        if let Some(bundle) = bundle {
            let _ = Command::new("/usr/bin/open").arg(bundle).status();
        } else {
            let _ = Command::new("/usr/bin/open")
                .args(["-a", "Comfy Desktop"])
                .status();
        }
    }

    fn common_app_bundles() -> Vec<PathBuf> {
        let mut roots = vec![PathBuf::from("/Applications")];
        if let Some(home) = std::env::var_os("HOME") {
            roots.push(PathBuf::from(home).join("Applications"));
        }
        let mut out = Vec::new();
        for root in roots {
            for name in [
                "Comfy Desktop.app",
                "ComfyUI Desktop.app",
                "ComfyUI.app",
                "comfy-desktop.app",
            ] {
                out.push(root.join(name));
            }
        }
        out
    }

    pub fn launch(pid: Option<u32>) -> Option<DesktopWindow> {
        if let Some(window) = find(pid) {
            return Some(window);
        }
        let bundle = pid
            .and_then(process_image_path)
            .filter(|path| {
                path.file_name()
                    .map(|name| looks_like_desktop_name(&name.to_string_lossy()))
                    .unwrap_or(false)
            })
            .and_then(|path| app_bundle(&path))
            .or_else(|| common_app_bundles().into_iter().find(|path| path.is_dir()))?;
        Command::new("/usr/bin/open").arg(bundle).status().ok()?;
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(window) = find(pid) {
                return Some(window);
            }
            if Instant::now() >= deadline {
                return None;
            }
            thread::sleep(Duration::from_millis(150));
        }
    }

    /// Activates the app and sends Cmd+R (View > Reload). System Events needs
    /// Accessibility permission; when it is missing osascript exits non-zero
    /// and the caller falls back to opening ComfyUI in the browser.
    pub fn reload(window: DesktopWindow) -> bool {
        focus(window);
        thread::sleep(Duration::from_millis(300));
        Command::new("/usr/bin/osascript")
            .args([
                "-e",
                r#"tell application "System Events" to keystroke "r" using command down"#,
            ])
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod desktop_window {
    #[derive(Clone, Copy)]
    pub struct DesktopWindow;

    pub fn is_desktop_process(pid: u32) -> bool {
        let _ = pid;
        #[cfg(target_os = "linux")]
        {
            return std::path::Path::new("/proc").join(pid.to_string()).exists();
        }
        #[cfg(not(target_os = "linux"))]
        {
            false
        }
    }

    pub fn find(_pid: Option<u32>) -> Option<DesktopWindow> {
        None
    }

    pub fn focus(_window: DesktopWindow) {}

    pub fn reload(_window: DesktopWindow) -> bool {
        false
    }

    pub fn launch(_pid: Option<u32>) -> Option<DesktopWindow> {
        None
    }
}

fn probe_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_millis(500))
        .timeout_read(std::time::Duration::from_millis(1500))
        .timeout_write(std::time::Duration::from_millis(1500))
        .build()
}

fn upload_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_millis(1500))
        .timeout_read(std::time::Duration::from_secs(8))
        .timeout_write(std::time::Duration::from_secs(8))
        .build()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ComfyFlavor {
    Portable,
    Desktop { pid: Option<u32> },
}

#[derive(Debug)]
struct RunningComfy {
    port: u16,
    flavor: ComfyFlavor,
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn desktop_state_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("APPDATA").map(|dir| PathBuf::from(dir).join("Comfy Desktop"))
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME").map(|home| {
            PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join("Comfy Desktop")
        })
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))
            .map(|dir| dir.join("Comfy Desktop"))
    }
}

/// Desktop writes one `comfy-procs/inst-*.json` record per running install,
/// including the listening port and the Electron main-process PID.
fn desktop_pid_for_port(port: u16) -> Option<u32> {
    let dir = desktop_state_dir()?.join("comfy-procs");
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let record_port = value.get("port").and_then(Value::as_u64);
        let pid = value.get("desktopPid").and_then(Value::as_u64);
        if record_port == Some(port as u64) {
            if let Some(pid) = pid.filter(|pid| *pid > 1).map(|pid| pid as u32) {
                if desktop_window::is_desktop_process(pid) {
                    return Some(pid);
                }
            }
        }
    }
    None
}

fn stats_says_desktop(stats: &Value) -> bool {
    let Some(system) = stats.get("system") else {
        return false;
    };
    if system
        .get("deploy_environment")
        .and_then(Value::as_str)
        .is_some_and(|env| env.to_lowercase().contains("desktop"))
    {
        return true;
    }
    system
        .get("argv")
        .and_then(Value::as_array)
        .is_some_and(|argv| {
            argv.iter().filter_map(Value::as_str).any(|arg| {
                let lower = arg.to_lowercase();
                lower.contains("comfy desktop")
                    || lower.contains("instance-model-paths")
                    || lower.contains("local-desktop")
            })
        })
}

/// First ComfyUI port that answers `/system_stats` with 200, classified as
/// Portable (browser) or Desktop (embedded window).
fn find_comfy(agent: &ureq::Agent) -> Option<RunningComfy> {
    for port in COMFY_PORTS {
        let url = format!("http://127.0.0.1:{port}/system_stats");
        let Some(stats) = get_json(agent, &url) else {
            continue;
        };
        let pid = desktop_pid_for_port(port);
        let flavor = if stats_says_desktop(&stats) || pid.is_some() {
            ComfyFlavor::Desktop { pid }
        } else {
            ComfyFlavor::Portable
        };
        return Some(RunningComfy { port, flavor });
    }
    None
}

/// Slugs safe inside one ComfyUI userdata path segment and one URL query
/// value: ASCII alphanumerics, `-`, `_`; everything else collapses to `-`.
fn workflow_slug(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let slug: String = out.trim_matches('-').chars().take(64).collect();
    if slug.is_empty() {
        "workflow".to_string()
    } else {
        slug
    }
}

/// Application/x-www-form-urlencoded-style escaping for one path segment or
/// query value (slashes are escaped too).
fn encode_uri_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Matches the frontend's `isApiJson`: a non-empty map whose values are all
/// nodes with a string `class_type` and an object `inputs`.
fn is_api_workflow(value: &Value) -> bool {
    let Some(nodes) = value.as_object() else {
        return false;
    };
    !nodes.is_empty()
        && nodes.values().all(|node| {
            let Some(node) = node.as_object() else {
                return false;
            };
            node.get("class_type").and_then(Value::as_str).is_some()
                && node.get("inputs").and_then(Value::as_object).is_some()
        })
}

fn get_json(agent: &ureq::Agent, url: &str) -> Option<Value> {
    let resp = agent.get(url).call().ok()?;
    if resp.status() != 200 {
        return None;
    }
    serde_json::from_str(&resp.into_string().ok()?).ok()
}

fn fetch_extensions(agent: &ureq::Agent, port: u16) -> Vec<String> {
    get_json(agent, &format!("http://127.0.0.1:{port}/extensions"))
        .and_then(|v| {
            v.as_array().map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_string))
                    .collect()
            })
        })
        .unwrap_or_default()
}

fn web_root_from_logs(agent: &ureq::Agent, port: u16) -> Option<PathBuf> {
    let logs = get_json(agent, &format!("http://127.0.0.1:{port}/internal/logs"))?;
    let logs = logs.as_str()?;
    for line in logs.lines() {
        let Some((_, rest)) = line.split_once("web root:") else {
            continue;
        };
        // Strip any ANSI reset/colour tail emitted by the logger.
        let path = rest.split('\x1b').next().unwrap_or(rest).trim();
        if path.is_empty() {
            continue;
        }
        let candidate = PathBuf::from(path);
        if candidate.join("index.html").is_file() {
            return Some(candidate);
        }
    }
    None
}

fn add_site_packages_candidates(root: &Path, out: &mut Vec<PathBuf>) {
    let pkg = |site_packages: PathBuf| {
        site_packages
            .join("comfyui_frontend_package")
            .join("static")
    };
    out.push(pkg(root.join("Lib").join("site-packages")));
    out.push(pkg(root.join("lib").join("site-packages")));

    let lib = root.join("lib");
    if let Ok(entries) = std::fs::read_dir(&lib) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name.to_string_lossy().starts_with("python") {
                out.push(pkg(entry.path().join("site-packages")));
            }
        }
    }
}

struct ComfyPaths {
    web_roots: Vec<PathBuf>,
    custom_nodes: Vec<PathBuf>,
}

fn comfy_paths(agent: &ureq::Agent, port: u16) -> ComfyPaths {
    let mut web_roots = Vec::new();
    if let Some(root) = web_root_from_logs(agent, port) {
        web_roots.push(root);
    }

    let mut custom_nodes = Vec::new();
    if let Some(paths) = get_json(
        agent,
        &format!("http://127.0.0.1:{port}/internal/folder_paths"),
    ) {
        if let Some(items) = paths.get("custom_nodes").and_then(Value::as_array) {
            for item in items {
                let Some(path) = item.as_str() else {
                    continue;
                };
                let custom = PathBuf::from(path);
                let Some(base) = custom.parent() else {
                    continue;
                };
                custom_nodes.push(custom.clone());

                let mut roots: Vec<PathBuf> = Vec::new();
                if let Some(parent) = base.parent() {
                    for name in [
                        "python_embeded",
                        "python_embedded",
                        "python",
                        "venv",
                        ".venv",
                        "env",
                        ".env",
                    ] {
                        roots.push(parent.join(name));
                    }
                    roots.push(parent.to_path_buf());
                }
                for name in ["venv", ".venv", "env", ".env"] {
                    roots.push(base.join(name));
                }
                roots.push(base.to_path_buf());

                for root in roots {
                    add_site_packages_candidates(&root, &mut web_roots);
                }
            }
        }
    }

    let mut seen = std::collections::HashSet::new();
    web_roots.retain(|path| seen.insert(path.clone()));
    let mut seen = std::collections::HashSet::new();
    custom_nodes.retain(|path| seen.insert(path.clone()));
    ComfyPaths {
        web_roots,
        custom_nodes,
    }
}

/// Returns `(path, changed)` where `changed` is true when the extension was
/// created or its contents were updated (meaning an already-open Desktop page
/// cannot already be running this copy).
fn write_extension_file(dir: &Path) -> Option<(PathBuf, bool)> {
    let file = dir.join(EXTENSION_FILE);
    let changed = std::fs::read(&file)
        .map(|existing| existing != EXTENSION_JS.as_bytes())
        .unwrap_or(true);
    if changed {
        std::fs::write(&file, EXTENSION_JS).ok()?;
    }
    Some((file, changed))
}

/// Installs/updates the loader extension where the running ComfyUI frontend
/// will pick it up on its next page load, and verifies `/extensions` lists it.
/// Returns true when the installed file changed (including first install).
/// The frontend's own `extensions/` folder is preferred; an already-served
/// custom node `web/` folder is only a fallback when the frontend package path
/// cannot be located.
fn ensure_extension(agent: &ureq::Agent, port: u16) -> Result<bool, String> {
    let paths = comfy_paths(agent, port);

    for root in &paths.web_roots {
        if !root.join("index.html").is_file() {
            continue;
        }
        let ext_dir = root.join("extensions");
        if !ext_dir.is_dir() && std::fs::create_dir_all(&ext_dir).is_err() {
            continue;
        }
        let Some((file, changed)) = write_extension_file(&ext_dir) else {
            continue;
        };
        let listed = fetch_extensions(agent, port)
            .iter()
            .any(|path| path == "/extensions/promptshelf.js");
        if listed {
            return Ok(changed);
        }
        let _ = std::fs::remove_file(file);
    }

    for custom_nodes in &paths.custom_nodes {
        let Ok(entries) = std::fs::read_dir(custom_nodes) else {
            continue;
        };
        let mut dirs: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path().join("web"))
            .filter(|web| web.is_dir())
            .collect();
        dirs.sort();

        for web in dirs {
            let node_name = web
                .parent()
                .and_then(|dir| dir.file_name())
                .and_then(|name| name.to_str())
                .unwrap_or("");
            let before = fetch_extensions(agent, port);
            let Some((file, changed)) = write_extension_file(&web) else {
                continue;
            };
            let after = fetch_extensions(agent, port);
            let expected = format!("/extensions/{node_name}/{EXTENSION_FILE}");
            let listed = after.iter().any(|path| path == &expected)
                || after
                    .iter()
                    .any(|path| path.ends_with("/promptshelf.js") && !before.contains(path));
            if listed {
                return Ok(changed);
            }
            let _ = std::fs::remove_file(file);
        }
    }

    Err("COMFYUI_EXTENSION_UNAVAILABLE".to_string())
}

fn userdata_url(port: u16, relative_path: &str) -> String {
    format!(
        "http://127.0.0.1:{port}/api/userdata/{}",
        encode_uri_component(relative_path)
    )
}

fn read_userdata_json(agent: &ureq::Agent, port: u16, relative_path: &str) -> Option<Value> {
    let url = format!("{}?t={}", userdata_url(port, relative_path), now_millis());
    get_json(agent, &url)
}

fn delete_userdata(agent: &ureq::Agent, port: u16, relative_path: &str) -> bool {
    agent
        .delete(&userdata_url(port, relative_path))
        .call()
        .map(|resp| matches!(resp.status(), 200 | 204))
        .unwrap_or(false)
}

fn upload_userdata(
    agent: &ureq::Agent,
    port: u16,
    relative_path: &str,
    body: &str,
) -> Result<(), String> {
    let url = format!("{}?overwrite=true", userdata_url(port, relative_path));
    let resp = agent
        .post(&url)
        .set("Content-Type", "application/json")
        .send_string(body)
        .map_err(|_| "COMFYUI_UPLOAD_FAILED".to_string())?;
    if resp.status() != 200 {
        return Err("COMFYUI_UPLOAD_FAILED".to_string());
    }
    Ok(())
}

fn extension_is_ready(agent: &ureq::Agent, port: u16) -> bool {
    read_userdata_json(agent, port, READY_FILE)
        .and_then(|value| value.get("version").and_then(Value::as_u64))
        == Some(EXTENSION_VERSION as u64)
}

fn wait_for_desktop_ack(agent: &ureq::Agent, port: u16, request_id: &str) -> Result<(), String> {
    let started = Instant::now();
    loop {
        if let Some(ack) = read_userdata_json(agent, port, ACK_FILE) {
            if ack.get("id").and_then(Value::as_str) == Some(request_id) {
                match ack.get("status").and_then(Value::as_str) {
                    Some("done") => return Ok(()),
                    Some("error") => {
                        let message = ack
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("workflow failed to load");
                        return Err(format!("COMFYUI_OPEN_FAILED: {message}"));
                    }
                    _ => {}
                }
            }
        }
        if started.elapsed() >= DESKTOP_ACK_TIMEOUT {
            return Err("COMFYUI_OPEN_TIMEOUT".to_string());
        }
        std::thread::sleep(Duration::from_millis(150));
    }
}

/// Sends a one-shot request to the extension running in ComfyUI Desktop.
/// The extension claims it by deleting `request.json`, loads the workflow and
/// writes the final status to `ack.json`.
fn open_in_desktop(
    agent: &ureq::Agent,
    port: u16,
    desktop_pid: Option<u32>,
    extension_changed: bool,
    userdata_path: &str,
    display_name: &str,
    workflow_path: Option<&str>,
) -> Result<(), String> {
    let request_id = uuid::Uuid::new_v4().to_string();
    let request = json!({
        "id": request_id,
        "file": userdata_path,
        "name": display_name,
        "workflowPath": workflow_path.unwrap_or(""),
        "expiresAt": now_millis().saturating_add(DESKTOP_REQUEST_TTL_MS),
    });
    let body = serde_json::to_string(&request).map_err(|_| "COMFYUI_OPEN_FAILED".to_string())?;
    // A freshly installed/changed extension cannot be running in an already
    // open page, even if an older ready marker exists.
    let extension_ready = !extension_changed && extension_is_ready(agent, port);

    upload_userdata(agent, port, REQUEST_FILE, &body)
        .map_err(|_| "COMFYUI_OPEN_FAILED".to_string())?;

    let mut window = desktop_window::find(desktop_pid);
    if window.is_none() {
        window = desktop_window::launch(desktop_pid);
    }
    if let Some(window) = window {
        desktop_window::focus(window);
    }

    if !extension_ready {
        let Some(window) = window else {
            let _ = delete_userdata(agent, port, REQUEST_FILE);
            return Err("COMFYUI_DESKTOP_WINDOW_UNAVAILABLE".to_string());
        };
        desktop_window::focus(window);
        std::thread::sleep(Duration::from_millis(120));
        if !desktop_window::reload(window) {
            let _ = delete_userdata(agent, port, REQUEST_FILE);
            return Err("COMFYUI_DESKTOP_RELOAD_FAILED".to_string());
        }
    }

    let result = wait_for_desktop_ack(agent, port, &request_id);
    if result.is_err() {
        let _ = delete_userdata(agent, port, REQUEST_FILE);
    }
    let _ = delete_userdata(agent, port, ACK_FILE);
    result
}

/// Reads the card's saved workflow JSON, uploads it to ComfyUI's userdata
/// folder and either opens it inside ComfyUI Desktop or returns the local URL
/// that asks our extension to open it in a browser.
fn open_in_comfy_blocking(dir: &Path, card_id: &str) -> Result<Option<String>, String> {
    let conn = crate::store::open(dir)?;
    let summary: Option<String> = conn
        .query_row(
            "SELECT workflow_summary FROM cards WHERE id = ?1",
            rusqlite::params![card_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(es)?;
    let summary = summary.ok_or_else(|| "CARD_NOT_FOUND".to_string())?;
    let info: WorkflowInfo =
        serde_json::from_str(&summary).map_err(|_| "CIVITAI_NO_WORKFLOW".to_string())?;
    let saved = info
        .saved_file
        .filter(|p| !p.trim().is_empty())
        .ok_or_else(|| "WORKFLOW_NOT_SAVED".to_string())?;
    let body = std::fs::read_to_string(&saved).map_err(|_| "WORKFLOW_FILE_MISSING".to_string())?;
    let parsed: Value = serde_json::from_str(&body).map_err(|_| "WORKFLOW_INVALID".to_string())?;
    let api_format = is_api_workflow(&parsed);

    let probe = probe_agent();
    let running = find_comfy(&probe).ok_or_else(|| "COMFYUI_NOT_RUNNING".to_string())?;
    let port = running.port;
    let agent = upload_agent();
    let extension_changed = ensure_extension(&agent, port)?;

    let stem = Path::new(&saved)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("workflow");
    let slug = workflow_slug(stem);
    let display_name = {
        let trimmed = stem.trim();
        if trimmed.is_empty() {
            slug.clone()
        } else {
            trimmed.chars().take(80).collect()
        }
    };

    // UI-format graphs can be opened as a regular saved workflow from the
    // Workflows tab. API-format graphs are stored outside `workflows/` so the
    // sidebar does not list a file it cannot load; the extension hands them to
    // `loadApiJson` instead.
    let (userdata_path, workflow_path) = if api_format {
        (format!("promptshelf/{slug}.json"), None)
    } else {
        let folder = format!("PromptShelf-{slug}");
        let filename = format!("{slug}.json");
        (
            format!("workflows/{folder}/{filename}"),
            Some(format!("{folder}/{filename}")),
        )
    };
    upload_userdata(&agent, port, &userdata_path, &body)?;

    let browser_url = || {
        let mut query = vec![
            format!("promptshelf={}", encode_uri_component(&userdata_path)),
            format!("promptshelf_name={}", encode_uri_component(&display_name)),
        ];
        if let Some(path) = &workflow_path {
            query.push(format!(
                "promptshelf_workflow={}",
                encode_uri_component(path)
            ));
        }
        format!("http://127.0.0.1:{port}/?{}", query.join("&"))
    };

    match running.flavor {
        ComfyFlavor::Desktop { pid } => {
            let result = open_in_desktop(
                &agent,
                port,
                pid,
                extension_changed,
                &userdata_path,
                &display_name,
                workflow_path.as_deref(),
            );
            match result {
                Ok(()) => Ok(None),
                // The Desktop window could not be reloaded to pick up the
                // loader extension (e.g. macOS without Automation /
                // Accessibility permission). A fresh browser tab loads the
                // already installed extension, so open the workflow there.
                Err(err)
                    if err == "COMFYUI_DESKTOP_RELOAD_FAILED"
                        || err == "COMFYUI_DESKTOP_WINDOW_UNAVAILABLE" =>
                {
                    Ok(Some(browser_url()))
                }
                Err(err) => Err(err),
            }
        }
        ComfyFlavor::Portable => Ok(Some(browser_url())),
    }
}

/// Pushes the card's saved workflow into the running ComfyUI: ComfyUI Desktop
/// gets it in its own window, Portable ComfyUI opens in the default browser.
#[tauri::command]
pub async fn comfyui_open_workflow(
    state: tauri::State<'_, crate::AppState>,
    id: String,
) -> Result<(), String> {
    let dir = state.dir.clone();
    let handle = tauri::async_runtime::spawn_blocking(move || open_in_comfy_blocking(&dir, &id));
    let url = match handle.await {
        Ok(res) => res?,
        Err(e) => return Err(format!("COMFYUI_NETWORK: {e}")),
    };
    match url {
        Some(url) => tauri_plugin_opener::open_url(&url, None::<&str>).map_err(es),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn slug_is_safe_for_paths_and_query() {
        assert_eq!(workflow_slug("workflow-12345"), "workflow-12345");
        assert_eq!(workflow_slug("my workflow (2)"), "my-workflow-2");
        assert_eq!(workflow_slug("  ...  "), "workflow");
        assert_eq!(workflow_slug("a,b/c\\d"), "a-b-c-d");
        assert!(workflow_slug(&"x".repeat(200)).len() <= 64);
    }

    #[test]
    fn uri_component_escapes_path_and_query_chars() {
        assert_eq!(
            encode_uri_component("promptshelf/my workflow.json"),
            "promptshelf%2Fmy%20workflow.json"
        );
        assert_eq!(encode_uri_component("a+b&c=d"), "a%2Bb%26c%3Dd");
    }

    #[test]
    fn detects_api_workflow_format() {
        let api = json!({
            "3": { "class_type": "KSampler", "inputs": { "steps": 12 } },
            "4": { "class_type": "UNETLoader", "inputs": { "unet_name": "x" } }
        });
        assert!(is_api_workflow(&api));

        let ui = json!({ "nodes": [], "links": [], "version": 0.4 });
        assert!(!is_api_workflow(&ui));
        assert!(!is_api_workflow(&json!({})));
        assert!(!is_api_workflow(&json!({ "3": { "inputs": {} } })));
        assert!(!is_api_workflow(&json!([1, 2, 3])));
    }

    #[test]
    fn extension_script_targets_promptshelf_query() {
        assert!(EXTENSION_JS.contains("promptshelf"));
        assert!(EXTENSION_JS.contains("loadApiJson"));
    }

    #[test]
    fn extension_script_version_matches_rust() {
        assert!(EXTENSION_JS.contains(&format!("const EXTENSION_VERSION = {EXTENSION_VERSION};")));
    }

    #[test]
    fn detects_desktop_from_system_stats() {
        let desktop = json!({
            "system": {
                "deploy_environment": "local-desktop2-standalone",
                "argv": ["ComfyUI\\main.py", "--enable-manager"]
            }
        });
        assert!(stats_says_desktop(&desktop));

        let legacy = json!({
            "system": {
                "argv": [
                    "main.py",
                    "--extra-model-paths-config",
                    "C:\\Users\\me\\AppData\\Roaming\\Comfy Desktop\\instance-model-paths\\inst-1.yaml"
                ]
            }
        });
        assert!(stats_says_desktop(&legacy));

        let portable = json!({
            "system": {
                "deploy_environment": "local",
                "argv": ["ComfyUI\\main.py", "--port", "8188"]
            }
        });
        assert!(!stats_says_desktop(&portable));
        assert!(!stats_says_desktop(&json!({})));
    }
}
