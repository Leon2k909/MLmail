const { contextBridge, ipcRenderer } = require('electron')

// The mail backend runs in the main process (backend.cjs); the page reaches it
// through this one call, and hears about new mail through onMailEvent.
// Nothing goes to a server of ours.
contextBridge.exposeInMainWorld('electron', {
  platform: process.platform,
  mailApi: (req) => ipcRenderer.invoke('mail-api', req),
  // callback({ type: 'mailbox', accountId, folder }); returns an unsubscribe function
  onMailEvent: (callback) => {
    const listener = (_event, data) => callback(data)
    ipcRenderer.on('mail-event', listener)
    return () => ipcRenderer.removeListener('mail-event', listener)
  },
})
