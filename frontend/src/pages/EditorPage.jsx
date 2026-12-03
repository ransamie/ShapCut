/**
 * EditorPage — Unified minimalist ShapCut desktop workspace.
 *
 * Clear 4-step flow:
 *   1. Import Video → 2. Captions → 3. Pick Clips → 4. Export
 */
import { useRef, useEffect, useCallback, useState } from 'react'
import {
  Scissors, Sparkles, CheckCheck, BarChart3, Plus, Sliders,
  RefreshCw, Download, Film, ArrowRight, HelpCircle, Check, FolderPlus, AlertCircle
} from 'lucide-react'
import useEditorStore from '../store/editorStore'
import { useShallow } from 'zustand/react/shallow'
import {
  checkHealth, transcribeJob, correctJob, analyzeJob,
  getSegments, updateCuts, openEventStream, pollJobUntil
} from '../api/client'
import VideoUploader from '../components/VideoUploader'
import Dropdown from '../components/Dropdown'
import TranscriptEditor from '../components/TranscriptEditor'
import Timeline from '../components/Timeline'
import SegmentCard from '../components/SegmentCard'
import ExportPanel from '../components/ExportPanel'
import ProgressModal from '../components/ProgressModal'
import VideoPlayer from '../components/VideoPlayer'
import './EditorPage.css'

// ── Toast Container ──────────────────────────────────────────────────────────
function ToastContainer() {
  const { toasts, removeToast } = useEditorStore()
  return (
    <div className="toast-container" aria-live="polite">
      {toasts.map(t => (
        <button
          key={t.id}
          type="button"
          className={`toast ${t.type}`}
          onClick={() => removeToast(t.id)}
        >
          <span>{t.message}</span>
        </button>
      ))}
    </div>
  )
}

// ── Numeric Stepper ──────────────────────────────────────────────────────────
function Stepper({ id, value, min, max, step = 1, onChange, label }) {
  const [localValue, setLocalValue] = useState(value)

  useEffect(() => {
    setLocalValue(value)
  }, [value])

  const commitChange = (newVal) => {
    const clamped = Math.max(min, Math.min(max, newVal))
    setLocalValue(clamped)
    onChange(clamped)
  }

  const handleBlur = () => {
    const parsed = parseInt(localValue, 10)
    if (isNaN(parsed)) {
      setLocalValue(value)
    } else {
      commitChange(parsed)
    }
  }

  return (
    <div className="stepper">
      <button
        type="button"
        className="stepper-btn"
        onClick={() => commitChange(value - step)}
        aria-label={`Decrease ${label}`}
      >
        −
      </button>
      <input
        id={id}
        type="number"
        className="stepper-input"
        value={localValue}
        onChange={e => setLocalValue(e.target.value)}
        onBlur={handleBlur}
        min={min}
        max={max}
        step={step}
      />
      <button
        type="button"
        className="stepper-btn"
        onClick={() => commitChange(value + step)}
        aria-label={`Increase ${label}`}
      >
        +
      </button>
    </div>
  )
}

