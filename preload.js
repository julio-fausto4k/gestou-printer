const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("gp", {
  getConfig: () => ipcRenderer.invoke("get-config"),
  saveConfig: (patch) => ipcRenderer.invoke("save-config", patch),
  listPrinters: () => ipcRenderer.invoke("list-printers"),
  pair: (code) => ipcRenderer.invoke("pair", code),
  unpair: (storeId) => ipcRenderer.invoke("unpair", storeId),
  testPrint: (printerId) => ipcRenderer.invoke("test-print", printerId),
  printOrder: (order) => ipcRenderer.invoke("print-order", order),
  onStatus: (cb) => ipcRenderer.on("status", (_e, s) => cb(s)),
  onOrders: (cb) => ipcRenderer.on("orders", (_e, o) => cb(o)),
});
