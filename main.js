// KamiTV — Electron main process
// Wraps the KamiTV HTML app in a real desktop window.
// webSecurity:false cleanly removes the CORS wall (no more --disable-web-security Chrome flag),
// so Tunarr, Jellyfin and custom streams work out of the box.
//
// It also runs the phone server (server.js): phones on the home network or Tailscale open
// http://<this PC>:8100 and get KamiTV in their browser. While that's on, closing the window
// leaves KamiTV in the system tray so phones keep working.

const { app, BrowserWindow, Menu, Tray, shell, ipcMain, clipboard, nativeImage } = require("electron");
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");
const { createPhoneServer } = require("./server");

// --- command-line switches that matter for playback ---
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.commandLine.appendSwitch("disable-features", "OutOfBlinkCors"); // belt-and-braces CORS relief

let win = null;
let tray = null;
let tunarrProc = null;
let quitting = false;
let phone = null;
let cfg = {};
const startInTray = process.argv.includes("--tray");

// Optional: auto-launch Tunarr and/or relay streams from config.json (all optional).
function loadConfig() {
  try {
    const p = path.join(app.getPath("userData"), "config.json");
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {}
  // also allow a config.json shipped next to the exe
  try {
    const p2 = path.join(path.dirname(process.env.PORTABLE_EXECUTABLE_FILE || app.getPath("exe")), "config.json");
    if (fs.existsSync(p2)) return JSON.parse(fs.readFileSync(p2, "utf8"));
  } catch (e) {}
  return {};
}

// ---- phone settings (userData/phone.json), so phones work even before the window has opened ----
const PHONE_FILE = () => path.join(app.getPath("userData"), "phone.json");
let phoneCfg = { enabled: true, port: 8100, tunarrUrl: "", jfUrl: "", jfKey: "", trayTipShown: false };
function loadPhoneCfg() {
  try { Object.assign(phoneCfg, JSON.parse(fs.readFileSync(PHONE_FILE(), "utf8"))); } catch (e) {}
  if (cfg.phoneServer === false) phoneCfg.enabled = false;
  if (cfg.phonePort) phoneCfg.port = parseInt(cfg.phonePort, 10) || 8100;
}
function savePhoneCfg() {
  try { fs.writeFileSync(PHONE_FILE(), JSON.stringify(phoneCfg, null, 2)); } catch (e) {}
}

function phoneSources() {
  return {
    tunarrUrl: phoneCfg.tunarrUrl || cfg.tunarrUrl || "http://localhost:8000",
    jfUrl: phoneCfg.jfUrl || "",
    jfKey: phoneCfg.jfKey || "",
  };
}

function startPhone() {
  if (phone) return;
  phone = createPhoneServer({
    appDir: path.join(__dirname, "app"),
    port: phoneCfg.port,
    getSources: phoneSources,
    log: (m) => console.log(m),
  });
  phone.start();
}
function stopPhone() { if (phone) { phone.stop(); phone = null; } }

function phoneInfo() {
  const login = loginItem();
  return {
    enabled: phoneCfg.enabled,
    running: !!(phone && phone.state.running),
    error: phone ? phone.state.error : "",
    port: phoneCfg.port,
    addresses: phone ? phone.addresses() : [],
    openAtLogin: login.openAtLogin,
    jellyfin: !!(phoneCfg.jfUrl && phoneCfg.jfKey),
  };
}

// ---- start with Windows (in the tray, no window) ----
function loginOpts() {
  const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
  return { path: exe, args: ["--tray"] };
}
function loginItem() {
  try { return app.getLoginItemSettings(loginOpts()); } catch (e) { return { openAtLogin: false }; }
}
function setLogin(on) {
  try { app.setLoginItemSettings(Object.assign({ openAtLogin: !!on }, loginOpts())); } catch (e) {}
}

function maybeStartTunarr() {
  if (!cfg.tunarrExe) return;
  try {
    if (!fs.existsSync(cfg.tunarrExe)) return;
    tunarrProc = spawn(cfg.tunarrExe, cfg.tunarrArgs || [], {
      detached: false,
      stdio: "ignore",
      windowsHide: true,
    });
  } catch (e) {
    console.error("Could not start Tunarr:", e.message);
  }
}

function createWindow() {
  if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); return; }

  win = new BrowserWindow({
    width: 1366,
    height: 768,
    backgroundColor: "#000000",
    autoHideMenuBar: true,
    title: "KamiTV",
    icon: path.join(__dirname, "app", "icon-192.png"),
    webPreferences: {
      webSecurity: false,              // <- kills CORS cleanly
      allowRunningInsecureContent: true,
      backgroundThrottling: false,     // keep video/audio running when not focused
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "preload.js"),
    },
  });

  // query string lets you override the Tunarr URL, e.g. ?url=http://localhost:8000
  const extra = cfg.tunarrUrl ? ("?url=" + encodeURIComponent(cfg.tunarrUrl)) : "";
  win.loadFile(path.join(__dirname, "app", "kamitv.html"), extra ? { search: extra } : {});

  // open target=_blank etc. in the system browser, never a new Electron window
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });

  win.on("closed", () => { win = null; });

  if (cfg.startFullscreen) win.setFullScreen(true);
}

