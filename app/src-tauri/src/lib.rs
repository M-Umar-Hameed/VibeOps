use std::fs::{File, OpenOptions};
use std::io::Write;
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::path::BaseDirectory;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::Manager;
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_window_state::StateFlags;

struct Sidecar(Mutex<Option<Child>>);

/// Set before the exit handler takes the child: from then on no server is started.
static EXITING: AtomicBool = AtomicBool::new(false);

/// Set by `restart`: the exit handler starts the program again when its server has ended.
static RESTART: AtomicBool = AtomicBool::new(false);

/// Same as DEFAULT_PORT in src/runtime/port.ts.
const DEFAULT_PORT: &str = "41787";

/// How long app exit waits for the sidecar to export, close the database and exit
/// before the hard kill. Must stay above the sum of the deadlines in
/// src/api/shutdown.ts (server close 5s + pre-close export 20s + db close 5s = 30s).
const SIDECAR_EXIT_WAIT: Duration = Duration::from_secs(40);

fn port_in_use(port: u16) -> bool {
    TcpStream::connect_timeout(&format!("127.0.0.1:{port}").parse().unwrap(), Duration::from_millis(300)).is_ok()
}

pub const SIDECAR_LOG_CAP: u64 = 10 * 1024 * 1024;

/// Same rule as src/runtime/home.ts: VIBEOPS_HOME, else the OS home dir.
pub fn sidecar_log_path(vibeops_home: Option<std::ffi::OsString>, home: PathBuf) -> PathBuf {
    vibeops_home.map(PathBuf::from).unwrap_or(home)
        .join(".vibeops").join("logs").join("sidecar.log")
}

/// Creates the logs dir, rotates to sidecar.log.1 (replacing it) when over `cap`,
/// and opens the log for append.
pub fn open_sidecar_log(path: &Path, cap: u64) -> std::io::Result<File> {
    if let Some(dir) = path.parent() { std::fs::create_dir_all(dir)?; }
    if std::fs::metadata(path).map(|m| m.len() > cap).unwrap_or(false) {
        let rotated = path.with_extension("log.1");
        let _ = std::fs::remove_file(&rotated);
        std::fs::rename(path, &rotated)?;
    }
    OpenOptions::new().create(true).append(true).open(path)
}

pub fn log_line(path: &Path, msg: &str) {
    if let Some(dir) = path.parent() { let _ = std::fs::create_dir_all(dir); }
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "[unix {ts}] {msg}");
    }
}

fn app_sidecar_log_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    let home = app.path().home_dir().ok()?;
    Some(sidecar_log_path(std::env::var_os("VIBEOPS_HOME"), home))
}

#[derive(Debug, PartialEq)]
pub enum AfterExit { Restart, Stay, GiveUp }

/// Exit codes of src/api/shutdown.ts: "Restart server", and a requested stop that could not close the database.
const EXIT_RESTART: i32 = 75;
const EXIT_UNCLEAN_STOP: i32 = 76;

/// Longer after a restart: after a crash of the window the old server holds the database for up to 30s.
pub fn watch_delay(recent: usize) -> Duration {
    Duration::from_secs(if recent == 0 { 2 } else { 15 })
}

/// The server process has ended while the window program goes on. `recent`: restarts in the last ten minutes.
pub fn after_exit(code: Option<i32>, recent: usize) -> AfterExit {
    match code {
        Some(0) => AfterExit::Stay,           // it was asked to stop: updater or installation script
        Some(0x4001_0004) => AfterExit::Stay, // Windows shuts down
        Some(EXIT_UNCLEAN_STOP) => AfterExit::Stay,
        Some(EXIT_RESTART) => AfterExit::Restart,
        _ if recent >= 3 => AfterExit::GiveUp,
        _ => AfterExit::Restart,
    }
}

/// Windows ends the programs of a session in the order of their level, high first, and waits for each. The server has the
/// default 0x280: with a higher one this program closes it before Windows ends it.
#[cfg(windows)]
fn end_before_the_server() {
    #[link(name = "kernel32")]
    extern "system" {
        fn SetProcessShutdownParameters(level: u32, flags: u32) -> i32;
    }
    unsafe { SetProcessShutdownParameters(0x3ff, 0) };
}

#[derive(Debug, PartialEq)]
pub enum EmptySlot { Stop, Wait, Start }

/// No server of our own: the port may belong to an old one that is still closing its database.
pub fn empty_slot(exiting: bool, port_busy: bool) -> EmptySlot {
    if exiting { EmptySlot::Stop } else if port_busy { EmptySlot::Wait } else { EmptySlot::Start }
}

/// The file the hidden watchdog task looks for (windows/keepalive-setup.ps1).
#[cfg(windows)]
fn stopped_by_user_path() -> Option<PathBuf> {
    Some(PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("VibeOps").join("stopped-by-user"))
}

