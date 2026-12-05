# KamiTV — project brief

Context for any Claude session working on KamiTV. Keep it current when something important changes.
(This repo is public: never put API keys, IP addresses, emails or other personal details in this file.)

## What KamiTV is

A Windows desktop app (Electron) that turns a home media server into a 2000s Foxtel-style TV:
channel surfing, a dark EPG with gold highlights, number-pad channel entry, a picture-in-picture
preview in the guide, an On Demand browser, and CRT effects (scanlines, aperture mask, bloom,
chromatic aberration incl. an "extreme" broken-CRT mode, vignette, flicker, hum bar).

- Live channels come from **Tunarr**; On Demand comes straight from **Jellyfin**.
- Brand: "KamiTV" wordmark with "mindless" subtext. Icon: minimal light-grey TV (with antenna) on a black tile; source is `build/icon.svg`.
- Owner's machine: Windows 11, NVIDIA GTX 1660 SUPER, Sydney, Australia.

## Repo layout

```
main.js                       Electron main: window, webSecurity off (no CORS), autoplay, optional config.json,
                              phone server, tray, single-instance lock, start-with-Windows (--tray)
server.js                     phone server (plain Node, no Electron imports, testable with node)
preload.js                    window.kamiHost bridge: phoneInfo / phoneSet / shareSources
package.json                  electron + electron-builder config (NSIS installer + portable, icon build/icon.ico)
app/kamitv.html               the entire front-end in one file (HTML/CSS/JS, fonts embedded)
app/vendor/                   hls.min.js + mpegts.js bundled locally so playback works with no internet
app/manifest.webmanifest, app/icon-*.png   phone home-screen icon
android/                      Android app (plain Java WebView shell, no AndroidX): app/src/main/java/tv/kami/app/MainActivity.java,
                              assets/setup.html (first-run / can't-find-PC screen), kamitv-release.jks (signing key)
build/icon.svg, .ico, .png     app icon (svg is the source; .ico has 16-256px renders)
tools/KamiTV Stream Relay.bat FFmpeg relay for streams the browser can't play
config.example.json           copy to config.json next to the exe: tunarrUrl, startFullscreen, tunarrExe (auto-launch),
                              phoneServer (false = off), phonePort (default 8100)
legacy/                       old Chrome --disable-web-security .bat launchers (superseded)
.github/workflows/build.yml   CI: build + publish Release
```

## Releasing

- Push to `main` -> GitHub Actions (windows-latest) -> `electron-builder --win` -> creates Release
  `v1.0.<run_number>` (marked latest) with `KamiTV.Setup.1.0.0.exe` + `KamiTV-portable-1.0.0.exe`.
- The same run also builds `KamiTV.apk` on ubuntu (job `android`, Gradle 8.9 + AGP 8.7.3, compileSdk/targetSdk 35,
  minSdk 26, versionCode = run number) and job `release-apk` attaches it to that Release.
- Push to an `android-*` branch to test only the Android build (no Windows build, no Release).
- Artifact and log downloads are blocked from Claude's sessions (they redirect to blob storage). The `Check APK`
  step prints aapt2/apksigner output as `::notice` annotations; read them with
  `gh api repos/<owner>/<repo>/check-runs/<job id>/annotations`.
- The filename says 1.0.0 because package.json's version isn't bumped; the release tag is the real version.
- Put `[skip ci]` in the commit message for docs-only changes so no release is cut.
- From Claude's cloud sessions: branch pushes work, but pushing tags and GitHub write-API calls are blocked.
  That's why the workflow creates the tag itself.
- The exe is unsigned, so Chrome/SmartScreen show a scary "virus/unrecognised" warning. It's a false
  positive: Keep -> Run anyway.
- Owner's flow: Claude pushes, CI releases, owner downloads the Setup exe from Releases and installs over the top.

## How app/kamitv.html works

- **Data:** fetches Tunarr `/api/channels.m3u` + `/api/xmltv.xml` -> `channels[]`, each with `progs[]`
  `{start, stop, title, desc}`. Tunarr URL: Settings, `?url=`, or config.json.
