import path from 'node:path'

export type LaunchContext = {
  cwd: string
  argv: string[]
}

export function resolveLaunchContext(
  rawArgv: string[],
  currentCwd = process.cwd(),
): LaunchContext {
  const argv = [...rawArgv]
  let cwd = path.resolve(currentCwd)

  const cwdFlagIndex = argv.findIndex(arg => arg === '--cwd' || arg === '-C')
  if (cwdFlagIndex !== -1) {
    const requestedCwd = argv[cwdFlagIndex + 1]
    if (!requestedCwd || requestedCwd.startsWith('-')) {
      throw new Error('Missing value for --cwd')
    }

    cwd = path.resolve(currentCwd, requestedCwd)
    argv.splice(cwdFlagIndex, 2)
  }

  return { cwd, argv }
}