fn mark(path: &Path) -> std::io::Result<()> {
    if let Some(dir) = path.parent() { std::fs::create_dir_all(dir)?; }
    File::create(path).map(drop)
}

/// The file remembers that it was done.
fn once(done: &Path, action: impl FnOnce() -> bool) {
    if !done.exists() && action() { let _ = mark(done); }
}

fn server_port() -> (String, u16) {
    let port = std::env::var("PORT").unwrap_or_else(|_| DEFAULT_PORT.to_string());
    let number = port.parse().unwrap_or_else(|_| DEFAULT_PORT.parse().unwrap());
    (port, number)
}

fn start_sidecar(app: &tauri::AppHandle) -> Option<Child> {
    let (port, number) = server_port();
    if port_in_use(number) {
        return None; // dev server / other instance already serving
    }
    let resources = app.path().resolve("resources", BaseDirectory::Resource).ok()?;
    // macOS fell into the linux-x64 branch, so a mac bundle looked for a Linux
    // binary and always took the "sidecar resources missing" path. Runners are
    // Apple Silicon; an Intel bundle would need darwin-x64 fetched and matched
    // here too.
    let node = if cfg!(windows) {
        resources.join("node").join("win-x64").join("vibeops-server.exe")
    } else if cfg!(target_os = "macos") {
        resources.join("node").join("darwin-arm64").join("vibeops-server")
    } else {
        resources.join("node").join("linux-x64").join("vibeops-server")
    };
    let server = resources.join("server").join("server.mjs");
    let migrations = resources.join("server").join("drizzle");
    if !node.exists() || !server.exists() {
        eprintln!("sidecar resources missing; app will use Settings fallback");
        return None;
    }
    let log_path = app_sidecar_log_path(app);
    let log_file = log_path.as_deref().and_then(|p| match open_sidecar_log(p, SIDECAR_LOG_CAP) {
        Ok(f) => Some(f),
        Err(e) => { eprintln!("sidecar log open failed: {e}"); None }
    });
    let mut cmd = Command::new(&node);
    // V8 sizes its default old-space from total RAM, which on a 16 GB box is
    // multiple GB of headroom the sidecar never needs - and headroom it will
    // happily commit under load. Cap it; PGlite's WASM heap and the ONNX
    // runtime live outside this budget, so it only bounds JS objects.
    // Raise VIBEOPS_NODE_MAX_OLD_SPACE if a large ingest ever needs more.
    let max_old_space =
        std::env::var("VIBEOPS_NODE_MAX_OLD_SPACE").unwrap_or_else(|_| "1024".to_string());
    cmd.arg(format!("--max-old-space-size={max_old_space}"))
        .arg(&server)
        .stdin(Stdio::piped())
        .env_remove("DATABASE_URL")
        .env("PORT", &port)
        .env("VIBEOPS_MIGRATIONS_DIR", &migrations);
    match log_file.as_ref().map(|f| (f.try_clone(), f.try_clone())) {
        Some((Ok(out), Ok(err))) => { cmd.stdout(out).stderr(err); }
        _ => { cmd.stdout(Stdio::null()).stderr(Stdio::null()); }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    if let Some(p) = &log_path { log_line(p, &format!("sidecar start: {} {}", node.display(), server.display())); }
    match cmd.spawn() {
        Ok(child) => Some(child),
        Err(e) => {
            if let Some(p) = &log_path { log_line(p, &format!("sidecar spawn failed: {e}")); }
            eprintln!("sidecar spawn failed: {e}");
            None
        }
    }
}

fn watch_sidecar(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut restarts: Vec<Instant> = Vec::new();
        let mut waiting = false;
        loop {
            std::thread::sleep(if waiting { Duration::from_secs(15) } else { watch_delay(restarts.len()) });
            let state = app.state::<Sidecar>();
            let mut slot = state.0.lock().unwrap();
            // Empty: the exit handler took the child, or the port was taken.
            let Some(child) = slot.as_mut() else {
                let port = server_port().1;
                match empty_slot(EXITING.load(Ordering::SeqCst), port_in_use(port)) {
                    EmptySlot::Stop => return,
                    EmptySlot::Wait => waiting = true,
                    EmptySlot::Start => {
                        waiting = false;
                        if let Some(p) = app_sidecar_log_path(&app) { log_line(&p, "port is free now, starting the server"); }
                        *slot = start_sidecar(&app);
                        // A free port and still no server: resources missing or the spawn failed.
                        if slot.is_none() && !port_in_use(port) { return }
                    }
                }
                continue;
            };
            let Ok(Some(status)) = child.try_wait() else { continue };
            restarts.retain(|t| t.elapsed() < Duration::from_secs(600));
            let next = after_exit(status.code(), restarts.len());
            let log_path = app_sidecar_log_path(&app);
            let log = |msg: String| if let Some(p) = &log_path { log_line(p, &msg) };
            match next {
                AfterExit::Restart => {
                    log(format!("server ended ({status}), starting it again"));
                    *slot = start_sidecar(&app);
                    if slot.is_none() {
                        log("server not started again".to_string());
                    }
                    if status.code() != Some(EXIT_RESTART) {
                        restarts.push(Instant::now());
                    }
                }
                AfterExit::Stay => {
                    log(format!("server ended ({status})"));
                    return;
                }
                AfterExit::GiveUp => {
                    log(format!("server ended ({status}) for the fourth time in ten minutes, not started again"));
                    drop(slot);
                    let details = log_path.as_ref().map(|p| p.display().to_string()).unwrap_or_default();
                    app.dialog()
                        .message(format!("The VibeOps server stopped four times in ten minutes and was not started again. Quit VibeOps in the tray and start it again. Details: {details}"))
                        .title("VibeOps")
                        .show(|_| {});
                    return;
                }
            }
        }
    });
}