- **Playback:** hls.js 1.5.13 (live config: `liveSyncDurationCount:2, liveMaxLatencyDurationCount:60`,
  no `maxLiveSyncPlaybackRate`; a tighter sync with 1.5x catch-up made it skip forward after tune-in),
  mpegts.js for `.ts`, native fallback. Both libs are bundled in `app/vendor/` (no CDN), so the app works fully offline against a local Tunarr/Jellyfin.
  Stream errors are classified (codec vs network/CORS) and shown as a toast.
- **Tunarr URL** priority: a URL typed in Settings > Sources or the No-signal screen (`tunarr_url` +
  `tunarr_url_pinned=1`) > config.json's `?url=` > `tunarr_url` > localhost:8000. `load(true)` = quiet
  reload that doesn't throw up the No-signal screen.
- **Guide:** timeline EPG. 90-minute window (`GWIN`), 30-minute steps, up to 12h ahead (`GMAX`).
  State `sel = {r: row, at: focus time ms, w: window start ms}`. Blocks sized by real start/stop,
  gold now-line, past programmes dimmed, left/right = previous/next programme, up/down keeps the time.
  Rows wrap infinitely. The current channel plays as a PiP in the top-right while the guide is open.
- **Info:** `i` = banner; `i` again = bottom info card; left/right browses the schedule or episodes.
  The card follows channel changes.
- **On Demand:** Jellyfin `/Items` (tries each user), `/Shows/{id}/Episodes`, playback via
  `/Videos/{id}/master.m3u8` (H.264/AAC transcode). Subtitles are burned in (`SubtitleMethod=Encode`), so
  toggling restarts the stream at the same spot.
- **Subtitles:** setting `tv_submode` = off / foreign (default) / always. "foreign" reads the default audio
  track's language from Jellyfin (`MediaSources[0].DefaultAudioStreamIndex`, falls back to the stream title);
  non-English -> best full English track (skips forced/Signs, prefers non-SDH); English -> English forced track
  only; unlabelled audio -> off. `t` or the CC button in the On Demand bar (hidden if no subs) flips it and saves
  an override in `tv_subover`, keyed by SeriesId (so a whole show) or item Id. Live channels: `tv_livesubs`,
  only works if the stream carries a subtitle track (Tunarr normally burns them in or drops them).
- **Audio:** `src -> [leveller: AGC gain -> DynamicsCompressor] -> boost gain -> speakers`.
  Leveller is on by default (`settings.level`): target about -20 dBFS RMS, +/-12 dB, ducks fast and raises
  slowly, resets on channel change. Tested: -34 / -8 dBFS inputs come out at -17.3 / -14.7 dBFS.
- **Custom channels** (any HLS/TS URL) live in localStorage `tv_custom` and get a synthetic 48h programme.
  Logos can be a URL or an uploaded/dropped image, shrunk to max 320px and stored as a PNG `data:` URL.
- **Settings** screen: right-hand panel with a left nav (Picture, CRT effects, Sound & subs, Channels,
  Reminders, Sources, Shortcuts); last tab remembered in `tv_settab`. Persist in `tv_settings`
  (incl. `fit`, `remLead`); "save as my default" uses `tv_userdefault`. Double-click a slider = factory value.
  Hotkeys are ignored while Settings is open or while typing in a field.
- **Mouse move** shows the hint line, the dock, the On Demand bar and the channel banner (now/next, or the
  On Demand title, which sits above the player bar via `#banner.od`).
- **On-screen controls** (`#dock`, bottom-right): volume button with a vertical popup slider + mute,
  guide, settings, fullscreen. Shows on mouse move, channel change and volume keys; hides after ~3s;
  sits above the On Demand player bar. Cursor hides when idle. Volume persists in `tv_volume`.
- **Reminders:** `r` (or right-click) on a future programme in the guide/info card. Stored in
  `tv_reminders` keyed `channelId|startMs`; bell icon in the guide. A 1s tick pops `#remind` at the bottom
  `remLead` minutes before (0/1/2/5, default 1); Enter switches channel, Esc dismisses. Skipped with a toast
  if you're already on that channel. Note the EPG is only fetched at startup.
- **Hotkeys:** up/down/wheel channel - digits+Enter jump to channel - g guide - o On Demand - i info -
  t subtitles - space play/pause - left/right seek or browse - -/= volume - m mute - z or middle-click fit -
  c CRT - s settings - r reminder - f or double-click fullscreen.

