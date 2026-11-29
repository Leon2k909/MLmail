const { app, BrowserWindow, nativeImage, globalShortcut, ipcMain, safeStorage } = require('electron')
const fs = require('fs')
const path = require('path')
const { autoUpdater } = require('electron-updater')
const { createBackend } = require('./backend.cjs')

const isDev = process.env.NODE_ENV === 'development'

// Up to 1.2.0 the app was called "Mail", so its data folder is %APPDATA%\Mail.
// That folder holds the accounts and the key that decrypts their saved
// passwords, so PCs that already have it keep using it after the rename.
const legacyUserData = path.join(app.getPath('appData'), 'Mail')
if (fs.existsSync(path.join(legacyUserData, 'mail-data'))) app.setPath('userData', legacyUserData)

// Mail backend runs here, on this PC. Passwords are encrypted with the
// operating system's own key store (DPAPI on Windows) before they hit disk.
let backend = null
function setupMailBackend() {
  backend = createBackend({
    dataDir: path.join(app.getPath('userData'), 'mail-data'),
    encrypt: async (text) => {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('This PC can\'t encrypt saved passwords')
      return (await safeStorage.encryptStringAsync(text)).toString('base64')
    },
    decrypt: async (enc) => (enc ? (await safeStorage.decryptStringAsync(Buffer.from(enc, 'base64'))).result : ''),
    // New mail, or mail changed from another device: tell the app's page so
    // it can refresh the list it shows.
    onEvent: (event) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('mail-event', event)
      }
    },
  })
  ipcMain.handle('mail-api', (event, req) => {
    // Only the app's own page may call it.
    const url = event.senderFrame?.url || ''
    const ours = url.startsWith('file://') || (isDev && url.startsWith('http://localhost:5173'))
    if (!ours) return { status: 403, data: { error: 'Forbidden' } }
    return backend.handle(req)
  })
}

autoUpdater.autoDownload = true
autoUpdater.autoInstallOnAppQuit = true
autoUpdater.logger = null

function createWindow() {
  const icon = nativeImage.createFromPath(path.join(__dirname, '../build/icon.png'))
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    icon,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
    titleBarStyle: 'default',
    title: 'MLmail',
  })

  if (isDev) {
    win.loadURL('http://localhost:5173')
  } else {
    win.loadFile(path.join(__dirname, '../dist/renderer/index.html'))
  }


  return win
}

app.whenReady().then(() => {
  setupMailBackend()
  const win = createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })

  // Zoom controls
  globalShortcut.register('CommandOrControl+=', () => {
    const w = BrowserWindow.getFocusedWindow()
    if (w) w.webContents.setZoomLevel(w.webContents.getZoomLevel() + 0.5)
  })
  globalShortcut.register('CommandOrControl+Plus', () => {
    const w = BrowserWindow.getFocusedWindow()
    if (w) w.webContents.setZoomLevel(w.webContents.getZoomLevel() + 0.5)
  })
  globalShortcut.register('CommandOrControl+-', () => {
    const w = BrowserWindow.getFocusedWindow()
    if (w) w.webContents.setZoomLevel(w.webContents.getZoomLevel() - 0.5)
  })
  globalShortcut.register('CommandOrControl+0', () => {
    const w = BrowserWindow.getFocusedWindow()
    if (w) w.webContents.setZoomLevel(0)
  })

  if (!isDev) {
    win.once('ready-to-show', () => {
      autoUpdater.checkForUpdates().catch(() => {})
    })
    setInterval(() => {
      autoUpdater.checkForUpdates().catch(() => {})
    }, 30 * 60 * 1000)
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// Log out of the mailboxes on the way out. Quitting doesn't wait for it: the
// connections close with the app either way.
app.on('before-quit', () => {
  if (backend) backend.closeAll().catch(() => {})
})

autoUpdater.on('update-downloaded', () => {
  autoUpdater.quitAndInstall(true, false)
})

autoUpdater.on('error', () => {})
