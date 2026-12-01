// the entry of the Tauri app: the platform layer is set before the interface mounts, since the interface asks it
// for paths while it renders
import * as React from 'react'
import * as ReactDOM from 'react-dom'
import App from '../app/renderer/components/App'
import { startTauriPlatform } from '../app/platform/tauri'

startTauriPlatform().then(() => {
  ReactDOM.render(<App />, document.getElementById('root'))
})