## Phone version

- **Server** (`server.js`, started by main.js, port 8100, all interfaces): `/` redirects to `/_kami/` (the app
  folder); `/_kami/host.json` says whether Jellyfin is set up; `/_jf/*` proxies Jellyfin; everything else proxies
  Tunarr. GET/HEAD only. Tunarr gets the phone's Host header so its M3U/playlist URLs point back at the proxy;
  text responses also have `localhost`/`127.0.0.1` origins rewritten. Jellyfin is limited to `/Users|Items|Shows|Videos`,
  the proxy swaps in the real API key and scrubs it from playlists (the phone only ever sends `api_key=kamitv`).
  Closing the phone's connection aborts the upstream request so Tunarr/Jellyfin stop transcoding.
- **Settings** live in `%APPDATA%\KamiTV\phone.json` (`enabled, port, tunarrUrl, jfUrl, jfKey`). The desktop page
  pushes its Tunarr URL + Jellyfin URL/key there via `kamiHost.shareSources` on start and on connect.
- **Tray:** while phone viewing is on, closing the window keeps the app alive in the tray (window is destroyed,
  so nothing plays in the background). Tray menu: open, phone addresses (click copies), Start with Windows, Quit.
  Start with Windows launches with `--tray` (no window). A second launch just opens the window.
- **Front-end:** `SERVED` = page loaded from `/_kami/` over http -> Tunarr URL = origin, Jellyfin = origin + `/_jf`,
  own Jellyfin `DeviceId` (`kami_device`), Sources pane replaced by a note. `TOUCH` = `(pointer:coarse)` ->
  `body.touch`, phone defaults (fit contain, bloom/aberration 0 so the SVG filter is skipped), swipe up/down =
  channel, tap = toggle buttons (dock gains Info + On Demand, loses volume), double-tap sides = skip in On Demand,
  guide: tap/tap-again to watch, hold (520ms) = info card with Watch/Remind buttons, drag = scroll rows/programmes.
  Android back closes overlays (one history entry while anything is open; see `syncHistory`).
