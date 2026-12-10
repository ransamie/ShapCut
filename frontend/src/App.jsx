import { HashRouter, Routes, Route } from 'react-router-dom'
import EditorPage from './pages/EditorPage'
import UpdatePrompt from './components/UpdatePrompt'
import InteractiveTour from './components/InteractiveTour'
import ErrorBoundary from './components/ErrorBoundary'

export default function App() {
  return (
    <ErrorBoundary>
      <HashRouter>
        <Routes>
          <Route path="/" element={<EditorPage />} />
          <Route path="/editor" element={<EditorPage />} />
          <Route path="*" element={<EditorPage />} />
        </Routes>
        <UpdatePrompt />
        <InteractiveTour />
      </HashRouter>
    </ErrorBoundary>
  )
}
