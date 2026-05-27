import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { OperationalCapability } from './tool.js'
import { isEnoentError } from './utils/errors.js'

export type SkillSummary = {
  name: string
  description: string
  path: string
  source: 'project' | 'user' | 'compat_project' | 'compat_user'
}

export type LoadedSkill = SkillSummary & {
  content: string
}

type SkillSourceRoot = {
  root: string
  source: SkillSummary['source']
}

type SkillScope = 'user' | 'project'

function extractDescription(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, '\n')
  const paragraphs = normalized
    .split('\n\n')
    .map(block => block.trim())
    .filter(Boolean)

  for (const block of paragraphs) {
    if (block.startsWith('#')) {
      continue
    }

    const line = block
      .split('\n')
      .map(part => part.trim())
      .find(part => part.length > 0 && !part.startsWith('#'))

    if (line) {
      return line.replace(/`/g, '')
    }
  }

  return 'No description provided.'
}

// ── Search Hints Extraction ──

const SKILL_HINT_STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been',
  'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will',
  'would', 'could', 'should', 'may', 'might', 'can', 'shall',
  'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by', 'from',
  'as', 'into', 'through', 'during', 'before', 'after',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'he', 'she',
  'it', 'its', 'they', 'them', 'their', 'this', 'that', 'these',
  'those', 'and', 'but', 'or', 'nor', 'not', 'so', 'if', 'then',
  'than', 'too', 'very', 'just', 'about', 'also', 'use', 'when',
  'how', 'what', 'where', 'which', 'who', 'why', 'all', 'each',
  'every', 'any', 'some', 'no', 'other', 'only', 'more', 'most',
  'new', 'old', 'good', 'bad', 'big', 'small', 'high', 'low',
])

function tokenizeSkillText(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_\-+\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 1 && !SKILL_HINT_STOP_WORDS.has(t))
}

/**
 * Extract explicit search hints from skill markdown content.
 * Looks for frontmatter `searchHints:` field or a `Search Hints:` section.
 */
export function extractSearchHints(markdown: string): string[] | null {
  const normalized = markdown.replace(/\r\n/g, '\n')

  // Try YAML frontmatter
  const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---/)
  if (fmMatch) {
    const fm = fmMatch[1]!
    const hintMatch = fm.match(/^searchHints:\s*\[(.*?)\]/m)
    if (hintMatch) {
      const raw = hintMatch[1]!
      return raw
        .split(',')
        .map(s => s.trim().replace(/^["']|["']$/g, ''))
        .filter(s => s.length > 0)
    }
    const listMatch = fm.match(/^searchHints:\s*\n((?:\s+-\s+.+\n?)+)/m)
    if (listMatch) {
      return listMatch[1]!
        .split('\n')
        .map(line => line.replace(/^\s+-\s+/, '').trim())
        .filter(s => s.length > 0)
    }
  }

  // Try "Search Hints:" section
  const sectionMatch = normalized.match(/#+\s*Search Hints:?\s*\n([\s\S]*?)(?:\n#+\s|\n\n\n|$)/i)
  if (sectionMatch) {
    const body = sectionMatch[1]!
    if (body.includes(',')) {
      return body.split(',').map(s => s.trim()).filter(s => s.length > 0)
    }
    return body
      .split('\n')
      .map(line => line.replace(/^[\s\-*]+/, '').trim())
      .filter(s => s.length > 0 && !s.startsWith('#'))
  }

  return null
}

/**
 * Generate fallback search hints from skill name, description, and first paragraph.
 * Algorithm:
 * 1. Parse skill name parts (split on separators: -, _, ., space, camelCase)
 * 2. Extract non-stop words from description and first content paragraph
 * 3. Exclude words already in name parts
 * 4. Prioritize action-object and scenario phrases
 * 5. Output 3-8 high information-entropy hints
 */
export function generateFallbackHints(
  name: string,
  description: string,
  content: string,
): string[] {
  const nameParts = new Set<string>()

  // Split name on common separators
  for (const part of name.toLowerCase().split(/[_\-\s.]+/)) {
    if (part.length > 1 && !SKILL_HINT_STOP_WORDS.has(part)) {
      nameParts.add(part)
    }
  }

  // Also split camelCase
  const camelParts = name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/\s+/)
  for (const part of camelParts) {
    if (part.length > 1 && !SKILL_HINT_STOP_WORDS.has(part)) {
      nameParts.add(part)
    }
  }

  const hints: string[] = [...nameParts]

  // Extract from description
  const descTokens = tokenizeSkillText(description)
  for (const t of descTokens) {
    if (!nameParts.has(t) && hints.length < 8) {
      hints.push(t)
    }
  }

  // Extract from first paragraph of content (after any frontmatter)
  let bodyContent = content.replace(/\r\n/g, '\n')
  // Strip frontmatter
  bodyContent = bodyContent.replace(/^---\n[\s\S]*?\n---\n?/, '')
  // Get first non-heading paragraph
  const firstPara = bodyContent
    .split('\n\n')
    .map(b => b.trim())
    .find(b => b.length > 0 && !b.startsWith('#') && !b.startsWith('>'))

  if (firstPara) {
    const paraTokens = tokenizeSkillText(firstPara)
    for (const t of paraTokens) {
      if (!nameParts.has(t) && !hints.includes(t) && hints.length < 8) {
        hints.push(t)
      }
    }
  }

  return hints.slice(0, 8)
}

// ── Skill to Capability Conversion ──

const PRIORITY_PROJECT = 80
const PRIORITY_USER = 70
const PRIORITY_COMPAT_PROJECT = 75
const PRIORITY_COMPAT_USER = 65

function skillSourceToPriority(source: SkillSummary['source']): number {
  switch (source) {
    case 'project': return PRIORITY_PROJECT
    case 'user': return PRIORITY_USER
    case 'compat_project': return PRIORITY_COMPAT_PROJECT
    case 'compat_user': return PRIORITY_COMPAT_USER
  }
}

function skillSourceToCapSource(source: SkillSummary['source']): OperationalCapability['source'] {
  switch (source) {
    case 'project':
    case 'compat_project':
      return 'project'
    case 'user':
    case 'compat_user':
      return 'user'
  }
}

export function skillToCapability(skill: SkillSummary & { content?: string }): OperationalCapability {
  const content = skill.content ?? ''
  const explicitHints = extractSearchHints(content)
  const searchHints = explicitHints ?? generateFallbackHints(skill.name, skill.description, content)

  return {
    id: skill.name,
    name: skill.name,
    source: skillSourceToCapSource(skill.source),
    kind: 'skill',
    searchHints,
    deferPolicy: 'deferred',
    isEnabled: true,
    priority: skillSourceToPriority(skill.source),
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    description: skill.description,
    instructionPrompt: content
      ? `[ACTIVATED SKILL: ${skill.name}]\nSource: ${skill.source}\nPath: ${skill.path}\n\n${content}`
      : undefined,
  }
}

function getSkillRoots(cwd: string): SkillSourceRoot[] {
  return [
    {
      root: path.join(cwd, '.mini-code', 'skills'),
      source: 'project',
    },
    {
      root: path.join(os.homedir(), '.mini-code', 'skills'),
      source: 'user',
    },
    {
      root: path.join(cwd, '.claude', 'skills'),
      source: 'compat_project',
    },
    {
      root: path.join(os.homedir(), '.claude', 'skills'),
      source: 'compat_user',
    },
  ]
}

function getManagedSkillRoot(scope: SkillScope, cwd: string): string {
  return scope === 'project'
    ? path.join(cwd, '.mini-code', 'skills')
    : path.join(os.homedir(), '.mini-code', 'skills')
}

async function listSkillDirs(root: SkillSourceRoot): Promise<LoadedSkill[]> {
  try {
    const entries = await readdir(root.root, { withFileTypes: true })
    const results: LoadedSkill[] = []

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue
      }

      const skillPath = path.join(root.root, entry.name, 'SKILL.md')

      try {
        const content = await readFile(skillPath, 'utf8')
        results.push({
          name: entry.name,
          description: extractDescription(content),
          path: skillPath,
          source: root.source,
          content,
        })
      } catch {
        // Ignore malformed or missing skills.
      }
    }

    return results
  } catch {
    return []
  }
}

export async function discoverSkills(cwd: string): Promise<SkillSummary[]> {
  const byName = new Map<string, LoadedSkill>()

  for (const root of getSkillRoots(cwd)) {
    const skills = await listSkillDirs(root)
    for (const skill of skills) {
      if (!byName.has(skill.name)) {
        byName.set(skill.name, skill)
      }
    }
  }

  return [...byName.values()].map(skill => ({
    name: skill.name,
    description: skill.description,
    path: skill.path,
    source: skill.source,
  }))
}

/**
 * Like discoverSkills but preserves full SKILL.md content for instructionPrompt injection.
 * Use this when registering skill capabilities so activation can inject the full prompt.
 */
export async function discoverLoadedSkills(cwd: string): Promise<LoadedSkill[]> {
  const byName = new Map<string, LoadedSkill>()

  for (const root of getSkillRoots(cwd)) {
    const skills = await listSkillDirs(root)
    for (const skill of skills) {
      if (!byName.has(skill.name)) {
        byName.set(skill.name, skill)
      }
    }
  }

  return [...byName.values()]
}

/** Internal helper for skill discovery. Do NOT register as a model tool. */
async function loadSkill(
  cwd: string,
  name: string,
): Promise<LoadedSkill | null> {
  const normalizedName = name.trim()
  if (!normalizedName) {
    return null
  }

  for (const root of getSkillRoots(cwd)) {
    const skillPath = path.join(root.root, normalizedName, 'SKILL.md')
    try {
      const content = await readFile(skillPath, 'utf8')
      return {
        name: normalizedName,
        description: extractDescription(content),
        path: skillPath,
        source: root.source,
        content,
      }
    } catch {
      // Keep searching lower-priority roots.
    }
  }

  return null
}

export async function installSkill(args: {
  cwd: string
  sourcePath: string
  name?: string
  scope?: SkillScope
}): Promise<{ name: string; targetPath: string }> {
  const scope = args.scope ?? 'user'
  const statPath = path.resolve(args.cwd, args.sourcePath)
  let content: string
  let inferredName: string

  try {
    const entries = await readdir(statPath, { withFileTypes: true })
    const skillFile = entries.find(entry => entry.isFile() && entry.name === 'SKILL.md')
    if (!skillFile) {
      throw new Error(`No SKILL.md found in ${statPath}`)
    }
    content = await readFile(path.join(statPath, 'SKILL.md'), 'utf8')
    inferredName = path.basename(statPath)
  } catch (error) {
    const filePath = statPath.endsWith('SKILL.md') ? statPath : path.join(statPath, 'SKILL.md')
    try {
      content = await readFile(filePath, 'utf8')
      inferredName = path.basename(path.dirname(filePath))
    } catch {
      throw error
    }
  }

  const skillName = (args.name ?? inferredName).trim()
  if (!skillName) {
    throw new Error('Skill name cannot be empty.')
  }

  const targetRoot = getManagedSkillRoot(scope, args.cwd)
  const targetDir = path.join(targetRoot, skillName)
  const targetPath = path.join(targetDir, 'SKILL.md')
  await mkdir(targetDir, { recursive: true })
  await writeFile(targetPath, content, 'utf8')

  return {
    name: skillName,
    targetPath,
  }
}

export async function removeManagedSkill(args: {
  cwd: string
  name: string
  scope?: SkillScope
}): Promise<{ removed: boolean; targetPath: string }> {
  const scope = args.scope ?? 'user'
  const targetPath = path.join(getManagedSkillRoot(scope, args.cwd), args.name)
  try {
    await rm(targetPath, { recursive: true, force: false })
    return { removed: true, targetPath }
  } catch (error) {
    if (isEnoentError(error)) {
      return { removed: false, targetPath }
    }
    throw error
  }
}