// ── AI Clip Rules Dialog (Native <dialog>) ───────────────────────────────────
function AnalysisSettingsDialog({ open, onClose, onApply }) {
  const { analysisSettings, setAnalysisSettings } = useEditorStore()
  const [local, setLocal] = useState({ ...analysisSettings })
  const dialogRef = useRef(null)

  useEffect(() => {
    if (open) setLocal({ ...analysisSettings })
  }, [open, analysisSettings])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (open && !dialog.open) {
      dialog.showModal()
    } else if (!open && dialog.open) {
      dialog.close()
    }
  }, [open])

  return (
    <dialog
      ref={dialogRef}
      className="settings-dialog"
      aria-labelledby="ai-settings-title"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose()
      }}
    >
      <div className="settings-dialog-inner">
        <div className="settings-panel-header">
          <div className="settings-panel-title">
            <Sliders size={15} aria-hidden="true" />
            <h1 id="ai-settings-title">AI Clip Rules</h1>
          </div>
          <button
            type="button"
            className="settings-panel-close"
            onClick={onClose}
            aria-label="Close AI clip rules"
          >
            ✕
          </button>
        </div>

        <div className="settings-panel-body">
          <div className="settings-field">
            <div className="settings-field-header">
              <label className="settings-label" htmlFor="threshold-range">Minimum Viral Score</label>
              <span className="settings-value-badge">{Math.round(local.threshold * 100)}%</span>
            </div>
            <p className="settings-hint">Higher scores pick fewer, stronger moments.</p>
            <input
              id="threshold-range"
              type="range"
              min={10}
              max={90}
              step={5}
              value={Math.round(local.threshold * 100)}
              onChange={e => setLocal(s => ({ ...s, threshold: Number(e.target.value) / 100 }))}
              className="range-input"
            />
            <div className="range-labels"><span>More clips</span><span>Selective</span></div>
          </div>

          <div className="settings-field">
            <div className="settings-field-header">
              <label className="settings-label" htmlFor="min-dur-input">Min Clip Duration</label>
              <span className="settings-value-badge">{local.minDuration}s</span>
            </div>
            <Stepper
              id="min-dur-input"
              label="minimum duration"
              value={local.minDuration}
              min={3}
              max={60}
              onChange={v => setLocal(s => ({ ...s, minDuration: v }))}
            />
          </div>

          <div className="settings-field">
            <div className="settings-field-header">
              <label className="settings-label" htmlFor="max-dur-input">Max Clip Duration</label>
              <span className="settings-value-badge">{local.maxDuration}s</span>
            </div>
            <Stepper
              id="max-dur-input"
              label="maximum duration"
              value={local.maxDuration}
              min={10}
              max={300}
              step={5}
              onChange={v => setLocal(s => ({ ...s, maxDuration: v }))}
            />
          </div>

          <div className="settings-field">
            <div className="settings-field-header">
              <label className="settings-label" htmlFor="max-shorts-input">Max Clips</label>
              <span className="settings-value-badge">{local.maxShorts}</span>
            </div>
            <Stepper
              id="max-shorts-input"
              label="maximum clips"
              value={local.maxShorts}
              min={1}
              max={20}
              onChange={v => setLocal(s => ({ ...s, maxShorts: v }))}
            />
          </div>
        </div>

        <div className="settings-panel-footer">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button
            type="button"
            className="btn btn-primary"
            autoFocus
            onClick={() => {
              setAnalysisSettings(local)
              onApply(local)
              onClose()
            }}
          >
            Apply & Find Clips
          </button>
        </div>
      </div>
    </dialog>
  )
}

const MODELS = [
  { value: 'tiny', label: 'Tiny (Fastest)' },
  { value: 'base', label: 'Base (Balanced)' },
  { value: 'small', label: 'Small (Accurate)' },
  { value: 'medium', label: 'Medium (High)' },
  { value: 'large-v3', label: 'Large-v3 (Best)' },
]

const TABS = [
  { id: 'captions', label: 'Captions', icon: BarChart3 },
  { id: 'shorts', label: 'Clips', icon: Scissors },
  { id: 'export', label: 'Export', icon: Download },
]