/// The page has stopped the server for an update (app/src/lib/updater.ts).
#[tauri::command]
fn restart(app: tauri::AppHandle) {
    RESTART.store(true, Ordering::SeqCst);
    app.exit(0);
}

/// Not Tauri's own restart: when a program ends that macOS started at the sign-in, macOS ends its whole process group, and
/// the new one would be in it.
fn start_again(app: &tauri::AppHandle) -> std::io::Result<Child> {
    let mut cmd = Command::new(tauri::process::current_binary(&app.env())?);
    cmd.args(std::env::args_os().skip(1));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // The autostart or the watchdog, not a person.
            if args.iter().any(|a| a == "--minimized") { return; }
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init()) // the WebView refuses notifications of a page; this one takes the place of window.Notification
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        // VISIBLE is excluded deliberately: close-to-tray hides the window, and
        // persisting that would restore a hidden window on the next launch.
        .plugin(tauri_plugin_window_state::Builder::new()
            .with_state_flags(StateFlags::all() & !StateFlags::VISIBLE)
            .build())
        .manage(Sidecar(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![restart])
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "Show VibeOps", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit VibeOps", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&show_item, &quit_item])?;
            // Stable id: without it Tauri assigns a new tray id every launch, so Windows
            // persists a fresh NotifyIconSettings entry each run and stacks duplicate
            // tray icons that survive reboots.
            let mut tray = TrayIconBuilder::with_id("vibeops-tray").tooltip("VibeOps");
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        let app = tray.app_handle();
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                })
                .build(app)?;

            if let Some(window) = app.get_webview_window("main") {
                let win = window.clone();
                window.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = win.hide();
                    }
                });
                if !std::env::args().any(|a| a == "--minimized") {
                    let _ = window.show();
                }
            }

            // Once, at the first start: whoever switches it off in the startup settings of the system keeps it off.
            if let Ok(dir) = app.path().app_config_dir() {
                once(&dir.join("autostart-set"), || app.autolaunch().enable().is_ok());
            }

            #[cfg(windows)]
            end_before_the_server();
            #[cfg(windows)]
            if let Some(p) = stopped_by_user_path() { let _ = std::fs::remove_file(p); }
            let child = start_sidecar(app.handle());
            *app.state::<Sidecar>().0.lock().unwrap() = child;
            watch_sidecar(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }) {
                if let Some(w) = app.get_webview_window("main") { let _ = w.hide(); }
                EXITING.store(true, Ordering::SeqCst);
                // Quit, or Windows ends the session: the watchdog starts the app again only after a crash. At the next
                // sign-in that is up to the autostart, which a person can switch off.
                #[cfg(windows)]
                if let Some(Err(e)) = stopped_by_user_path().map(|p| mark(&p)) {
                    if let Some(p) = app_sidecar_log_path(app) { log_line(&p, &format!("stopped-by-user not written: {e}")); }
                }
                if let Some(mut child) = app.state::<Sidecar>().0.lock().unwrap().take() {
                    // Drop the sidecar's stdin: EOF tells Node to export, close the
                    // embedded database and exit cleanly. Wait up to SIDECAR_EXIT_WAIT,
                    // then hard-kill only as a last resort.
                    let mut stdin = child.stdin.take();
                    // Quitting sends ExitRequested first. Exit alone: Windows ends the session.
                    if let (tauri::RunEvent::Exit, Some(s)) = (&event, stdin.as_mut()) {
                        let _ = s.write_all(b"session end");
                    }
                    drop(stdin);
                    let deadline = Instant::now() + SIDECAR_EXIT_WAIT;
                    let mut status = None;
                    while Instant::now() < deadline {
                        match child.try_wait() {
                            Ok(Some(s)) => { status = Some(s); break; }
                            _ => std::thread::sleep(Duration::from_millis(100)),
                        }
                    }
                    let line = match status {
                        Some(s) => format!("sidecar exited: {s}"),
                        None => {
                            let _ = child.kill();
                            match child.wait() {
                                Ok(s) => format!("sidecar hard-killed after {}s wait: {s}", SIDECAR_EXIT_WAIT.as_secs()),
                                Err(e) => format!("sidecar hard-killed after {}s wait; wait failed: {e}", SIDECAR_EXIT_WAIT.as_secs()),
                            }
                        }
                    };
                    if let Some(p) = app_sidecar_log_path(app) { log_line(&p, &line); }
                }
                if matches!(event, tauri::RunEvent::Exit) && RESTART.load(Ordering::SeqCst) {
                    if let (Err(e), Some(p)) = (start_again(app), app_sidecar_log_path(app)) { log_line(&p, &format!("not started again: {e}")); }
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("vibeops-sidecar-log-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn what_follows_the_end_of_the_server() {
        assert_eq!(after_exit(Some(0), 0), AfterExit::Stay);
        assert_eq!(after_exit(Some(0x4001_0004), 0), AfterExit::Stay);
        assert_eq!(after_exit(Some(1), 0), AfterExit::Restart);
        assert_eq!(after_exit(Some(1), 2), AfterExit::Restart);
        assert_eq!(after_exit(Some(1), 3), AfterExit::GiveUp);
        assert_eq!(after_exit(None, 0), AfterExit::Restart);
        assert_eq!(after_exit(Some(EXIT_RESTART), 3), AfterExit::Restart);
        assert_eq!(after_exit(Some(EXIT_UNCLEAN_STOP), 0), AfterExit::Stay);
        // The tries must outlast the 30s an old server can hold the database (src/api/shutdown.ts).
        assert!(watch_delay(0) + watch_delay(1) + watch_delay(2) > Duration::from_secs(30));
    }

    #[test]
    fn an_empty_slot_waits_for_a_free_port() {
        assert_eq!(empty_slot(false, true), EmptySlot::Wait);
        assert_eq!(empty_slot(false, false), EmptySlot::Start);
        assert_eq!(empty_slot(true, false), EmptySlot::Stop);
        assert_eq!(empty_slot(true, true), EmptySlot::Stop);
    }

    #[cfg(windows)]
    #[test]
    fn quit_leaves_a_marker_for_the_watchdog() {
        let d = tmp("quit");
        let p = d.join("VibeOps").join("stopped-by-user");
        mark(&p).unwrap();
        assert!(p.exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn what_was_done_once_is_not_done_again() {
        let d = tmp("once");
        let done = d.join("autostart-set");
        let mut times = 0;
        once(&done, || { times += 1; false }); // it failed, so the next start tries again
        once(&done, || { times += 1; true });
        once(&done, || { times += 1; true });
        assert_eq!(times, 2);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[cfg(windows)]
    #[test]
    fn windows_ends_this_program_before_the_server() {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetProcessShutdownParameters(level: *mut u32, flags: *mut u32) -> i32;
        }
        end_before_the_server();
        let (mut level, mut flags) = (0, 0);
        assert_ne!(unsafe { GetProcessShutdownParameters(&mut level, &mut flags) }, 0);
        assert!(level > 0x280);
    }

    #[test]
    fn path_uses_vibeops_home_when_set() {
        let p = sidecar_log_path(Some("/vh".into()), PathBuf::from("/home/u"));
        assert_eq!(p, PathBuf::from("/vh").join(".vibeops").join("logs").join("sidecar.log"));
    }

    #[test]
    fn path_falls_back_to_home() {
        let p = sidecar_log_path(None, PathBuf::from("/home/u"));
        assert_eq!(p, PathBuf::from("/home/u").join(".vibeops").join("logs").join("sidecar.log"));
    }

    #[test]
    fn creates_dir_and_appends_under_cap() {
        let d = tmp("under");
        let p = d.join("logs").join("sidecar.log");
        drop(open_sidecar_log(&p, 100).unwrap());
        log_line(&p, "a");
        drop(open_sidecar_log(&p, 100).unwrap());
        assert!(!p.with_extension("log.1").exists());
        assert!(std::fs::read_to_string(&p).unwrap().contains("] a"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn rotates_over_cap_and_replaces_old_rotation() {
        let d = tmp("over");
        let p = d.join("logs").join("sidecar.log");
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p.with_extension("log.1"), "stale").unwrap();
        std::fs::write(&p, "x".repeat(11)).unwrap();
        drop(open_sidecar_log(&p, 10).unwrap());
        assert_eq!(std::fs::read_to_string(p.with_extension("log.1")).unwrap(), "x".repeat(11));
        assert_eq!(std::fs::metadata(&p).unwrap().len(), 0);
        let _ = std::fs::remove_dir_all(&d);
    }
}
