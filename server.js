// KamiTV phone server
// Serves the KamiTV front-end to phones (and any browser) on the home network / Tailscale,
// and proxies Tunarr + Jellyfin through the same address so the browser never hits CORS.
//
//   /                 -> redirect to /_kami/
//   /_kami/*          -> the app folder (kamitv.html, vendor/, icons, manifest)
//   /_kami/host.json  -> what the phone needs to know (is Jellyfin set up?)
//   /_jf/*            -> Jellyfin, read-only (GET/HEAD), whitelisted paths, API key added here
//   everything else   -> Tunarr, read-only (GET/HEAD). Tunarr builds its stream URLs from the
//                        Host header, so they point back at this server.
//
// No Electron imports: main.js runs it, and it can be tested with plain node.

"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const os = require("os");
const { URL } = require("url");

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json",
  ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff2": "font/woff2",
};

// Jellyfin paths the front-end actually uses. Read-only, but the key is an admin key,
// so don't open up anything else.
const JF_ALLOWED = /^\/(Users|Items|Shows|Videos)(\/|$)/i;

function isTextual(ct, pathname) {
  return /mpegurl|m3u|xml|json|text\//i.test(ct || "") || /\.(m3u8?|xml)$/i.test(pathname);
}

function lanAddresses(port) {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if (a.internal || a.family !== "IPv4" && a.family !== 4) continue;
      const p = a.address.split(".").map(Number);
      const tailscale = p[0] === 100 && p[1] >= 64 && p[1] <= 127; // 100.64.0.0/10
      if (a.address.startsWith("169.254.")) continue;               // link-local junk
      out.push({ ip: a.address, kind: tailscale ? "Tailscale" : "Home network", iface: name,
                 url: "http://" + a.address + (port === 80 ? "" : ":" + port) });
    }
  }
  out.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "Tailscale" ? -1 : 1));
  return out;
}

/**
 * opts.appDir      folder holding kamitv.html
 * opts.port        default 8100
 * opts.host        default "0.0.0.0"
 * opts.getSources  () => ({ tunarrUrl, jfUrl, jfKey })  (read on every request, so changes apply live)
 * opts.log         optional logger
 */
