package tv.kami.app;

import android.app.Activity;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.DisplayCutout;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/**
 * KamiTV for Android: a full-screen WebView that shows KamiTV from the phone server on the PC
 * (http://<pc>:8100/_kami/). It remembers every address the PC reports (home network + Tailscale)
 * and on each launch uses whichever one answers, preferring the home network.
 */
public class MainActivity extends Activity {

    static final int DEFAULT_PORT = 8100;
    static final String SETUP = "file:///android_asset/setup.html";

    WebView web;
    FrameLayout root;
    SharedPreferences prefs;   // server addresses
    SharedPreferences store;   // the web app's localStorage, shared by every address
    final Handler ui = new Handler(Looper.getMainLooper());
    final ExecutorService pool = Executors.newCachedThreadPool();

    String current = null;          // e.g. http://100.64.1.2:8100
    String screenMode = "loading";  // what setup.html should show: loading | setup
    String screenMsg = "";
    boolean clearHistoryOnLoad = false;
    long pausedAt = 0, lastBack = 0;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        prefs = getSharedPreferences("kamitv", MODE_PRIVATE);
        store = getSharedPreferences("kamitv_store", MODE_PRIVATE);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        web = new WebView(this);
        web.setBackgroundColor(Color.BLACK);
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        // keep the page clear of the camera hole: pad by the cutout's safe insets (black bars)
        root.setOnApplyWindowInsetsListener((v, ins) -> {
            int l = 0, t = 0, r = 0, b = 0;
            if (Build.VERSION.SDK_INT >= 28) {
                DisplayCutout c = ins.getDisplayCutout();
                if (c != null) { l = c.getSafeInsetLeft(); t = c.getSafeInsetTop(); r = c.getSafeInsetRight(); b = c.getSafeInsetBottom(); }
            }
            v.setPadding(l, t, r, b);
            return ins;
        });
        setContentView(root);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        // Honour the page's <meta viewport> (width=device-width, scale 1). WebView ignores it by default,
        // which left the page zoomed in, especially after rotating.
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);
        s.setUserAgentString(s.getUserAgentString() + " KamiTVApp");
        web.setLongClickable(false);
        web.setOnLongClickListener(v -> true);   // no native text-select popup; the guide does its own hold
        web.setHapticFeedbackEnabled(false);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        web.setVerticalScrollBarEnabled(false);
        web.setHorizontalScrollBarEnabled(false);
        web.addJavascriptInterface(new Bridge(), "KamiAndroid");
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                if (clearHistoryOnLoad && current != null && url != null && url.startsWith(current)) {
                    clearHistoryOnLoad = false;
                    view.clearHistory();
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame() && !"file".equals(req.getUrl().getScheme())) {
                    showSetup("Lost the connection to your PC. Is KamiTV running on it?");
                }
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                recreate();   // WebView crashed or was killed for memory: start again cleanly
                return true;
            }
        });

        immersive();
        showLoading();
        connectSaved();
    }

    // ---------- full screen ----------
    void immersive() {
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) {
                c.hide(WindowInsets.Type.systemBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) immersive();
    }

    // ---------- screens ----------
    void showLoading() {
        screenMode = "loading"; screenMsg = "";
        current = null;
        web.loadUrl(SETUP);
    }

    void showSetup(String msg) {
        screenMode = "setup"; screenMsg = msg == null ? "" : msg;
        current = null;
        web.loadUrl(SETUP);
    }

    void openApp(String base) {
        current = base;
        prefs.edit().putString("last", base).apply();
        clearHistoryOnLoad = true;
        web.loadUrl(base + "/_kami/?app=1");
    }

    // ---------- addresses ----------
    /** "100.1.2.3", "100.1.2.3:8100", "http://host:8100/_kami/" -> "http://100.1.2.3:8100" */
    static String normalise(String in) {
        if (in == null) return null;
        String s = in.trim();
        if (s.isEmpty()) return null;
        if (!s.matches("(?i)^https?://.*")) s = "http://" + s;
        try {
            Uri u = Uri.parse(s);
            String host = u.getHost();
            if (host == null || host.isEmpty()) return null;
            int port = u.getPort() > 0 ? u.getPort() : DEFAULT_PORT;
            if (host.contains(":") && !host.startsWith("[")) host = "[" + host + "]";
            return u.getScheme().toLowerCase() + "://" + host + ":" + port;
        } catch (Exception e) {
            return null;
        }
    }

    JSONArray savedAddrs() {
        try { return new JSONArray(prefs.getString("addrs", "[]")); } catch (Exception e) { return new JSONArray(); }
    }

    /** remember every address the PC told us about, plus the one that worked */
    void remember(String used, JSONObject host) {
        JSONArray out = new JSONArray();
        List<String> seen = new ArrayList<>();
        try {
            JSONArray fromPc = host == null ? null : host.optJSONArray("addresses");
            if (fromPc != null) {
                for (int i = 0; i < fromPc.length(); i++) {
                    JSONObject a = fromPc.optJSONObject(i);
                    String u = a == null ? null : normalise(a.optString("url"));
                    if (u != null && !seen.contains(u)) { seen.add(u); out.put(new JSONObject().put("url", u).put("kind", a.optString("kind"))); }
                }
            }
            if (used != null && !seen.contains(used)) { seen.add(used); out.put(new JSONObject().put("url", used).put("kind", "")); }
            JSONArray old = savedAddrs();   // keep older ones too, in case the PC's addresses change
            for (int i = 0; i < old.length() && out.length() < 12; i++) {
                JSONObject a = old.optJSONObject(i);
                String u = a == null ? null : a.optString("url");
                if (u != null && !seen.contains(u)) { seen.add(u); out.put(a); }
            }
        } catch (Exception ignored) { }
        prefs.edit().putString("addrs", out.toString()).apply();
    }

    /** GET <base>/_kami/host.json, or null if the PC doesn't answer */
    static JSONObject probe(String base, int timeoutMs) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(base + "/_kami/host.json").openConnection();
            c.setConnectTimeout(timeoutMs);
            c.setReadTimeout(timeoutMs);
            c.setUseCaches(false);
            if (c.getResponseCode() != 200) return null;
            InputStream in = c.getInputStream();
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
            JSONObject j = new JSONObject(bo.toString("UTF-8"));
            return "KamiTV".equals(j.optString("app")) ? j : null;
        } catch (Exception e) {
            return null;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    interface Found { void done(String base, JSONObject host); }

    /** try every saved address at once; prefer the home network, then the last one that worked */
    void findPc(Found cb) {
        pool.execute(() -> {
            JSONArray addrs = savedAddrs();
            String last = prefs.getString("last", null);
            List<String> urls = new ArrayList<>();
            List<String> kinds = new ArrayList<>();
            for (int i = 0; i < addrs.length(); i++) {
                JSONObject a = addrs.optJSONObject(i);
                if (a == null) continue;
                urls.add(a.optString("url")); kinds.add(a.optString("kind"));
            }
            if (urls.isEmpty()) { ui.post(() -> cb.done(null, null)); return; }
            List<Future<JSONObject>> fs = new ArrayList<>();
            for (String u : urls) fs.add(pool.submit(() -> probe(u, 2500)));
            String best = null; JSONObject bestHost = null; int bestScore = -1;
            long deadline = System.currentTimeMillis() + 3500;
            for (int i = 0; i < fs.size(); i++) {
                JSONObject h = null;
                try { h = fs.get(i).get(Math.max(1, deadline - System.currentTimeMillis()), TimeUnit.MILLISECONDS); } catch (Exception ignored) { }
                if (h == null) continue;
                int score = ("Home network".equals(kinds.get(i)) ? 2 : 0) + (urls.get(i).equals(last) ? 1 : 0);
                if (score > bestScore) { bestScore = score; best = urls.get(i); bestHost = h; }
            }
            final String b = best; final JSONObject bh = bestHost;
            ui.post(() -> cb.done(b, bh));
        });
    }

    void connectSaved() {
        findPc((base, host) -> {
            if (base != null) { remember(base, host); openApp(base); return; }
            showSetup(savedAddrs().length() > 0
                    ? "Can't reach your PC. Make sure KamiTV is running on it, and that Tailscale is on if you're away from home."
                    : "");
        });
    }

    // ---------- lifecycle ----------
    @Override
    protected void onPause() {
        super.onPause();
        pausedAt = System.currentTimeMillis();
        if (current != null) web.evaluateJavascript("window.kamiAppPause&&kamiAppPause()", null);
        web.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
        immersive();
        if (current == null || pausedAt == 0) return;
        long away = System.currentTimeMillis() - pausedAt;
        pausedAt = 0;
        if (away < 60_000) { web.evaluateJavascript("window.kamiAppResume&&kamiAppResume(false)", null); return; }
        // been a while: you may have left home (or come back), so check which address works now
        final String was = current;
        findPc((base, host) -> {
            if (base == null) { showSetup("Can't reach your PC. Make sure KamiTV is running on it, and that Tailscale is on if you're away from home."); return; }
            remember(base, host);
            if (!base.equals(was)) openApp(base);
            else web.evaluateJavascript("window.kamiAppResume&&kamiAppResume(true)", null);
        });
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) { web.goBack(); return; }   // closes the guide / settings / info card
        long now = System.currentTimeMillis();
        if (now - lastBack < 2000) { finish(); return; }
        lastBack = now;
        Toast.makeText(this, "Press back again to turn off KamiTV", Toast.LENGTH_SHORT).show();
    }

    @Override
    protected void onDestroy() {
        pool.shutdownNow();
        if (web != null) {
            root.removeView(web);
            web.destroy();
        }
        super.onDestroy();
    }

    // ---------- called from the pages ----------
    class Bridge {
        @JavascriptInterface
        public String state() {
            try {
                String last = prefs.getString("last", "");
                return new JSONObject()
                        .put("mode", screenMode)
                        .put("msg", screenMsg)
                        .put("addr", last.replaceFirst("^http://", "").replaceFirst(":" + DEFAULT_PORT + "$", ""))
                        .put("saved", savedAddrs().length() > 0)
                        .toString();
            } catch (Exception e) {
                return "{}";
            }
        }

        @JavascriptInterface
        public void connect(String input) {
            final String base = normalise(input);
            if (base == null) { fail("That doesn't look like an address. Try something like 100.101.102.103"); return; }
            pool.execute(() -> {
                JSONObject h = probe(base, 4000);
                ui.post(() -> {
                    if (h == null) { fail("No KamiTV at " + base + ". Check the address, that KamiTV is running on the PC, and (away from home) that Tailscale is on."); return; }
                    remember(base, h);
                    openApp(base);
                });
            });
        }

        void fail(String msg) {
            ui.post(() -> web.evaluateJavascript("window.onFail&&onFail(" + JSONObject.quote(msg) + ")", null));
        }

        @JavascriptInterface
        public void retry() { ui.post(() -> { showLoading(); connectSaved(); }); }

        @JavascriptInterface
        public void changeServer() { ui.post(() -> showSetup("")); }

        @JavascriptInterface
        public String server() { return current == null ? "" : current; }

        // localStorage mirror: settings, reminders etc. follow you between home Wi-Fi and Tailscale
        @JavascriptInterface
        public String storeAll() {
            JSONObject o = new JSONObject();
            try { for (Map.Entry<String, ?> e : store.getAll().entrySet()) o.put(e.getKey(), String.valueOf(e.getValue())); } catch (Exception ignored) { }
            return o.toString();
        }

        @JavascriptInterface
        public void storeSet(String k, String v) { if (k != null) store.edit().putString(k, v == null ? "" : v).apply(); }

        @JavascriptInterface
        public void storeRemove(String k) { if (k != null) store.edit().remove(k).apply(); }

        @JavascriptInterface
        public void storeClear() { store.edit().clear().apply(); }
    }
}
