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

  it('generateFallbackHints does NOT include name tokens', () => {
    const hints = generateFallbackHints(
      'git-commit-helper',
      'Helps craft meaningful git commit messages following conventional commit standards',
      '# Git Commit Helper\n\nThis skill assists with crafting meaningful git commit messages following conventional commit standards.',
    )

    // Name tokens 'git', 'commit', 'helper' must NOT appear as hints
    assert.ok(!hints.includes('git'), 'should not include name token "git"')
    assert.ok(!hints.includes('commit'), 'should not include name token "commit"')
    assert.ok(!hints.includes('helper'), 'should not include name token "helper"')
  })

  it('generateFallbackHints produces non-empty hints from descriptive text', () => {
    const hints = generateFallbackHints(
      'docker-deploy',
      'Deploy containerized applications to production environments',
      '# Docker Deploy\n\nHandles container deployment workflows.',
    )

    assert.ok(hints.length > 0, 'should produce hints from description')
    assert.ok(!hints.includes('docker'), 'should not include name token "docker"')
    assert.ok(!hints.includes('deploy'), 'should not include name token "deploy"')
  })

  it('generateFallbackHints can return empty for weak content', () => {
    const hints = generateFallbackHints(
      'obscure-name',
      'Does things.',
      '# Content\n\nBare.',
    )
    // Weak description + weak content → may return empty
    // This is acceptable — name matching is handled by tool-search scoring
    assert.ok(Array.isArray(hints))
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
