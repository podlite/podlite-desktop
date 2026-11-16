import * as React from 'react'
import * as ReactDOM from 'react-dom'

// import Editor from './components/editor'
import App from './components/App'
import { startElectronPlatform } from '../platform/electron'

startElectronPlatform()
const render = Component => {
  ReactDOM.render(<Component />, document.getElementById('root'))
}

render(App)
