import { writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { CompiledContextRuntime } from '../types.js'
import { MINI_CODE_DIR } from '../config.js'

export type PromptDumpEntry = {
  timestamp: string
  model: string
  system: string
  messages: Array<{ role: string; content: string; isMeta?: boolean }>
  sections: Array<{ name: string; layer: number; tokensEstimate: number; contentSummary: string }>
  totalTokensEstimate: number
}

function getDumpDir(): string {
  return path.join(MINI_CODE_DIR, 'prompt-dumps')
}

export async function dumpCompiledRuntime(
  model: string,
  runtime: CompiledContextRuntime,
): Promise<string> {
  const dir = getDumpDir()
  await mkdir(dir, { recursive: true })

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  const filename = `prompt-${timestamp}-${model.replace(/[^a-zA-Z0-9]/g, '-')}.json`

  const totalTokensEstimate = runtime.sections.reduce(
    (sum, s) => sum + s.tokensEstimate, 0,
  )

  const entry: PromptDumpEntry = {
    timestamp: new Date().toISOString(),
    model,
    system: runtime.system,
    messages: runtime.messages.map(m => {
      if ('content' in m) {
        return {
          role: m.role,
          content: (m as { content: string }).content,
          isMeta: 'isMeta' in m ? (m as { isMeta?: boolean }).isMeta : undefined,
        }
      }
      return {
        role: m.role,
        content: JSON.stringify(m),
      }
    }),
    sections: runtime.sections.map(s => ({
      name: s.name,
      layer: s.layer,
      tokensEstimate: s.tokensEstimate,
      contentSummary: s.contentSummary,
    })),
    totalTokensEstimate,
  }

  const filePath = path.join(dir, filename)
  await writeFile(filePath, JSON.stringify(entry, null, 2), 'utf8')
  return filePath
}