// ---- tray: keeps the phone server alive with the window closed ----
function trayIcon() {
  const img = nativeImage.createFromPath(path.join(__dirname, "app", "icon-192.png"));
  return img.isEmpty() ? img : img.resize({ width: 16, height: 16 });
}
function refreshTray() {
  if (!phoneCfg.enabled) { if (tray) { tray.destroy(); tray = null; } return; }
  if (!tray) {
    tray = new Tray(trayIcon());
    tray.setToolTip("KamiTV");
    tray.on("click", createWindow);
  }
  const info = phoneInfo();
  const items = [{ label: "Open KamiTV", click: createWindow }, { type: "separator" }];
  if (info.running && info.addresses.length) {
    items.push({ label: "Watch on your phone (click to copy):", enabled: false });
    for (const a of info.addresses) items.push({ label: "   " + a.url + "   (" + a.kind + ")", click: () => clipboard.writeText(a.url) });
  } else {
    items.push({ label: info.error ? ("Phone server: " + info.error) : "Phone server starting…", enabled: false });
  }
  items.push({ type: "separator" });
  items.push({ label: "Start with Windows", type: "checkbox", checked: info.openAtLogin, click: (m) => { setLogin(m.checked); refreshTray(); } });
  items.push({ label: "Quit KamiTV", click: () => { quitting = true; app.quit(); } });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

// Minimal menu: fullscreen + reload + devtools, nothing else.
function buildMenu() {
  const template = [
    {
      label: "KamiTV",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { type: "separator" },
        { role: "togglefullscreen" }, // F11
        { role: "toggleDevTools" },
        { type: "separator" },
        { label: "Quit", accelerator: "CmdOrCtrl+Q", click: () => { quitting = true; app.quit(); } },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---- renderer <-> main ----
ipcMain.handle("phone:info", () => phoneInfo());
ipcMain.handle("phone:set", (e, o) => {
  o = o || {};
  if (typeof o.enabled === "boolean" && o.enabled !== phoneCfg.enabled) {
    phoneCfg.enabled = o.enabled; savePhoneCfg();
    if (o.enabled) startPhone(); else stopPhone();
  }
  if (typeof o.openAtLogin === "boolean") setLogin(o.openAtLogin);
  setTimeout(refreshTray, 300);
  return new Promise((r) => setTimeout(() => r(phoneInfo()), 350));
});
ipcMain.on("phone:sources", (e, s) => {
  s = s || {};
  let changed = false;
  for (const k of ["tunarrUrl", "jfUrl", "jfKey"]) {
    if (typeof s[k] === "string" && s[k] !== phoneCfg[k]) { phoneCfg[k] = s[k]; changed = true; }
  }
  if (changed) savePhoneCfg();
});

// one KamiTV at a time (a second copy would fight over the phone port)
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => createWindow());

  app.whenReady().then(() => {
    cfg = loadConfig();
    loadPhoneCfg();
    maybeStartTunarr();
    buildMenu();
    if (phoneCfg.enabled) startPhone();
    setTimeout(refreshTray, 400);
    if (!startInTray || !phoneCfg.enabled) createWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on("window-all-closed", () => {
  if (phoneCfg.enabled && !quitting) {
    // stay in the tray so phones can still watch
    if (tray && !phoneCfg.trayTipShown) {
      try { tray.displayBalloon({ title: "KamiTV is still on for your phone", content: "Right-click the tray icon to quit, or turn phone viewing off in Settings > Sources." }); } catch (e) {}
      phoneCfg.trayTipShown = true; savePhoneCfg();
    }
    return;
  }
  app.quit();
});

app.on("before-quit", () => {
  quitting = true;
  stopPhone();
  if (tunarrProc) { try { tunarrProc.kill(); } catch (e) {} }
});