- **Android app** (`android/`): full-screen immersive WebView (bars hidden, swipe to peek), screen kept on,
  black bars around the camera cutout, `fullUser` rotation without reloading (configChanges). First run shows
  `setup.html`: type a PC address once; the app fetches `/_kami/host.json`, which lists every address the PC has
  (home network + Tailscale), and saves them all. Each launch probes them in parallel and prefers the home network.
  Loads `<pc>/_kami/?app=1`. Bridge `window.KamiAndroid`: state/connect/retry/changeServer/server +
  storeAll/storeSet/storeRemove/storeClear. A head script in kamitv.html mirrors localStorage into the app, so
  settings/reminders are the same over Wi-Fi and Tailscale (they're different origins). `APP` in kamitv.html =
  bridge present: `body.app`, no power screen (auto power-on), no fullscreen button, "Use a different PC address"
  button in Sources, `audioUnlock()` toast if Web Audio was held back. Background -> `kamiAppPause()` stops live
  streams; foreground -> `kamiAppResume()` re-tunes and refreshes the guide if it's >20 min old; after >1 min away
  the app re-probes addresses and reloads if the best one changed. Back = close overlays (WebView history),
  then "press back again" to exit. WebView needs `setUseWideViewPort(true)` (otherwise it ignores the meta
  viewport and the page ends up zoomed in, worst after rotating); the meta viewport also locks scale to 1.
- Signing key `android/kamitv-release.jks` (password `kamitv-public`) is committed on purpose so updates install over
  the top. Anyone could sign an APK with it, so only install KamiTV.apk from this repo's Releases.
- Over plain http Chrome won't install it as a real PWA; the home-screen icon opens a tab and the power tap goes
  fullscreen. Real PWA would need HTTPS (e.g. `tailscale serve`).

## Testing changes

- `node --check` on the extracted `<script>` for syntax.
- For UI: run a tiny fake Tunarr (python http.server serving an M3U + XMLTV with odd programme
  lengths, CORS `*`), open the page in headless Chromium via Playwright with `--disable-web-security`,
  click `#power`, press keys, screenshot. Chromium is preinstalled at /opt/pw-browsers.
- For the phone server: run `server.js` with plain node against a fake Tunarr (:8000) + fake Jellyfin (:8096),
  then Playwright with `devices["Pixel 7"]`; swipes via CDP `Input.dispatchTouchEvent`. Requesting fullscreen
  breaks `set_viewport_size`, so use a new context for landscape. Electron itself runs here under `xvfb-run`
  (`npm install`, then `electron . --no-sandbox --remote-debugging-port=9333`, drive it with `connect_over_cdp`).
- For audio: play quiet/loud test tones and measure output RMS with an AnalyserNode on the node
  connected to `AudioContext.destination`.

## Owner's server setup

- **Tunarr 1.3.7** (Windows standalone), port **8000**, data in `%APPDATA%\tunarr` (`db.db` = SQLite).
  Never replace `db.db` while Tunarr is running (that corrupted it once).
- **Jellyfin** on port **8096**. Tunarr's media source URL must be `http://localhost:8096`.
  Pointing it at 8000 (Tunarr itself) still showed a green "healthy" cloud but no libraries.
- **FFmpeg:** gyan.dev **release** essentials build in `C:\ffmpeg\bin`. The git/master build shows as
  "version unknown" in Tunarr.
- **Transcode config "Default":** H.264, Nvidia (CUDA). Recommended 1280x720 or 960x540 at 1200-2000 kbps
  for quick channel changes and remote viewing.
- **Media:** `D:\Dying Harddrive (E)\TV` and `\Movies`. The original E: drive physically failed
  (Jellyfin logged "fatal device hardware error"); readable files were copied to D: and gaps were
  refilled from a friend's drive.
- **Channels** were rebuilt on a fresh Tunarr db in Oct 2026: 101 CRANE TV (Frasier), 102 CHILDHOOD,
  103 PRETTY GOOD TV, 104 [AS], 105 FOXTEL, 106 UK-TV, 107 KITCHEN SLOP, 108 AL JAZEERA LIVE,
  109 ABC NEWS 24.
- Uses Foxtel-style Time Slots with Pad Times (:00/:30), a 1960s US ads file as filler, and a test-pattern
  fallback with a 50/100 Hz hum soundtrack.
- **Remote viewing:** a friend in another house watches via a Tailscale share of the host machine and sets
  KamiTV's Tunarr URL to the host's Tailscale `100.x` address on port 8000. Never port-forward 8000/8096/8100.
- **Phone:** owner has a Pixel 11. Uses the KamiTV Android app (or `http://<host Tailscale or LAN IP>:8100` in Chrome).

## Lessons learned

- Changing the media drive's letter changes Jellyfin item IDs, so Tunarr requests 404. Keep the media
  drive on a fixed letter (Disk Management).
- Jellyfin IDs can't be recomputed from paths. Remapping Tunarr's DB by filename works but is fiddly;
  rebuilding channels was simpler.
- Browsers can't decode HEVC or AC3. Tunarr transcodes its channels; external streams that need it go
  through the relay. Streams gated on a Referer/User-Agent (e.g. SBS) also need the relay.
- Android WebView draws a `<video>` that has ANY CSS `filter` (even `brightness(100%)`, not just the SVG
  `url(#crtfx)`) at the wrong size/position (huge, shoved to the bottom-right). Chrome on the phone is fine.
  So on touch devices the video gets no filter at all, and the colour sliders + glow/aberration are hidden
  (`.nophone`); on PC only non-default parts are added. Scanlines/mask/vignette/flicker/hum are overlays and work everywhere.
- Only use legitimate public streams (iptv-org, i.mjh.nz, Free-TV/IPTV). No pirated IPTV or Xtream logins.

## Working style

The owner iterates feature by feature, chats casually, and often sends screenshots. They want changes
pushed so CI publishes a Release. Explain in plain language, give honest caveats, keep replies short.

## Ideas / backlog

- First-run "Where's your Tunarr server?" prompt (useful for friends).
- Bump package.json's version each release so the installer filename matches the tag.
- Code signing, to remove the SmartScreen warning.
- Phone: on-screen number pad for channel entry; Android picture-in-picture; HTTPS via `tailscale serve` for a real installable PWA;
  Tailscale-shared friends can reach :8100 too (it's read-only, but worth knowing).