// ── EditorPage ───────────────────────────────────────────────────────────────
export default function EditorPage() {
  const videoRef = useRef(null)
  const autoStartedJobRef = useRef(null)
  const isResizing = useRef(false)
  const playUntilRef = useRef(null)

  const [showSettings, setShowSettings] = useState(false)
  const [timelineHeight, setTimelineHeight] = useState(210)
  const [activeTab, setActiveTab] = useState('captions')
  const [backendOnline, setBackendOnline] = useState(true)
  const [checkingBackend, setCheckingBackend] = useState(false)

  const {
    jobId, status, filename, segments, cuts,
    videoUrl, modelSize, setModelSize, setCurrentTime, setSegments, setCuts,
    setStatus, setProgress, addToast, rebuildCutsFromMarked,
    analysisSettings, appendSegment, reset,
  } = useEditorStore(useShallow(state => ({
    jobId: state.jobId,
    status: state.status,
    filename: state.filename,
    segments: state.segments,
    cuts: state.cuts,
    videoUrl: state.videoUrl,
    modelSize: state.modelSize,
    setModelSize: state.setModelSize,
    setCurrentTime: state.setCurrentTime,
    setSegments: state.setSegments,
    setCuts: state.setCuts,
    setStatus: state.setStatus,
    setProgress: state.setProgress,
    addToast: state.addToast,
    rebuildCutsFromMarked: state.rebuildCutsFromMarked,
    analysisSettings: state.analysisSettings,
    appendSegment: state.appendSegment,
    reset: state.reset,
  })))

  const hasJob = !!jobId
  const hasSegments = segments.length > 0
  const hasCuts = cuts.length > 0
  const isBusy = ['uploading', 'transcribing', 'correcting', 'analyzing', 'exporting'].includes(status)

  // Poll backend health so users see clear engine status instead of silent failures
  const verifyBackend = useCallback(async () => {
    setCheckingBackend(true)
    const ok = await checkHealth()
    setBackendOnline(ok)
    setCheckingBackend(false)
    return ok
  }, [])

  useEffect(() => {
    let active = true
    let timer = null

    const loop = async () => {
      const ok = await checkHealth()
      if (!active) return
      setBackendOnline(ok)
      timer = setTimeout(loop, ok ? 15000 : 2500)
    }

    loop()
    return () => {
      active = false
      if (timer) clearTimeout(timer)
    }
  }, [])

  // Auto-pause video at end of previewed cut
  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    const onTime = () => {
      if (playUntilRef.current !== null && video.currentTime >= playUntilRef.current) {
        video.pause()
        playUntilRef.current = null
      }
    }
    video.addEventListener('timeupdate', onTime)
    return () => video.removeEventListener('timeupdate', onTime)
  }, [videoUrl])

  // Spacebar toggles play/pause when not typing
  useEffect(() => {
    const onKey = (e) => {
      const tag = e.target?.tagName?.toLowerCase()
      if (tag === 'input' || tag === 'textarea' || e.target?.isContentEditable) return
      if (e.code === 'Space' && videoRef.current) {
        e.preventDefault()
        videoRef.current.paused ? videoRef.current.play() : videoRef.current.pause()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // ── Pipeline steps ───────────────────────────────────────────────────────
  const runTranscription = useCallback(async () => {
    if (!jobId) return false
    setStatus('transcribing')
    setProgress('transcription', 5, 'Starting transcription…')
    setActiveTab('captions')

    const es = openEventStream(jobId, (ev) => {
      if (ev.step === 'transcription') {
        if (ev.progress >= 0) {
          setProgress('transcription', ev.progress, ev.message)
        } else if (ev.message) {
          useEditorStore.setState(s => ({
            progress: { ...s.progress, message: ev.message }
          }))
        }
      } else if (ev.step === 'transcription_segment' && ev.segment) {
        appendSegment(ev.segment)
      }
    }, () => {
      setProgress('transcription', -1, 'Reconnecting to AI engine…')
    })

    try {
      await transcribeJob(jobId, { modelSize })
      const job = await pollJobUntil(
        jobId,
        j => ['transcribed', 'error'].includes(j.status)
      )
      if (job.status !== 'transcribed') throw new Error(job.error || 'Transcription failed')
      const seg = await getSegments(jobId)
      setSegments(seg.segments || [])
      setStatus('transcribed')
      addToast('success', `Captions ready — ${seg.segments?.length || 0} lines`)
      return true
    } catch (err) {
      addToast('error', `Transcription failed: ${err.message}`)
      setStatus('error')
      return false
    } finally {
      es.close()
    }
  }, [jobId, modelSize, setStatus, setProgress, addToast, setSegments, appendSegment])

  // Auto-start transcription once per uploaded job
  useEffect(() => {
    if (jobId && status === 'uploaded' && !hasSegments && autoStartedJobRef.current !== jobId) {
      autoStartedJobRef.current = jobId
      runTranscription()
    }
  }, [jobId, status, hasSegments, runTranscription])

  const runCorrection = useCallback(async () => {
    if (!jobId || !useEditorStore.getState().segments.length) return false
    setStatus('correcting')
    setProgress('correction', 10, 'Cleaning captions…')

    const es = openEventStream(jobId, (ev) => {
      if (ev.step === 'correction') setProgress('correction', ev.progress, ev.message)
    })

    try {
      await correctJob(jobId)
      const job = await pollJobUntil(
        jobId,
        j => ['corrected', 'error'].includes(j.status)
      )
      if (job.status !== 'corrected') throw new Error(job.error || 'Correction failed')
      const seg = await getSegments(jobId)
      setSegments(seg.segments || [])
      setStatus('corrected')
      addToast('success', `${job.corrections_made || 0} caption cleanup edits applied`)
      return true
    } catch (err) {
      addToast('error', `Caption cleanup failed: ${err.message}`)
      setStatus('error')
      return false
    } finally {
      es.close()
    }
  }, [jobId, setStatus, setProgress, addToast, setSegments])

  const runAnalysis = useCallback(async (settings = analysisSettings) => {
    if (!jobId || !useEditorStore.getState().segments.length) return false
    setStatus('analyzing')
    setProgress('analysis', 10, 'Scoring impactful moments…')

    const es = openEventStream(jobId, (ev) => {
      if (ev.step === 'analysis') setProgress('analysis', ev.progress, ev.message)
    })

    try {
      await analyzeJob(jobId, {
        impactThreshold: settings.threshold,
        minDuration: settings.minDuration,
        maxDuration: settings.maxDuration,
        maxShorts: settings.maxShorts,
      })
      const job = await pollJobUntil(
        jobId,
        j => ['analyzed', 'error'].includes(j.status)
      )
      if (job.status !== 'analyzed') throw new Error(job.error || 'Analysis failed')
      const seg = await getSegments(jobId)
      setSegments(seg.segments || [])
      setCuts(job.cuts || [])
      setStatus('analyzed')
      setActiveTab('shorts')
      addToast('success', `Found ${job.cuts?.length || 0} short clip(s)`)
      return true
    } catch (err) {
      addToast('error', `Clip analysis failed: ${err.message}`)
      setStatus('error')
      return false
    } finally {
      es.close()
    }
  }, [jobId, analysisSettings, setStatus, setProgress, addToast, setSegments, setCuts])

  // Single guided action: clean captions (if not yet cleaned) + find viral clips
  const runSmartFindClips = useCallback(async () => {
    if (!jobId || isBusy) return
    if (!useEditorStore.getState().segments.length) {
      const ok = await runTranscription()
      if (!ok) return
    }
    if (useEditorStore.getState().status === 'transcribed') {
      await runCorrection()
    }
    await runAnalysis()
  }, [jobId, isBusy, runTranscription, runCorrection, runAnalysis])

  const handleSyncCuts = useCallback(async () => {
    rebuildCutsFromMarked()
    const nextCuts = useEditorStore.getState().cuts
    if (jobId) {
      try { await updateCuts(jobId, nextCuts) } catch (_) {}
    }
    if (nextCuts.length > 0) {
      setActiveTab('shorts')
    }
    addToast('info', `Synced ${nextCuts.length} clip(s) from checked captions`)
  }, [rebuildCutsFromMarked, jobId, addToast])

  const handleSeek = useCallback((time, endTime = null) => {
    if (videoRef.current) {
      videoRef.current.currentTime = time
      if (endTime) {
        playUntilRef.current = endTime
        videoRef.current.play().catch(e => console.error('Play error:', e))
      } else {
        playUntilRef.current = null
      }
    }
    setCurrentTime(time)
  }, [setCurrentTime])

  const handleNewVideo = useCallback(() => {
    if (isBusy) return
    autoStartedJobRef.current = null
    setActiveTab('captions')
    reset()
  }, [isBusy, reset])

  // Timeline drag resize
  const handleMouseDown = useCallback(() => {
    isResizing.current = true
    document.body.style.cursor = 'ns-resize'
  }, [])

  useEffect(() => {
    const handleMouseMove = (e) => {
      if (!isResizing.current) return
      const newHeight = window.innerHeight - e.clientY
      setTimelineHeight(Math.max(140, Math.min(newHeight, window.innerHeight * 0.58)))
    }
    const handleMouseUp = () => {
      isResizing.current = false
      document.body.style.cursor = ''
    }
    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    return () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }
  }, [])

  // Keyboard arrow navigation for workspace tabs
  const handleTabKeyDown = (e, idx) => {
    let nextIdx = null
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % TABS.length
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + TABS.length) % TABS.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = TABS.length - 1

    if (nextIdx !== null) {
      e.preventDefault()
      const nextTab = TABS[nextIdx]
      setActiveTab(nextTab.id)
      document.getElementById(`tab-${nextTab.id}`)?.focus()
    }
  }

  const workflowSteps = [
    {
      num: 1,
      label: 'Import',
      done: hasJob,
      active: !hasJob,
      onClick: null,
    },
    {
      num: 2,
      label: 'Captions',
      done: hasSegments,
      active: hasJob && activeTab === 'captions',
      onClick: hasJob ? () => setActiveTab('captions') : null,
    },
    {
      num: 3,
      label: 'Clips',
      done: hasCuts,
      active: hasJob && activeTab === 'shorts',
      onClick: hasJob ? () => setActiveTab('shorts') : null,
    },
    {
      num: 4,
      label: 'Export',
      done: status === 'exported',
      active: hasJob && activeTab === 'export',
      onClick: hasJob ? () => setActiveTab('export') : null,
    },
  ]

  // Single obvious Primary CTA beneath the video player
  const renderPrimaryVideoAction = () => {
    if (isBusy) {
      return (
        <div className="bar-busy-pill" role="status">
          <div className="spinner" aria-hidden="true" />
          <span>Working…</span>
        </div>
      )
    }
    if (!hasSegments) {
      return (
        <button type="button" className="btn btn-primary" onClick={runTranscription}>
          <Sparkles size={15} aria-hidden="true" />
          Generate Captions
        </button>
      )
    }
    if (!hasCuts) {
      return (
        <button type="button" className="btn btn-primary" onClick={runSmartFindClips}>
          <Scissors size={15} aria-hidden="true" />
          Find Best Clips
          <ArrowRight size={15} aria-hidden="true" />
        </button>
      )
    }
    if (activeTab !== 'export') {
      return (
        <button type="button" className="btn btn-success" onClick={() => setActiveTab('export')}>
          <Download size={15} aria-hidden="true" />
          Export {cuts.length} Clip{cuts.length !== 1 ? 's' : ''}
          <ArrowRight size={15} aria-hidden="true" />
        </button>
      )
    }
    return null
  }

  return (
    <div className="editor-page">
      {/* Topbar */}
      <header className="editor-topbar">
        <div className="topbar-left">
          <div className="topbar-logo">
            <img src="./logo.png" alt="ShapCut" className="topbar-logo-img" />
            <span>ShapCut</span>
          </div>
          {hasJob && (
            <>
              <span className="topbar-divider" aria-hidden="true" />
              <span className="topbar-filename" title={filename}>{filename}</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={handleNewVideo}
                disabled={isBusy}
                title="Open a different video"
              >
                <FolderPlus size={13} aria-hidden="true" />
                New Video
              </button>
            </>
          )}
        </div>

        {/* Always-clear 4-Step Progress Bar */}
        <nav className="workflow-stepper" aria-label="Editing steps">
          {workflowSteps.map((s, i) => {
            const Tag = s.onClick ? 'button' : 'div'
            return (
              <div key={s.label} className="wf-item">
                <Tag
                  type={s.onClick ? 'button' : undefined}
                  onClick={s.onClick || undefined}
                  className={`wf-pill ${s.active ? 'active' : ''} ${s.done ? 'done' : ''} ${s.onClick ? 'clickable' : ''}`}
                >
                  <span className="wf-num" aria-hidden="true">
                    {s.done && !s.active ? <Check size={11} strokeWidth={3} /> : s.num}
                  </span>
                  <span>{s.label}</span>
                </Tag>
                {i < workflowSteps.length - 1 && <span className="wf-sep" aria-hidden="true" />}
              </div>
            )
          })}
        </nav>

        <div className="topbar-right">
          <button
            type="button"
            className={`engine-status-pill ${backendOnline ? 'online' : 'offline'}`}
            onClick={verifyBackend}
            title={backendOnline ? 'Local AI engine is running' : 'Click to retry connection'}
          >
            <span className="engine-dot" aria-hidden="true" />
            <span>{checkingBackend ? 'Checking…' : backendOnline ? 'AI Ready' : 'AI Offline'}</span>
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => window.dispatchEvent(new Event('trigger-app-tour'))}
            aria-label="Open quick walkthrough"
          >
            <HelpCircle size={14} aria-hidden="true" />
            Guide
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="editor-main">
        {!hasJob ? (
          <section className="import-stage animate-fade-in" aria-labelledby="import-heading">
            <div className="import-left">
              <VideoUploader />
            </div>

            <div className="import-right">
              <div className="import-hero">
                <h1 id="import-heading">Create short clips from any video</h1>
                <p>100% local processing on your PC — your footage never leaves your device.</p>
              </div>

              {!backendOnline && (
                <div className="import-backend-alert" role="status">
                  <AlertCircle size={15} aria-hidden="true" />
                  <span>Local AI engine is starting or offline (port 8000).</span>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={verifyBackend}>
                    Retry
                  </button>
                </div>
              )}

              <div className="import-guide-card">
                <div className="import-card-title">How it works</div>
                <ol className="import-steps-list">
                  <li>
                    <span className="iss-num">1</span>
                    <div className="iss-copy">
                      <strong>Add a video</strong>
                      <span>Drop an MP4, MOV, MKV, AVI, or WebM file</span>
                    </div>
                  </li>
                  <li>
                    <span className="iss-num">2</span>
                    <div className="iss-copy">
                      <strong>Review captions</strong>
                      <span>Whisper transcribes speech locally</span>
                    </div>
                  </li>
                  <li>
                    <span className="iss-num">3</span>
                    <div className="iss-copy">
                      <strong>Pick best clips</strong>
                      <span>AI scores highlights; trim on the timeline</span>
                    </div>
                  </li>
                  <li>
                    <span className="iss-num">4</span>
                    <div className="iss-copy">
                      <strong>Export shorts</strong>
                      <span>Save 16:9 or 9:16 vertical clips</span>
                    </div>
                  </li>
                </ol>
              </div>

              <div className="import-config-card">
                <div className="import-config-row">
                  <div className="import-config-copy">
                    <span className="import-config-label">Caption accuracy</span>
                    <span className="import-config-hint">Tiny is fastest; Large-v3 is best for noisy audio</span>
                  </div>
                  <Dropdown
                    value={modelSize}
                    onChange={setModelSize}
                    options={MODELS}
                    className="import-model-dropdown"
                  />
                </div>
              </div>
            </div>
          </section>
        ) : (
          <div className="workspace-shell animate-fade-in">
            <div className="workspace-top">
              {/* LEFT: Video Preview + Clean Step Action Bar */}
              <div className="video-area">
                <div className="video-wrap">
                  {videoUrl ? (
                    <VideoPlayer
                      ref={videoRef}
                      src={videoUrl}
                      className="video-player"
                      onLoadedMetadata={(e) => {
                        useEditorStore.getState().setDuration(e.target.duration)
                      }}
                    />
                  ) : (
                    <div className="video-placeholder">
                      <Film size={36} aria-hidden="true" />
                      <p>Video preview unavailable</p>
                    </div>
                  )}
                </div>

                <div className="video-action-bar">
                  <div className="bar-controls-left">
                    <div className="bar-control">
                      <span className="bar-label">Model</span>
                      <Dropdown
                        value={modelSize}
                        onChange={setModelSize}
                        options={MODELS}
                        className="bar-dropdown"
                      />
                    </div>

                    {hasSegments && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={runTranscription}
                        disabled={isBusy}
                        title="Re-run speech transcription with selected model"
                      >
                        <RefreshCw size={13} aria-hidden="true" />
                        Re-transcribe
                      </button>
                    )}

                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setShowSettings(true)}
                      disabled={isBusy}
                    >
                      <Sliders size={13} aria-hidden="true" />
                      Clip Rules
                    </button>
                  </div>

                  <div className="bar-controls-right">
                    {renderPrimaryVideoAction()}
                  </div>
                </div>
              </div>

              {/* RIGHT: Step-Focused Panel */}
              <aside className="cuts-area" aria-label="Editing controls">
                <div className="panel-header">
                  <div className="right-tabs" role="tablist" aria-label="Workspace sections">
                    {TABS.map((tab, idx) => {
                      const Icon = tab.icon
                      const isSelected = activeTab === tab.id
                      return (
                        <button
                          key={tab.id}
                          id={`tab-${tab.id}`}
                          type="button"
                          role="tab"
                          aria-selected={isSelected}
                          tabIndex={isSelected ? 0 : -1}
                          className="right-tab"
                          onClick={() => setActiveTab(tab.id)}
                          onKeyDown={(e) => handleTabKeyDown(e, idx)}
                        >
                          <Icon size={14} aria-hidden="true" />
                          <span>{tab.label}</span>
                          {tab.id === 'shorts' && hasCuts && (
                            <span className="cuts-badge">{cuts.length}</span>
                          )}
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div
                  className="cuts-list-wrap"
                  role="tabpanel"
                  aria-labelledby={`tab-${activeTab}`}
                >
                  {activeTab === 'captions' && (
                    <div className="tab-pane">
                      {!hasSegments ? (
                        status === 'transcribing' ? (
                          <div className="empty-state">
                            <div className="spinner" style={{ width: 28, height: 28 }} aria-hidden="true" />
                            <h3>Transcribing audio…</h3>
                            <p>Live captions will appear here as they are detected.</p>
                          </div>
                        ) : (
                          <div className="empty-state">
                            <BarChart3 size={32} className="empty-state-icon" aria-hidden="true" />
                            <h3>No captions yet</h3>
                            <p>Generate captions from your video speech to get started.</p>
                            <button
                              type="button"
                              className="btn btn-primary"
                              onClick={runTranscription}
                              disabled={isBusy}
                            >
                              <Sparkles size={15} aria-hidden="true" />
                              Generate Captions
                            </button>
                          </div>
                        )
                      ) : (
                        <>
                          <div className="step-guidance-banner">
                            <div className="sg-text">
                              <strong>{hasCuts ? 'Captions ready' : 'Next step: Find best clips'}</strong>
                              <span>
                                {hasCuts
                                  ? 'Edit text or check lines below, then sync to update clips.'
                                  : 'Review or edit lines below, then let AI pick highlights.'}
                              </span>
                            </div>
                            <div className="sg-actions">
                              {!hasCuts ? (
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  onClick={runSmartFindClips}
                                  disabled={isBusy}
                                >
                                  <Scissors size={13} aria-hidden="true" />
                                  Find Clips
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={handleSyncCuts}
                                  disabled={isBusy}
                                  title="Rebuild clips from checked caption lines"
                                >
                                  <Plus size={13} aria-hidden="true" />
                                  Sync Checked
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                onClick={runCorrection}
                                disabled={isBusy}
                                title="Fix grammar and punctuation in captions"
                              >
                                <CheckCheck size={13} aria-hidden="true" />
                                Clean
                              </button>
                            </div>
                          </div>

                          <div className="tab-scroll-body">
                            <TranscriptEditor videoRef={videoRef} />
                          </div>
                        </>
                      )}
                    </div>
                  )}

                  {activeTab === 'shorts' && (
                    <div className="tab-pane">
                      {!hasSegments ? (
                        <div className="empty-state">
                          <Scissors size={32} className="empty-state-icon" aria-hidden="true" />
                          <h3>Captions needed first</h3>
                          <p>Step 2 generates captions before ShapCut picks the best clips.</p>
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={runSmartFindClips}
                            disabled={isBusy}
                          >
                            <Sparkles size={15} aria-hidden="true" />
                            Generate Captions &amp; Find Clips
                          </button>
                        </div>
                      ) : !hasCuts ? (
                        status === 'analyzing' || status === 'correcting' ? (
                          <div className="empty-state">
                            <div className="spinner" style={{ width: 28, height: 28 }} aria-hidden="true" />
                            <h3>Finding best moments…</h3>
                            <p>Scoring speech pace, hooks, and content density.</p>
                          </div>
                        ) : (
                          <div className="empty-state">
                            <Scissors size={32} className="empty-state-icon" aria-hidden="true" />
                            <h3>Ready to find clips</h3>
                            <p>Let AI pick the top moments automatically, or adjust Clip Rules.</p>
                            <div className="empty-actions">
                              <button
                                type="button"
                                className="btn btn-primary"
                                onClick={runSmartFindClips}
                                disabled={isBusy}
                              >
                                <Scissors size={15} aria-hidden="true" />
                                Find Best Clips
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                onClick={() => setShowSettings(true)}
                              >
                                <Sliders size={13} aria-hidden="true" />
                                Clip Rules
                              </button>
                            </div>
                          </div>
                        )
                      ) : (
                        <>
                          <div className="step-guidance-banner">
                            <div className="sg-text">
                              <strong>{cuts.length} clip{cuts.length !== 1 ? 's' : ''} selected</strong>
                              <span>Preview or trim times below, then export.</span>
                            </div>
                            <div className="sg-actions">
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                onClick={() => runAnalysis()}
                                disabled={isBusy}
                                title="Re-run clip detection"
                              >
                                <RefreshCw size={13} aria-hidden="true" />
                                Re-pick
                              </button>
                              <button
                                type="button"
                                className="btn btn-success btn-sm"
                                onClick={() => setActiveTab('export')}
                              >
                                Export
                                <ArrowRight size={13} aria-hidden="true" />
                              </button>
                            </div>
                          </div>

                          <div className="tab-scroll-body shorts-list">
                            {cuts.map((cut, i) => (
                              <SegmentCard
                                key={i}
                                cut={cut}
                                index={i}
                                onSeek={handleSeek}
                              />
                            ))}
                          </div>
                        </>
                      )}
                    </div>
                  )}

                  {activeTab === 'export' && (
                    <div className="tab-pane tab-scroll-body export-pane-pad">
                      <ExportPanel />
                    </div>
                  )}
                </div>
              </aside>
            </div>

            {/* BOTTOM: Resizable Timeline */}
            <div
              className="timeline-resizer"
              onMouseDown={handleMouseDown}
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize timeline"
            />
            <div className="workspace-bottom" style={{ height: timelineHeight }}>
              <Timeline videoRef={videoRef} />
            </div>
          </div>
        )}
      </main>

      <ProgressModal />
      <ToastContainer />
      <AnalysisSettingsDialog
        open={showSettings}
        onClose={() => setShowSettings(false)}
        onApply={(s) => runAnalysis(s)}
      />
    </div>
  )
}
