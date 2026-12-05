// Tiny bridge so the desktop page can show the phone address and share its Tunarr/Jellyfin
// settings with the phone server. Phones never see this (they load the page over http).
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("kamiHost", {
  phoneInfo: () => ipcRenderer.invoke("phone:info"),
  phoneSet: (o) => ipcRenderer.invoke("phone:set", o),
  shareSources: (s) => ipcRenderer.send("phone:sources", s),
});
