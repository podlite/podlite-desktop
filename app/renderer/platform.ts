import { Platform } from '../platform/types'
import { makePaths, Paths } from './paths'

let current: Platform | null = null
let currentPaths: Paths | null = null

export const setPlatform = (platform: Platform) => {
  current = platform
  currentPaths = makePaths(
    platform.pathKind,
    () => platform.cwd(),
    drive => platform.driveCwd(drive),
  )
}

export const getPlatform = (): Platform => {
  if (!current) throw new Error('the platform layer is not set')
  return current
}

export const getPaths = (): Paths => {
  if (!currentPaths) throw new Error('the platform layer is not set')
  return currentPaths
}
