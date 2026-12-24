"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("settings", {
  get: () => ipcRenderer.invoke("config:get"),
  save: (config) => ipcRenderer.invoke("config:save", config),
  pickDisplay: (id) => ipcRenderer.invoke("config:pickDisplay", id),
  findFrigate: (host) => ipcRenderer.invoke("frigate:find", host),
  // a login is answered long after the save that caused it
  onSourceProblem: (fn) =>
    ipcRenderer.on("source:problem", (_event, text) => fn(text)),
  update: {
    state: () => ipcRenderer.invoke("update:state"),
    act: (action) => ipcRenderer.invoke("update:act", action),
    // download progress arrives on its own, so the page cannot only ask
    onState: (fn) => ipcRenderer.on("update:state", (_event, view) => fn(view)),
  },
});
