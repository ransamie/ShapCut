import { app, BrowserWindow } from 'electron'
import path from 'path'
import fs from 'fs'
import { execSync } from 'child_process'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

app.name = 'ShapCut'
if (process.platform === 'win32') {
  app.setAppUserModelId('ShapCut')
}

function createWindow(onReady = null) {
  const mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    title: 'ShapCut',
    backgroundColor: '#09090b',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webSecurity: false,
    }
  })

  let shown = false
  const showWindow = () => {
    if (shown) return
    shown = true
    if (!mainWindow.isDestroyed()) mainWindow.show()
    onReady?.()
  }

  mainWindow.once('ready-to-show', showWindow)
  setTimeout(showWindow, 3000)

  if (app.isPackaged) {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'))
    // Open DevTools in debug mode so we can see frontend errors
    if (process.env.SHAPCUT_DEBUG === '1') {
      mainWindow.webContents.openDevTools()
    }
  } else {
    mainWindow.loadURL('http://localhost:5173')
    mainWindow.webContents.openDevTools()
  }

  return mainWindow
}

let backendProcess = null

/**
 * Poll http://127.0.0.1:8000/api/health until it responds or we time out.
 * Returns true if healthy, false if timed out.
 */
async function waitForBackend(timeoutMs = 30000, intervalMs = 500, onProgress = null) {
  const { default: http } = await import('http')
  const start = Date.now()

  return new Promise((resolve) => {
    function check() {
      const req = http.get('http://127.0.0.1:8000/api/health', (res) => {
        if (res.statusCode === 200) {
          resolve(true)
        } else {
          retry()
        }
      })
      req.on('error', () => retry())
      req.setTimeout(400, () => { req.destroy(); retry() })
    }

    function retry() {
      const elapsed = Date.now() - start
      if (elapsed > timeoutMs) {
        resolve(false)
      } else {
        onProgress?.(elapsed)
        setTimeout(check, intervalMs)
      }
    }

    check()
  })
}

async function startApplication() {
  const splashWindow = new BrowserWindow({
    width: 460,
    height: 290,
    frame: false,
    resizable: false,
    transparent: false,
    roundedCorners: true,
    backgroundColor: '#0b0c10',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  })

  const splashPath = path.join(__dirname, '..', 'splash.html')
  await splashWindow.loadFile(splashPath)

  const step = (id, state, sub, progress) => {
    if (!splashWindow.isDestroyed()) {
      splashWindow.webContents.send('splash-step', { step: id, state, sub, progress })
    }
  }

  try {
    // Step 1 — FFmpeg
    step('step-ffmpeg', 'active', '', 5)
    const { ensureDependencies } = await import('./downloader.js')
    const { ffmpegPath, ffprobePath } = await ensureDependencies(splashWindow)
    process.env.SHAPCUT_FFMPEG_PATH = ffmpegPath
    if (ffprobePath) {
      process.env.SHAPCUT_FFPROBE_PATH = ffprobePath
    }
    step('step-ffmpeg', 'done', '', 33)

    // Step 2 — Backend
    step('step-backend', 'active', 'Launching AI engine...', 40)

    // Augment PATH with resolved FFmpeg/FFprobe directories and local bin directory
    const binDir = path.join(app.getPath('userData'), 'bin')
    const extraPathDirs = [...new Set([
      path.dirname(ffmpegPath),
      ffprobePath ? path.dirname(ffprobePath) : null,
      binDir,
    ].filter(Boolean))]
    process.env.PATH = `${extraPathDirs.join(path.delimiter)}${path.delimiter}${process.env.PATH || ''}`

    // Setup persistent logging
    const { default: os } = await import('os')
    const logDir = path.join(os.tmpdir(), 'ShapCutData')
    if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true })
    const logStream = fs.createWriteStream(path.join(logDir, 'backend.log'), { flags: 'a' })
    const logMsg = (msg) => {
      const line = `[${new Date().toISOString()}] ${msg}\n`
      logStream.write(line)
      console.log(msg)
    }

    if (app.isPackaged) {
      const { spawn } = await import('child_process')
      const backendExe = process.platform === 'win32' ? 'shapcut_api.exe' : 'shapcut_api'
      const backendPath = path.join(process.resourcesPath, 'backend', backendExe)

      logMsg(`[Electron] Looking for backend at: ${backendPath}`)

      if (fs.existsSync(backendPath)) {
        backendProcess = spawn(backendPath, [], {
          env: process.env,
          windowsHide: true,
        })

        backendProcess.stdout.on('data', data => logMsg(`[Backend] ${data}`))
        backendProcess.stderr.on('data', data => logMsg(`[Backend ERR] ${data}`))
        backendProcess.on('exit', (code, signal) => {
          logMsg(`[Backend] Process exited with code=${code} signal=${signal}`)
        })
        backendProcess.on('error', (err) => {
          logMsg(`[Backend] Failed to spawn: ${err.message}`)
          step('step-backend', 'error', `Failed to start: ${err.message}`, 40)
        })
      } else {
        logMsg(`[Electron] Backend executable NOT FOUND at: ${backendPath}`)
        step('step-backend', 'error', 'Backend executable not found', 40)
      }
    }

    // Poll until backend is healthy
    const backendTimeout = app.isPackaged ? 30000 : 3000
    const isReady = await waitForBackend(backendTimeout, 500, (elapsed) => {
      const secs = Math.round(elapsed / 1000)
      step('step-backend', 'active', `Waiting for AI engine... ${secs}s`, 40 + Math.min(secs, 20))
    })

    if (isReady) {
      step('step-backend', 'done', 'AI engine ready', 70)
    } else {
      step('step-backend', 'error', 'AI engine did not respond yet', 70)
    }

    // Step 3 — Ready
    step('step-ready', 'active', 'Opening workspace...', 90)
    await new Promise(r => setTimeout(r, 250))
    step('step-ready', 'done', 'Workspace ready', 100)

    const closeSplash = () => {
      if (!splashWindow.isDestroyed()) splashWindow.close()
    }
    createWindow(closeSplash)

  } catch (err) {
    console.error('[Electron] Startup error:', err)
    createWindow(() => {
      if (!splashWindow.isDestroyed()) splashWindow.close()
    })
  }
}

function cleanExit() {
  if (backendProcess && backendProcess.pid) {
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /pid ${backendProcess.pid} /T /F`, { stdio: 'ignore' })
      } else {
        backendProcess.kill('SIGTERM')
      }
    } catch (e) {}
    backendProcess = null
  }
}

app.whenReady().then(() => {
  startApplication()

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', function () {
  cleanExit()
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', cleanExit)
app.on('will-quit', cleanExit)
