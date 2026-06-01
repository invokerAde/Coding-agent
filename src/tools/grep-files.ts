import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { ToolDefinition } from '../tool.js'
import { resolveToolPath } from '../workspace.js'

const execFileAsync = promisify(execFile)

type Input = {
  pattern: string
  path?: string
}

export const grepFilesTool: ToolDefinition<Input> = {
  name: 'grep_files',
  description: 'Search for text in files using ripgrep (falls back to git grep if rg is not installed).',
  inputSchema: {
    type: 'object',
    properties: {
      pattern: { type: 'string' },
      path: { type: 'string' },
    },
    required: ['pattern'],
  },
  schema: z.object({
    pattern: z.string().min(1),
    path: z.string().optional(),
  }),
  async run(input, context) {
    const targetPath = input.path
      ? await resolveToolPath(context, input.path, 'search')
      : '.'

    if (typeof input.pattern !== 'string' || !input.pattern.trim()) {
      return { ok: false, output: 'pattern is required and must be a non-empty string' }
    }
    // Try ripgrep first, fall back to git grep
    let output: string
    try {
      const result = await execFileAsync('rg', ['-n', '--no-heading', input.pattern, targetPath], {
        cwd: context.cwd,
        maxBuffer: 1024 * 1024,
      })
      output = (result.stdout || result.stderr || '').trim()
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        // rg not installed — fall back to git grep
        try {
          const result = await execFileAsync('git', ['grep', '-n', '-I', input.pattern, '--', targetPath], {
            cwd: context.cwd,
            maxBuffer: 1024 * 1024,
          })
          output = (result.stdout || result.stderr || '').trim()
        } catch (gitErr: any) {
          return { ok: false, output: `grep failed: rg not installed, git grep also failed: ${gitErr?.message || String(gitErr)}` }
        }
      } else {
        return { ok: false, output: `grep failed: ${err?.message || String(err)}` }
      }
    }

    return {
      ok: true,
      output: output || '(no matches)',
    }
  },
}
