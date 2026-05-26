import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  MINI_CODE_SETTINGS_PATH,
  loadEffectiveSettings,
  saveMiniCodeSettings,
} from './config.js'

function hasPathEntry(target: string): boolean {
  const delimiter = process.platform === 'win32' ? ';' : ':'
  const pathEntries = (process.env.PATH ?? '').split(delimiter)
  return pathEntries.includes(target)
}

async function askRequired(
  nextLine: () => Promise<string | null>,
  label: string,
  defaultValue?: string,
): Promise<string> {
  while (true) {
    const suffix = defaultValue ? ` [${defaultValue}]` : ''
    process.stdout.write(`${label}${suffix}: `)
    const incoming = await nextLine()
    const answer = (incoming ?? '').trim()
    const value = answer || defaultValue || ''
    if (value) return value
    console.log('This field cannot be empty. Please try again.')
  }
}

function secretPromptSuffix(secret?: string): string {
  if (!secret) return ' [not set]'
  return ' [saved]'
}

async function main(): Promise<void> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  })

  try {
    const iterator = rl[Symbol.asyncIterator]()
    const nextLine = async (): Promise<string | null> => {
      const result = await iterator.next()
      return result.done ? null : result.value
    }

    const settings = await loadEffectiveSettings()
    const currentEnv = settings.env ?? {}

    console.log('mini-code installer')
    console.log(`Config will be written to ${MINI_CODE_SETTINGS_PATH}`)
    console.log('Settings are stored separately and will not overwrite other local tools.')
    console.log('')

    const model = await askRequired(
      nextLine,
      'Model name',
      settings.model ? String(settings.model) : String(currentEnv.ANTHROPIC_MODEL ?? ''),
    )
    const baseUrl = await askRequired(
      nextLine,
      'ANTHROPIC_BASE_URL',
      String(currentEnv.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com'),
    )
    const savedAuthToken = String(currentEnv.ANTHROPIC_AUTH_TOKEN ?? '')
    process.stdout.write(`ANTHROPIC_AUTH_TOKEN${secretPromptSuffix(savedAuthToken)}: `)
    const tokenInput = ((await nextLine()) ?? '').trim()
    const authToken = tokenInput || savedAuthToken

    if (!authToken) {
      throw new Error('ANTHROPIC_AUTH_TOKEN cannot be empty.')
    }

    await saveMiniCodeSettings({
      model,
      env: {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_AUTH_TOKEN: authToken,
        ANTHROPIC_MODEL: model,
      },
    })

    const home = os.homedir()
    const targetBinDir = process.env.MINI_CODE_BIN_DIR
      ? path.resolve(process.env.MINI_CODE_BIN_DIR)
      : path.join(home, '.local', 'bin')
    const launcherPath = path.join(targetBinDir, 'minicode')
    const launcherPs1Path = path.join(targetBinDir, 'minicode.ps1')
    const launcherCmdPath = path.join(targetBinDir, 'minicode.cmd')
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const tsxCliPath = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
    const entryPath = path.join(repoRoot, 'src', 'index.ts')
    const launcherScript = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `exec "${path.join(repoRoot, 'bin', 'minicode')}" "$@"`,
      '',
    ].join('\n')
    const launcherPs1Script = [
      `$tsx = '${tsxCliPath.replace(/'/g, "''")}'`,
      `$entry = '${entryPath.replace(/'/g, "''")}'`,
      '& node $tsx $entry @args',
      '',
    ].join('\n')
    const launcherCmdScript = [
      '@echo off',
      `node "${tsxCliPath}" "${entryPath}" %*`,
      '',
    ].join('\r\n')

    await mkdir(targetBinDir, { recursive: true })
    await writeFile(launcherPath, launcherScript, { mode: 0o755 })
    await writeFile(launcherPs1Path, launcherPs1Script, 'utf8')
    await writeFile(launcherCmdPath, launcherCmdScript, 'utf8')

    console.log('')
    console.log('Install complete.')
    console.log(`Config file: ${MINI_CODE_SETTINGS_PATH}`)
    console.log(`POSIX launcher: ${launcherPath}`)
    console.log(`PowerShell launcher: ${launcherPs1Path}`)
    console.log(`CMD launcher: ${launcherCmdPath}`)

    if (!hasPathEntry(targetBinDir)) {
      console.log('')
      console.log(`Your PATH does not yet include ${targetBinDir}`)
      console.log('Add this line to your shell profile if needed:')
      if (process.platform === 'win32') {
        console.log(`$env:PATH = "${targetBinDir};" + $env:PATH`)
      } else {
        console.log(`export PATH="${targetBinDir}:$PATH"`)
      }
    } else {
      console.log('')
      console.log('You can now run `minicode` from any terminal.')
    }
  } finally {
    rl.close()
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
