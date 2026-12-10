/**
 * ErrorBoundary — Catches React rendering errors and shows a recovery UI
 * instead of a blank screen.
 */
import { Component } from 'react'
import { AlertCircle, RefreshCw } from 'lucide-react'

export default class ErrorBoundary extends Component {
  state = { hasError: false, error: null }

  static getDerivedStateFromError(error) {
    return { hasError: true, error }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100vh',
            backgroundColor: '#09090b',
            color: '#fff',
            fontFamily: 'Inter, system-ui, sans-serif',
            textAlign: 'center',
            padding: 24,
          }}
        >
          <AlertCircle size={48} style={{ color: '#ef4444', marginBottom: 16 }} />
          <h2 style={{ fontSize: '1.5rem', marginBottom: 8 }}>
            ShapCut encountered an error
          </h2>
          <p
            style={{
              color: '#94a3b8',
              marginBottom: 24,
              maxWidth: 400,
            }}
          >
            {this.state.error?.message ||
              'An unexpected error occurred while loading the app.'}
          </p>
          <button
            onClick={() => {
              this.setState({ hasError: false, error: null })
              window.location.reload()
            }}
            style={{
              backgroundColor: '#38bdf8',
              color: '#000',
              border: 'none',
              padding: '10px 24px',
              borderRadius: 8,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            <RefreshCw size={16} style={{ marginRight: 8 }} />
            Reload
          </button>
        </div>
      )
    }

    return this.props.children
  }
}
