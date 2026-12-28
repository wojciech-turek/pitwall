import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './ui'
import './app.css'

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)

// On a phone the keyboard covers the bottom of the page rather than making it shorter: follow the part that shows.
const viewport = window.visualViewport
if (viewport) {
  const fit = (): void => {
    document.documentElement.style.setProperty('--app-height', `${viewport.height}px`)
    if (viewport.offsetTop) window.scrollTo(0, 0)
  }
  viewport.addEventListener('resize', fit)
  viewport.addEventListener('scroll', fit)
  fit()
}
