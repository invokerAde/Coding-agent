import { describe, it } from 'node:test'
import assert from 'node:assert'
import { extractSearchHints, generateFallbackHints, skillToCapability } from '../src/skills.js'
import type { SkillSummary } from '../src/skills.js'

describe('skill capability conversion', () => {
  it('extractSearchHints parses frontmatter inline array', () => {
    const md = [
      '---',
      'name: test-skill',
      'searchHints: [git, commit, push, branch]',
      '---',
      '# Test Skill',
      'A test skill for git operations.',
    ].join('\n')

    const hints = extractSearchHints(md)
    assert.ok(hints)
    assert.deepEqual(hints, ['git', 'commit', 'push', 'branch'])
  })

  it('extractSearchHints parses frontmatter YAML list', () => {
    const md = [
      '---',
      'searchHints:',
      '  - docker',
      '  - container',
      '  - deploy',
      '---',
      '# Docker Skill',
    ].join('\n')

    const hints = extractSearchHints(md)
    assert.ok(hints)
    assert.deepEqual(hints, ['docker', 'container', 'deploy'])
  })

  it('extractSearchHints parses Search Hints section', () => {
    const md = [
      '# My Skill',
      '',
      'Does stuff.',
      '',
      '## Search Hints',
      '',
      'npm, package, install, publish',
      '',
      '## Usage',
    ].join('\n')

    const hints = extractSearchHints(md)
    assert.ok(hints)
    assert.deepEqual(hints, ['npm', 'package', 'install', 'publish'])
  })

  it('extractSearchHints returns null when no hints present', () => {
    const md = '# Simple Skill\n\nJust does one thing.'
    const hints = extractSearchHints(md)
    assert.equal(hints, null)
  })

  it('generateFallbackHints includes name parts', () => {
    const hints = generateFallbackHints(
      'git-commit-helper',
      'Helps with git commits and branch management',
      '# Git Commit Helper\n\nThis skill assists with crafting meaningful git commit messages.',
    )

    assert.ok(hints.includes('git'))
    assert.ok(hints.includes('commit'))
    assert.ok(hints.includes('helper'))
    assert.ok(hints.length >= 3)
    assert.ok(hints.length <= 8)
  })

  it('generateFallbackHints outputs 3-8 hints', () => {
    const hints = generateFallbackHints(
      'short',
      'A very minimal description',
      '# Content\n\nBare minimum.',
    )
    assert.ok(hints.length <= 8)
  })

  it('skillToCapability with content produces instructionPrompt', () => {
    const skill: SkillSummary & { content?: string } = {
      name: 'demo-skill',
      description: 'A demonstration skill',
      path: '/fake/path/SKILL.md',
      source: 'project',
      content: '# Demo Skill\n\nThis is the full SKILL.md body.',
    }

    const cap = skillToCapability(skill)

    assert.equal(cap.id, 'demo-skill')
    assert.equal(cap.kind, 'skill')
    assert.equal(cap.deferPolicy, 'deferred')
    assert.ok(cap.searchHints.length > 0)
    assert.ok(cap.instructionPrompt, 'instructionPrompt should be set when content exists')
    assert.ok(cap.instructionPrompt!.includes('[ACTIVATED SKILL: demo-skill]'))
    assert.ok(cap.instructionPrompt!.includes('This is the full SKILL.md body.'))
  })

  it('skillToCapability without content has no instructionPrompt', () => {
    const skill: SkillSummary = {
      name: 'no-content-skill',
      description: 'No content available',
      path: '/fake/path/SKILL.md',
      source: 'user',
    }

    const cap = skillToCapability(skill)
    assert.equal(cap.instructionPrompt, undefined)
  })
})
