/**
 * ProgressModal — Compact floating progress card shown during active AI/FFmpeg tasks.
 */
import { useEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import useEditorStore from '../store/editorStore'
import { cancelJob } from '../api/client'
import './ProgressModal.css'

const STEP_LABELS = {
  transcription: 'Transcribing speech',
  correction: 'Cleaning captions',
  analysis: 'Finding best clips',
  export: 'Rendering short clips',
}

const TRANSCRIPTION_STAGES = [
  { id: 'audio', label: 'Audio' },
  { id: 'model', label: 'Model' },
  { id: 'load', label: 'Load' },
  { id: 'speech', label: 'Speech' },
  { id: 'save', label: 'Save' },
]

const STAGE_INDEX = {
  prepare: 0,
  extract: 0,
  waveform: 0,
  download: 1,
  load: 2,
  transcribe: 3,
  save: 4,
  done: 4,
}

export default function ProgressModal() {
  const { status, progress, jobId } = useEditorStore()
  const activeSteps = ['transcribing', 'correcting', 'analyzing', 'exporting']
  const isActive = activeSteps.includes(status)
  const canCancel = isActive

  const stageRef = useRef(progress.stage)
  const stageStartRef = useRef(Date.now())
  const speechStartRef = useRef(0)
  const [etaStr, setEtaStr] = useState('')
  const [now, setNow] = useState(Date.now())
  const [cancelRequested, setCancelRequested] = useState(false)
  const [cancelError, setCancelError] = useState('')
  const [collapsed, setCollapsed] = useState(false)
  const wasActiveRef = useRef(false)

  const pct = Math.max(0, Math.min(100, progress.pct || 0))

  useEffect(() => {
    if (!isActive) {
      setEtaStr('')
      setCancelRequested(false)
      setCancelError('')
      speechStartRef.current = 0
      return
    }
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 3000)
    return () => clearInterval(timer)
  }, [isActive])

  // Expand again whenever a new task starts.
  useEffect(() => {
    if (isActive && !wasActiveRef.current) setCollapsed(false)
    wasActiveRef.current = isActive
  }, [isActive])

  useEffect(() => {
    if (progress.stage !== stageRef.current) {
      stageRef.current = progress.stage
      stageStartRef.current = Date.now()
      speechStartRef.current = 0
      setEtaStr('')
      return
    }

    // Only estimate during the actual speech pass. The engine may spend a
    // while pre-scanning long audio at 66%, so start the clock on the first
    // real caption rather than when the speech stage begins.
    if (progress.stage === 'transcribe' && pct > 66 && pct < 100) {
      if (!speechStartRef.current) speechStartRef.current = Date.now()
      const elapsedMs = Date.now() - speechStartRef.current
      const msPerPct = elapsedMs / Math.max(1, pct - 66)
      const msRemaining = msPerPct * (100 - pct)
      if (msRemaining > 0 && msRemaining < 3600000) {
        const totalSecs = Math.floor(msRemaining / 1000)
        const m = Math.floor(totalSecs / 60)
        const s = totalSecs % 60
        setEtaStr(m > 0 ? `~${m}m ${s}s left` : `~${s}s left`)
      }
    } else if (pct >= 100) {
      setEtaStr('')
    }
  }, [progress.stage, pct, isActive])

  if (!isActive) return null

  const label = STEP_LABELS[progress.step] || progress.step || 'Processing…'
  const idleSeconds = progress.updatedAt ? Math.floor((now - progress.updatedAt) / 1000) : 0
  const stalled = isActive && (progress.stalled || (progress.updatedAt > 0 && idleSeconds >= 45))

  const activeStage = STAGE_INDEX[progress.stage] ?? -1

  const handleCancel = async () => {
    if (!jobId || cancelRequested) return
    setCancelRequested(true)
    setCancelError('')
    try {
      await cancelJob(jobId)
    } catch (err) {
      setCancelRequested(false)
      setCancelError(err.message || 'Could not cancel')
    }
  }

  if (collapsed) {
    return (
      <aside className="progress-widget-container" aria-label="Task progress">
        <button
          type="button"
          className="progress-mini"
          onClick={() => setCollapsed(false)}
          title={`${label} — ${pct.toFixed(0)}% (click to expand)`}
        >
          <div className="spinner" aria-hidden="true" />
          <span>{pct.toFixed(0)}%</span>
        </button>
      </aside>
    )
  }

  return (
    <aside className="progress-widget-container" aria-label="Task progress">
      <div className="modal-card animate-fade-in">
        <div className="widget-header">
          <div className="spinner" aria-hidden="true" />
          <div className="widget-title-group">
            <h3 className="modal-title">{label}</h3>
            <p className="modal-message" role="status" aria-live="polite">
              {progress.message || 'Working locally…'}
            </p>
          </div>
          <button
            type="button"
            className="modal-hide-btn"
            onClick={() => setCollapsed(true)}
            aria-label="Hide progress"
            title="Hide progress"
          >
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        </div>

        {progress.step === 'transcription' && activeStage >= 0 && (
          <ol className="modal-stages" aria-label="Transcription stages">
            {TRANSCRIPTION_STAGES.map((stage, idx) => (
              <li
                key={stage.id}
                className={`modal-stage ${idx < activeStage ? 'done' : ''} ${idx === activeStage ? 'active' : ''}`}
                aria-current={idx === activeStage ? 'step' : undefined}
              >
                <span className="modal-stage-dot" aria-hidden="true" />
                {stage.label}
              </li>
            ))}
          </ol>
        )}

        <progress
          className="native-progress"
          max={100}
          value={pct > 0 ? pct : undefined}
          aria-label={label}
        />
        <div className="modal-meta-row">
          <span className="modal-pct">{pct.toFixed(0)}%</span>
          {etaStr && <span className="modal-eta">{etaStr}</span>}
        </div>

        {stalled && (
          <p className="modal-warning" role="alert">
            No progress for {idleSeconds}s. The engine may be stuck — cancel to stop
            it, then retry.
          </p>
        )}

        {cancelError && <p className="modal-error" role="alert">{cancelError}</p>}

        {canCancel && (
          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm modal-cancel"
              onClick={handleCancel}
              disabled={cancelRequested}
            >
              {cancelRequested ? 'Cancelling…' : `Cancel ${label}`}
            </button>
          </div>
        )}
      </div>
    </aside>
  )
}
