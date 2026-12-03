/**
 * ProgressModal — Compact floating progress card shown during active AI/FFmpeg tasks.
 */
import { useEffect, useRef, useState } from 'react'
import useEditorStore from '../store/editorStore'
import './ProgressModal.css'

const STEP_LABELS = {
  transcription: 'Transcribing speech',
  correction: 'Cleaning captions',
  analysis: 'Finding best clips',
  export: 'Rendering short clips',
}

export default function ProgressModal() {
  const { status, progress } = useEditorStore()
  const activeSteps = ['transcribing', 'correcting', 'analyzing', 'exporting']
  const isActive = activeSteps.includes(status)

  const stepRef = useRef(progress.step)
  const startRef = useRef(Date.now())
  const [etaStr, setEtaStr] = useState('')

  const pct = Math.max(0, Math.min(100, progress.pct || 0))

  useEffect(() => {
    if (!isActive) {
      setEtaStr('')
      return
    }

    if (progress.step !== stepRef.current) {
      stepRef.current = progress.step
      startRef.current = Date.now()
      setEtaStr('')
      return
    }

    if (pct > 5 && pct < 100) {
      const elapsedMs = Date.now() - startRef.current
      const msPerPct = elapsedMs / pct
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
  }, [progress.step, pct, isActive])

  if (!isActive) return null

  const label = STEP_LABELS[progress.step] || progress.step || 'Processing…'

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
        </div>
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
      </div>
    </aside>
  )
}
