import { createRoot } from 'react-dom/client'
import './styles/tokens.css'
import './styles/base.css'
import ReceiveFile from './components/ReceiveFile.tsx'

createRoot(document.getElementById('root')!).render(<ReceiveFile />)