function createPhoneServer(opts) {
  const appDir = path.resolve(opts.appDir);
  const log = opts.log || (() => {});
  const state = { running: false, error: "", port: opts.port || 8100 };

  function send(res, code, body, headers) {
    res.writeHead(code, Object.assign({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }, headers || {}));
    res.end(body);
  }

  function serveStatic(req, res, rel) {
    if (rel === "" || rel === "/") rel = "/kamitv.html";
    if (rel === "/host.json") {
      const s = opts.getSources();
      // the Android app saves these, so one address typed once covers home Wi-Fi and Tailscale
      const addresses = lanAddresses(state.port).map((x) => ({ url: x.url, kind: x.kind }));
      return send(res, 200, JSON.stringify({ app: "KamiTV", jellyfin: !!(s.jfUrl && s.jfKey), addresses }), { "Content-Type": MIME[".json"] });
    }
    let file;
    try { file = path.join(appDir, path.normalize(decodeURIComponent(rel)).replace(/^([/\\])+/, "")); }
    catch (e) { return send(res, 400, "Bad path"); }
    if (file !== appDir && !file.startsWith(appDir + path.sep)) return send(res, 403, "Forbidden");
    fs.readFile(file, (err, buf) => {
      if (err) return send(res, 404, "Not found");
      const ext = path.extname(file).toLowerCase();
      const headers = { "Content-Type": MIME[ext] || "application/octet-stream",
                        "Cache-Control": ext === ".html" || ext === ".json" ? "no-cache" : "max-age=3600" };
      const gz = /\bgzip\b/.test(req.headers["accept-encoding"] || "") && /html|javascript|css|json|svg/.test(headers["Content-Type"]);
      if (gz) { buf = zlib.gzipSync(buf); headers["Content-Encoding"] = "gzip"; }
      headers["Content-Length"] = buf.length;
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : buf);
    });
  }

  // forward one request upstream. rewrite(text) is applied to playlists / XML / JSON.
  function proxy(req, res, upstreamBase, pathAndQuery, hostHeader, rewrite) {
    let target;
    try { target = new URL(pathAndQuery, upstreamBase); } catch (e) { return send(res, 502, "Bad upstream URL"); }
    const headers = {};
    for (const k of ["accept", "range", "user-agent", "if-none-match", "if-modified-since"]) {
      if (req.headers[k]) headers[k] = req.headers[k];
    }
    headers["accept-encoding"] = "identity";
    headers.host = hostHeader || target.host;
    const up = http.request({ hostname: target.hostname, port: target.port || 80, path: target.pathname + target.search,
                              method: req.method, headers, timeout: 20000 }, (ur) => {
      const ct = ur.headers["content-type"] || "";
      const out = {};
      for (const k of ["content-type", "content-length", "content-range", "accept-ranges", "cache-control", "etag", "last-modified"]) {
        if (ur.headers[k]) out[k] = ur.headers[k];
      }
      if (ur.headers.location) {
        // keep redirects on this server
        try {
          const loc = new URL(ur.headers.location, target);
          out.location = rewrite(loc.toString());
        } catch (e) {}
      }
      const len = parseInt(ur.headers["content-length"] || "0", 10);
      if (rewrite && isTextual(ct, target.pathname) && !(len > 64 * 1024 * 1024) && req.method !== "HEAD") {
        const chunks = [];
        ur.on("data", (c) => chunks.push(c));
        ur.on("end", () => {
          let body = Buffer.from(rewrite(Buffer.concat(chunks).toString("utf8")), "utf8");
          delete out["content-length"]; delete out["content-range"]; delete out["accept-ranges"];
          if (/\bgzip\b/.test(req.headers["accept-encoding"] || "") && body.length > 1024) {
            body = zlib.gzipSync(body); out["content-encoding"] = "gzip";
          }
          out["content-length"] = body.length;
          res.writeHead(ur.statusCode || 200, out);
          res.end(body);
        });
        ur.on("error", () => { try { res.destroy(); } catch (e) {} });
        return;
      }
      res.writeHead(ur.statusCode || 200, out);
      ur.pipe(res);
    });
    up.on("timeout", () => up.destroy(new Error("timeout")));
    up.on("error", (e) => {
      if (!res.headersSent) send(res, 502, "Can't reach " + upstreamBase + " (" + e.message + ")");
      else try { res.destroy(); } catch (x) {}
    });
    // phone closed the stream (changed channel, locked screen) -> stop pulling from Tunarr/Jellyfin
    res.on("close", () => { if (!res.writableFinished) up.destroy(); });
    up.end();
  }

  function originVariants(base) {
    const v = new Set();
    try {
      const u = new URL(base);
      const port = u.port || "80";
      v.add(u.protocol + "//" + u.host);
      for (const h of ["localhost", "127.0.0.1", "[::1]"]) v.add("http://" + h + ":" + port);
    } catch (e) {}
    return [...v].sort((a, b) => b.length - a.length);
  }
  function replaceAll(text, from, to) { return text.split(from).join(to); }

  const server = http.createServer((req, res) => {
    const method = req.method || "GET";
    if (method !== "GET" && method !== "HEAD") return send(res, 405, "Read-only", { Allow: "GET, HEAD" });
    let u;
    try { u = new URL(req.url, "http://x"); } catch (e) { return send(res, 400, "Bad request"); }
    const p = u.pathname;
    const host = req.headers.host || ("localhost:" + state.port);
    const myOrigin = "http://" + host;

    if (p === "/" || p === "/index.html") return send(res, 302, "", { Location: "/_kami/" });
    if (p === "/favicon.ico") return serveStatic(req, res, "/icon-192.png");
    if (p === "/_kami" ) return send(res, 302, "", { Location: "/_kami/" });
    if (p.startsWith("/_kami/")) return serveStatic(req, res, p.slice("/_kami".length));

    const src = opts.getSources() || {};

    if (p === "/_jf" || p.startsWith("/_jf/")) {
      if (!src.jfUrl || !src.jfKey) return send(res, 503, "Jellyfin isn't set up in KamiTV on the host PC.");
      const rest = p.slice(4) || "/";
      if (!JF_ALLOWED.test(rest)) return send(res, 403, "Not available through KamiTV");
      const q = new URLSearchParams(u.search);
      for (const k of [...q.keys()]) if (/^api_?key$/i.test(k)) q.delete(k);
      q.set("api_key", src.jfKey);
      const jfBase = src.jfUrl.replace(/\/+$/, "") + "/";
      const key = src.jfKey;
      const rewrite = (t) => {
        // never hand the real key to the phone; playlists echo it back otherwise
        t = replaceAll(t, key, "kamitv");
        for (const o of originVariants(src.jfUrl)) t = replaceAll(t, o, myOrigin + "/_jf");
        return t;
      };
      return proxy(req, res, jfBase, rest.replace(/^\//, "") + "?" + q.toString(), null, rewrite);
    }

    const tBase = (src.tunarrUrl || "http://localhost:8000").replace(/\/+$/, "") + "/";
    const rewriteT = (t) => { for (const o of originVariants(tBase)) t = replaceAll(t, o, myOrigin); return t; };
    return proxy(req, res, tBase, p.replace(/^\//, "") + u.search, host, rewriteT);
  });

  server.on("error", (e) => {
    state.running = false;
    state.error = e.code === "EADDRINUSE" ? ("Port " + state.port + " is already in use") : e.message;
    log("phone server error: " + state.error);
  });

  return {
    state,
    start() {
      if (state.running) return;
      state.error = "";
      server.listen(state.port, opts.host || "0.0.0.0", () => { state.running = true; log("phone server on :" + state.port); });
    },
    stop() { state.running = false; try { server.close(); } catch (e) {} if (server.closeAllConnections) server.closeAllConnections(); },
    addresses() { return lanAddresses(state.port); },
    server,
  };
}

module.exports = { createPhoneServer, lanAddresses };
