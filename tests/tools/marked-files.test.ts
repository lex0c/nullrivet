import { describe, expect, test } from 'bun:test';
import { foldedName, markedAs } from '../../src/tools/marked-files.ts';

const marked = (path: string, folded = false): string | undefined =>
  markedAs(path.split('/'), folded ? foldedName : undefined);

describe('markedAs', () => {
  test('marks the files that run, or steer an agent, by themselves', () => {
    expect(marked('.husky/pre-commit')).toBe('a git hook');
    expect(marked('.githooks/pre-push')).toBe('a git hook');
    expect(marked('.github/workflows/ci.yml')).toBe('a CI workflow');
    expect(marked('.gitlab-ci.yml')).toBe('a CI workflow');
    expect(marked('.claude/settings.json')).toContain('can run commands');
    expect(marked('.cursor/rules/a.mdc')).toContain('can run commands');
    expect(marked('.vscode/tasks.json')).toContain('when the folder opens');
    expect(marked('.devcontainer/devcontainer.json')).toContain('development container');
    expect(marked('packages/web/AGENTS.md')).toBe('instructions for coding agents');
    expect(marked('deploy/.envrc')).toBe('runs when a shell enters its directory');
  });

  test("marks the MCP servers, settings and instructions of other coding agents, and Gitea's and Forgejo's CI", () => {
    for (const path of [
      '.mcp.json',
      'packages/web/.mcp.json',
      '.gemini/settings.json',
      '.vscode/mcp.json',
    ]) {
      expect(marked(path)).toContain('can run commands');
    }
    expect(marked('.VSCode/MCP.json', true)).toContain('can run commands');
    for (const path of [
      'GEMINI.md',
      'src/GEMINI.md',
      '.github/copilot-instructions.md',
      '.github/instructions/api.instructions.md',
      '.github/instructions/backend/db.instructions.md',
    ]) {
      expect(marked(path)).toBe('instructions for coding agents');
    }
    expect(marked('.vscode/settings.json')).toBeUndefined();
    expect(marked('.vscode/servers/mcp.json')).toBeUndefined();
    expect(marked('.github/instructions')).toBeUndefined();
    expect(marked('.gitea/workflows/ci.yml')).toBe('a CI workflow');
    expect(marked('.forgejo/workflows/ci.yaml')).toBe('a CI workflow');
    expect(marked('.gemini')).toBeUndefined();
    expect(marked('.github/CODEOWNERS')).toBeUndefined();
    expect(marked('.github/ISSUE_TEMPLATE/copilot-instructions.md')).toBeUndefined();
    expect(marked('docs/.github/copilot-instructions.md')).toBeUndefined();
    expect(marked('.gitea/issue_template.md')).toBeUndefined();
  });

  test('marks the configuration hook managers read at each commit, at the root only', () => {
    const hooks = 'the configuration of git hooks, which run what it names at each commit';
    for (const path of [
      '.pre-commit-config.yaml',
      '.pre-commit-config.yml',
      'lefthook.yml',
      '.lefthook.yaml',
      'lefthook-local.toml',
      '.lefthook-local.jsonc',
      '.config/lefthook.json',
      '.config/lefthook-local.yml',
    ]) {
      expect(marked(path)).toBe(hooks);
    }
    expect(marked('packages/web/lefthook.yml')).toBeUndefined();
    expect(marked('.config/.lefthook.yml')).toBeUndefined();
    expect(marked('.config/other.yml')).toBeUndefined();
    expect(marked('.config/nested/lefthook.yml')).toBeUndefined();
  });

  test("marks other CI systems, lefthook's scripts, husky 4, a root devcontainer and local agent instructions", () => {
    for (const path of [
      '.circleci/config.yml',
      '.buildkite/pipeline.yml',
      'Jenkinsfile',
      'azure-pipelines.yml',
      'bitbucket-pipelines.yml',
    ]) {
      expect(marked(path)).toBe('a CI workflow');
    }
    expect(marked('.lefthook/pre-commit/check.sh')).toBe('a script lefthook runs from a git hook');
    expect(marked('.lefthook-local/pre-push/x')).toBe('a script lefthook runs from a git hook');
    for (const path of ['.huskyrc', '.huskyrc.json', '.huskyrc.yml', 'husky.config.js']) {
      expect(marked(path)).toContain('configuration of git hooks');
    }
    expect(marked('.devcontainer.json')).toContain('development container');
    expect(marked('src/CLAUDE.local.md')).toBe('instructions for coding agents');
    expect(marked('ci/Jenkinsfile')).toBeUndefined();
    expect(marked('packages/web/.devcontainer.json')).toBeUndefined();
  });

  test('leaves other files, and the marked directories themselves, unmarked', () => {
    expect(marked('src/index.ts')).toBeUndefined();
    expect(marked('.claude')).toBeUndefined();
    expect(marked('.vscode/settings.json')).toBeUndefined();
    expect(marked('.github/dependabot.yml')).toBeUndefined();
    expect(marked('docs/.gitlab-ci.yml')).toBeUndefined();
  });

  test('compares names exactly by default, and as a case-insensitive filesystem would on request', () => {
    for (const path of ['.HUSKY/pre-commit', '.Claude/settings.json', 'Agents.md', '.h‍usky/x']) {
      expect(marked(path)).toBeUndefined();
      expect(marked(path, true)).toBeDefined();
    }
    expect(marked('.vscode/TASKS.JSON', true)).toContain('when the folder opens');
    expect(marked('.config/LEFTHOOK.YML', true)).toContain('git hooks');
    expect(marked('.GitHub/Copilot-Instructions.md', true)).toBe('instructions for coding agents');
    expect(marked('.MCP.JSON', true)).toContain('can run commands');
  });
});
