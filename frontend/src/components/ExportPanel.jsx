/**
 * ExportPanel — Clean step-4 export controls and download links.
 */
import { useState } from 'react'
import { Download, Film, FileText, CheckCircle, RectangleHorizontal, RectangleVertical, Sparkles } from 'lucide-react'
import useEditorStore from '../store/editorStore'
import Dropdown from './Dropdown'
import { exportJob, getExportUrl, getSrtUrl, openEventStream, pollJobUntil, resolveApiUrl } from '../api/client'
import './ExportPanel.css'

// ── Completion notification (shared pattern) ───────────────────────────────
let notifiedExportJobId = null

function notifyExportDone(jobId, message) {
  if (notifiedExportJobId === jobId) return
  notifiedExportJobId = jobId
  document.title = `✅ ${message} — ShapCut`
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    new Notification('ShapCut', { body: message, icon: '/logo.png' })
  } else if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
    Notification.requestPermission().then(perm => {
      if (perm === 'granted') {
        new Notification('ShapCut', { body: message, icon: '/logo.png' })
      }
    })
  }
}

const ASPECT_OPTIONS = [
  { value: 'horizontal', label: '16:9', sub: 'Original', icon: RectangleHorizontal },
  { value: 'vertical', label: '9:16', sub: 'Center crop', icon: RectangleVertical },
  { value: 'vertical-ai', label: '9:16 AI', sub: 'Face track', icon: Sparkles },
]

export default function ExportPanel() {
  const {
    jobId, cuts, exportFiles, exportSettings, setExportSettings,
    setExportFiles, setStatus, setProgress, setProgressMessage, beginProgress, addToast,
  } = useEditorStore()
  const [exporting, setExporting] = useState(false)

  const canExport = !!jobId && cuts.length > 0

  const handleExport = async () => {
    if (!canExport || exporting) return
    setExporting(true)
    setStatus('exporting')
    beginProgress('export', 2, 'Starting export…', 'export')

    let stream = null
    try {
      // Reset server progress before connecting so the first snapshot can
      // never be a stale terminal event from a previous export.
      await exportJob(jobId, {
        outputFormat: exportSettings.format,
        burnSubtitles: exportSettings.burnSubtitles,
        crf: exportSettings.crf,
        exportIndividual: exportSettings.exportIndividual,
        exportMerged: exportSettings.exportMerged,
        aspect_ratio: exportSettings.aspectRatio,
      })

      stream = openEventStream(jobId, (event) => {
        if (event.step === 'export' && event.progress >= 0) {
          setProgress('export', event.progress, event.message, event.stage)
        }
      }, () => setProgressMessage('Reconnecting to the local engine…'))

      const job = await pollJobUntil(
        jobId,
        j => ['exported', 'error'].includes(j.status),
        { interval: 1000, timeout: 2 * 60 * 60 * 1000 }
      )
      if (job.status === 'exported') {
        setExportFiles(job.export_files || [])
        setStatus('exported')
        addToast('success', `Exported ${job.export_files?.length || 0} file(s)`)
        setProgress('export', 100, 'Done')
        notifyExportDone(jobId, `Exported ${job.export_files?.length || 0} file(s)`)

        if (job.zip_url) {
          const link = document.createElement('a')
          link.href = resolveApiUrl(job.zip_url)
          link.download = ''
          document.body.appendChild(link)
          link.click()
          document.body.removeChild(link)
        }
      }
    } catch (err) {
      addToast('error', `Export failed: ${err.message}`)
      setStatus('error')
    } finally {
      setExporting(false)
      if (stream) stream.close()
    }
  }

  return (
    <div className="export-panel">
      {/* Aspect Ratio */}
      <div className="export-field">
        <span className="label">Framing</span>
        <div className="aspect-grid" role="radiogroup" aria-label="Aspect ratio">
          {ASPECT_OPTIONS.map((opt) => {
            const Icon = opt.icon
            const selected = exportSettings.aspectRatio === opt.value
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`aspect-card ${selected ? 'selected' : ''}`}
                onClick={() => setExportSettings({ aspectRatio: opt.value })}
              >
                <Icon size={16} aria-hidden="true" />
                <span className="aspect-title">{opt.label}</span>
                <span className="aspect-sub">{opt.sub}</span>
              </button>
            )
          })}
        </div>
      </div>

      {/* Format */}
      <div className="export-field">
        <label className="label" htmlFor="export-format">Format</label>
        <Dropdown
          value={exportSettings.format}
          onChange={format => setExportSettings({ format })}
          options={[
            { value: 'mp4', label: 'MP4 (H.264)' },
            { value: 'mov', label: 'MOV (H.264)' },
            { value: 'webm', label: 'WebM (VP9)' },
          ]}
        />
      </div>

      {/* Quality */}
      <div className="export-field">
        <div className="export-field-row">
          <label className="label" htmlFor="export-crf" style={{ marginBottom: 0 }}>Quality</label>
          <span className="export-crf-badge">CRF {exportSettings.crf}</span>
        </div>
        <input
          id="export-crf"
          type="range"
          min={15}
          max={35}
          step={1}
          value={exportSettings.crf}
          onChange={e => setExportSettings({ crf: Number(e.target.value) })}
          className="range-input"
        />
        <div className="range-labels">
          <span>Higher quality</span>
          <span>Smaller file</span>
        </div>
      </div>

      {/* Options */}
      <div className="export-options">
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={exportSettings.burnSubtitles}
            onChange={e => setExportSettings({ burnSubtitles: e.target.checked })}
          />
          <span>Burn subtitles into video</span>
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={exportSettings.exportIndividual}
            onChange={e => setExportSettings({ exportIndividual: e.target.checked })}
          />
          <span>Save each clip separately</span>
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={exportSettings.exportMerged}
            onChange={e => setExportSettings({ exportMerged: e.target.checked })}
          />
          <span>Combine into one merged short</span>
        </label>
      </div>

      {/* Export button */}
      <button
        type="button"
        className="btn btn-success w-full export-cta-btn"
        onClick={handleExport}
        disabled={!canExport || exporting}
      >
        {exporting ? (
          <><div className="spinner" aria-hidden="true" /> Rendering…</>
        ) : (
          <><Film size={16} aria-hidden="true" /> Export {cuts.length} Clip{cuts.length !== 1 ? 's' : ''}</>
        )}
      </button>

      {!canExport && (
        <p className="export-hint">
          {!jobId ? 'Open a video first.' : 'Run "Find Best Clips" or mark lines in Captions first.'}
        </p>
      )}

      {/* Download links */}
      {exportFiles.length > 0 && (
        <div className="export-downloads">
          <div className="export-section-title">
            <CheckCircle size={14} style={{ color: 'var(--color-green)' }} aria-hidden="true" />
            <span>Ready to Download</span>
          </div>
          {exportFiles.map(filename => (
            <a
              key={filename}
              href={getExportUrl(jobId, filename)}
              download={filename}
              className="download-link"
            >
              <Download size={14} aria-hidden="true" />
              <span>{filename}</span>
            </a>
          ))}

          <a
            href={getSrtUrl(jobId)}
            download={`${jobId}_subtitles.srt`}
            className="download-link srt"
          >
            <FileText size={14} aria-hidden="true" />
            <span>Download SRT Subtitles</span>
          </a>
        </div>
      )}
    </div>
  )
}
