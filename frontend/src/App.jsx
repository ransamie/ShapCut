import { HashRouter, Routes, Route } from 'react-router-dom'
import EditorPage from './pages/EditorPage'
import UpdatePrompt from './components/UpdatePrompt'
import InteractiveTour from './components/InteractiveTour'

export default function App() {
  return (
    <HashRouter>
      <Routes>
        <Route path="/" element={<EditorPage />} />
        <Route path="/editor" element={<EditorPage />} />
        <Route path="*" element={<EditorPage />} />
      </Routes>
      <UpdatePrompt />
      <InteractiveTour />
    </HashRouter>
  )
}
