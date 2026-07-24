const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("gp", {
  getConfig: () => ipcRenderer.invoke("get-config"),
  saveConfig: (patch) => ipcRenderer.invoke("save-config", patch),
  listPrinters: () => ipcRenderer.invoke("list-printers"),
  pair: (code) => ipcRenderer.invoke("pair", code),
  unpair: () => ipcRenderer.invoke("unpair"),
  testPrint: () => ipcRenderer.invoke("test-print"),
  printOrder: (order, copies) => ipcRenderer.invoke("print-order", order, copies),
  onStatus: (cb) => ipcRenderer.on("status", (_e, s) => cb(s)),
  onOrders: (cb) => ipcRenderer.on("orders", (_e, o) => cb(o)),
});
