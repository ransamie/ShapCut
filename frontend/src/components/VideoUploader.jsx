/**
 * VideoUploader — Minimalist desktop drag-and-drop video loader.
 */
import { useState, useRef, useCallback } from 'react'
import { Upload, Film, AlertCircle, FolderOpen, ChevronRight } from 'lucide-react'
import useEditorStore from '../store/editorStore'
import { uploadVideo, uploadVideoFromPath, resolveApiUrl } from '../api/client'
import './VideoUploader.css'

const ACCEPTED = [
  'video/mp4', 'video/quicktime', 'video/x-msvideo',
  'video/x-matroska', 'video/webm', 'video/x-m4v', 'video/x-flv',
]

export default function VideoUploader({ onUploadComplete }) {
  const [dragging, setDragging] = useState(false)
  const [error, setError] = useState(null)
  const [uploading, setUploading] = useState(false)
  const [uploadPct, setUploadPct] = useState(0)
  const [pathInput, setPathInput] = useState('')
  const inputRef = useRef(null)
  const { setJob, setVideoUrl, setStatus, addToast } = useEditorStore()

  const handleFile = useCallback(async (file) => {
    setError(null)
    if (!file) return
    if (!ACCEPTED.includes(file.type) && !file.name.match(/\.(mp4|mov|avi|mkv|webm|m4v|flv)$/i)) {
      setError('Unsupported format. Please select an MP4, MOV, AVI, MKV, or WebM video.')
      return
    }

    setUploading(true)
    setStatus('uploading')
    try {
      let result
      let absolutePath = file._electronPath || file.path

      try {
        if (!absolutePath && window.require) {
          const electron = window.require('electron')
          if (electron?.webUtils) {
            absolutePath = electron.webUtils.getPathForFile(file)
          }
        }
      } catch (e) {
        console.error('Electron path lookup failed:', e)
      }

      if (absolutePath) {
        result = await uploadVideoFromPath(absolutePath)
        const fileUrl = 'file:///' + absolutePath.replace(/\\/g, '/')
        setVideoUrl(fileUrl)
        addToast('success', `"${file.name}" ready`)
      } else {
        const progress = setInterval(() => {
          setUploadPct(p => Math.min(p + 10, 85))
        }, 200)
        result = await uploadVideo(file)
        clearInterval(progress)
        setUploadPct(100)
        setVideoUrl(resolveApiUrl(result.video_url))
        addToast('success', `"${file.name}" loaded`)
      }

      setJob({ ...result, status: 'uploaded' })
      onUploadComplete?.(result.job_id, file.name)
    } catch (err) {
      setError(err.message)
      setStatus('idle')
      addToast('error', err.message)
    } finally {
      setUploading(false)
      setUploadPct(0)
    }
  }, [setJob, setVideoUrl, setStatus, addToast, onUploadComplete])

  const handlePathSubmit = useCallback(async (e) => {
    e.preventDefault()
    const trimmed = pathInput.trim().replace(/^"(.*)"$/, '$1')
    if (!trimmed) return

    setError(null)
    setUploading(true)
    setStatus('uploading')
    try {
      const result = await uploadVideoFromPath(trimmed)
      const fileUrl = 'file:///' + trimmed.replace(/\\/g, '/')
      setVideoUrl(fileUrl)
      setJob({ ...result, status: 'uploaded' })
      addToast('success', `"${result.filename}" ready`)
      onUploadComplete?.(result.job_id, result.filename)
      setPathInput('')
    } catch (err) {
      setError(err.message)
      setStatus('idle')
      addToast('error', err.message)
    } finally {
      setUploading(false)
    }
  }, [pathInput, setJob, setVideoUrl, setStatus, addToast, onUploadComplete])

  const onDrop = useCallback((e) => {
    e.preventDefault()
    setDragging(false)
    const nativeFiles = e.nativeEvent?.dataTransfer?.files || e.dataTransfer.files
    const file = nativeFiles?.[0]
    if (file && nativeFiles[0].path) {
      file._electronPath = nativeFiles[0].path
    }
    handleFile(file)
  }, [handleFile])

  const onDragOver = useCallback((e) => {
    e.preventDefault()
    setDragging(true)
  }, [])

  const onDragLeave = useCallback(() => setDragging(false), [])

  const onInputChange = useCallback((e) => {
    handleFile(e.target.files?.[0])
    e.target.value = ''
  }, [handleFile])

  return (
    <div className="uploader-wrapper">
      <div
        className={`uploader ${dragging ? 'dragging' : ''} ${uploading ? 'uploading' : ''}`}
        onDrop={onDrop}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onClick={() => !uploading && inputRef.current?.click()}
      >
        <input
          ref={inputRef}
          type="file"
          accept="video/*"
          hidden
          onChange={onInputChange}
          aria-label="Choose a video file"
        />

        <div className="uploader-content">
          {uploading ? (
            <>
              <div className="uploader-icon" aria-hidden="true">
                <div className="spinner" style={{ width: 28, height: 28 }} />
              </div>
              <h2>Opening video…</h2>
              <p>Preparing your workspace</p>
              <progress
                className="native-progress uploader-progress"
                max={100}
                value={uploadPct > 0 ? uploadPct : undefined}
                aria-label="Opening video"
              />
            </>
          ) : (
            <>
              <div className="uploader-icon" aria-hidden="true">
                {dragging ? <Film size={28} /> : <Upload size={28} />}
              </div>
              <h2>{dragging ? 'Drop video to begin' : 'Drop your video here'}</h2>
              <p>Drag &amp; drop any long-form video or choose from your computer</p>

              <button
                type="button"
                className="btn btn-primary uploader-browse-btn"
                onClick={(e) => {
                  e.stopPropagation()
                  inputRef.current?.click()
                }}
              >
                <FolderOpen size={16} aria-hidden="true" />
                Choose Video File
              </button>

              <div className="uploader-formats" aria-label="Supported video formats">
                {['MP4', 'MOV', 'MKV', 'AVI', 'WebM'].map(f => (
                  <span key={f} className="format-tag">{f}</span>
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      {error && (
        <div className="uploader-error" role="alert">
          <AlertCircle size={15} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {!uploading && (
        <details className="path-disclosure">
          <summary className="path-summary">
            <ChevronRight size={14} className="path-chevron" aria-hidden="true" />
            <span>Open from a local file path</span>
          </summary>
          <form className="path-form" onSubmit={handlePathSubmit}>
            <label htmlFor="video-path-input" className="visually-hidden">Video file path</label>
            <input
              id="video-path-input"
              type="text"
              className="input path-text-input"
              placeholder="C:\Videos\episode.mp4"
              value={pathInput}
              onChange={e => setPathInput(e.target.value)}
            />
            <button type="submit" className="btn btn-secondary" disabled={!pathInput.trim()}>
              Open
            </button>
          </form>
        </details>
      )}
    </div>
  )
}
