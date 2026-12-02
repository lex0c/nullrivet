// Credentials used by the agent itself. Removing them from child process environments keeps a
// command produced by prompt injection from reading and exfiltrating them.
export const AGENT_SECRET_ENV_KEYS: ReadonlySet<string> = new Set([
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENROUTER_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'XAI_API_KEY',
  'OLLAMA_API_KEY',
  // Never read by nullrivet, but a credential of the same account.
  'ANTHROPIC_AUTH_TOKEN',
]);

// Variables whose values are credentials the session gave its MCP servers, named when their file
// is read. Removed from child environments like the keys above. This keeps a command from reading
// them by accident, not one that looks for them: without a sandbox, a command of the same user
// can read the environment this process started with, in /proc.
const sessionSecretKeys = new Set<string>();

export const excludeFromChildEnv = (names: Iterable<string>): void => {
  for (const name of names) sessionSecretKeys.add(name);
};

export const scrubAgentEnv = (
  base: Record<string, string | undefined>,
  extraExcluded: readonly string[] = [],
): Record<string, string> => {
  const excluded = new Set(extraExcluded);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || excluded.has(key)) continue;
    if (AGENT_SECRET_ENV_KEYS.has(key) || sessionSecretKeys.has(key)) continue;
    if (key.startsWith('NULLRIVET_')) continue;
    env[key] = value;
  }
  return env;
};
