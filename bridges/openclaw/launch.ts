import { execFile, spawn } from 'node:child_process'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseEnv, promisify } from 'node:util'
import { saveBridgeState } from '../collaboration.js'
import { checkStartupProfile } from './profile-startup.js'

const home = '/var/lib/workspace-bridge'
const agentId = process.env.AW_EXPECTED_AGENT_ID
if (!agentId || !/^[a-z][a-z0-9_-]{1,31}$/.test(agentId) || agentId === 'main') {
  throw Error('Set AW_EXPECTED_AGENT_ID to a dedicated workspace agent ID')
}
const identity = 'workspace-' + agentId
const profileId = 'openai:' + identity
const executable = '/usr/local/bin/openclaw'
const tokenPath = process.env.AW_AGENT_TOKEN_FILE || '/run/bridge-input/workspace-agent.token'
const providerPath = process.env.AW_OPENCLAW_PROVIDER_FILE || '/run/bridge-input/provider.env'
const state = join(home, 'openclaw')
const workspace = join(home, 'workspace')
const config = join(state, 'openclaw.json')
const agentDir = join(state, 'agents', identity, 'agent')
const cli = promisify(execFile)
const stop = new AbortController()
process.once('SIGINT', () => stop.abort())
process.once('SIGTERM', () => stop.abort())

async function protectedFile(path: string) {
  try {
    const file = await lstat(path)
    if (!file.isFile() || (file.mode & 0o007) !== 0) throw Error('Unsafe credential file permissions')
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

type ModelConfig = { primary?: string; fallbacks?: string[] }
type SavedConfig = {
  agents?: {
    defaults?: { model?: ModelConfig | string; models?: Record<string, { agentRuntime?: { id: string } }> };
    entries?: Record<string, { workspace?: string; agentDir?: string }>;
  };
  auth?: { order?: Record<string, string[]> };
}

async function prepareConfig(mode: 'api-key' | 'codex-oauth', selectedModel: string) {
  const raw = await protectedFile(config)
  const current = raw ? JSON.parse(raw) as SavedConfig : {}
  const formerModel = current.agents?.defaults?.model
  const model = selectedModel || (typeof formerModel === 'string' ? formerModel : formerModel?.primary) ||
    (mode === 'codex-oauth' ? 'openai/gpt-6-astra' : '')
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.:/-]+$/.test(model) || (mode === 'codex-oauth' && !model.startsWith('openai/'))) {
    throw Error('Invalid provider model name')
  }
  if (Object.keys(current.agents?.entries ?? {}).some(id => id !== identity)) throw Error('Unexpected agents in isolated state')
  const authOrder = current.auth?.order?.openai
  if (mode === 'codex-oauth' && authOrder?.some(id => id !== profileId)) throw Error('Unexpected OpenAI auth order')
  const defaults = current.agents?.defaults
  const updated = {
    ...current,
    agents: { ...current.agents, defaults: {
      ...defaults, workspace, model: { primary: model },
      systemAgent: { agentId: identity }, authInheritance: { agentId: identity },
      ...(mode === 'codex-oauth' && { models: { ...defaults?.models,
        [model]: { ...defaults?.models?.[model], agentRuntime: { id: 'openclaw' } },
      } }),
    }, entries: { [identity]: { ...current.agents?.entries?.[identity], workspace, agentDir } } },
    tools: { allow: ['read'], fs: { workspaceOnly: true } },
  }
  for (const path of [state, workspace, agentDir]) await mkdir(path, { mode: 0o700, recursive: true })
  if (!raw) await writeFile(config, JSON.stringify(updated), { mode: 0o600, flag: 'wx' })
  else if (JSON.stringify(current) !== JSON.stringify(updated)) await saveBridgeState(config, updated)
}

async function hasOAuthProfile(timeout = 90_000) {
  const { stdout } = await cli(executable, ['models', 'auth', 'list', '--agent', identity, '--provider', 'openai', '--json'],
    { timeout, signal: stop.signal })
  const result = JSON.parse(stdout) as { agentId: string; agentDir: string; authStatePath: string;
    profiles: { id: string; type: string; provider: string }[] }
  const expandHome = (path: string) => resolve(path.replace(/^\$OPENCLAW_HOME(?=\/)|^~(?=\/)/, home))
  const authPath = expandHome(result.authStatePath)
  // This CLI may address the shared auth database as agents/main inside the dedicated volume.
  if (result.agentId !== identity || expandHome(result.agentDir) !== agentDir ||
      !authPath.startsWith(state + '/agents/') || !authPath.endsWith('/agent/openclaw-agent.sqlite')) {
    throw Error('Unexpected OAuth state owner')
  }
  if (result.profiles.some(profile => profile.id !== profileId || profile.type !== 'oauth' || profile.provider !== 'openai')) {
    throw Error('Unexpected OAuth profile')
  }
  return result.profiles.length === 1
}

async function loginOAuth() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('OAuth login requires an interactive terminal')
  if (await hasOAuthProfile()) {
    console.log('The dedicated Codex OAuth profile is already saved.')
    return
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, ['models', 'auth', 'login', '--provider', 'openai', '--agent', identity,
      '--method', 'device-code', '--profile-id', profileId], { stdio: 'inherit', signal: stop.signal })
    child.once('error', reject)
    child.once('exit', status => status === 0 ? resolve() : reject(Error('OAuth login failed')))
  })
  if (!(await hasOAuthProfile())) throw Error('OAuth profile was not saved')
  console.log('The dedicated Codex OAuth profile was saved.')
}

async function launch() {
  delete process.env.AW_OPENCLAW_PROFILE_VERIFIED
  const provider = parseEnv(await protectedFile(providerPath))
  const mode = provider.AW_OPENCLAW_AUTH ?? process.env.AW_OPENCLAW_AUTH ?? 'api-key'
  if (mode !== 'api-key' && mode !== 'codex-oauth') throw Error('Unsupported provider auth mode')
  const model = provider.AW_OPENCLAW_MODEL ?? process.env.AW_OPENCLAW_MODEL ?? ''
  const keyPattern = /^(OPENAI|ANTHROPIC|GEMINI|GOOGLE|OPENROUTER|MISTRAL|ZAI|MOONSHOT|XAI|DEEPSEEK|GROQ|CEREBRAS)_API_KEY$/
  const oauth = mode === 'codex-oauth'
  if (oauth) {
    for (const name of Object.keys(process.env)) if (keyPattern.test(name) || name === 'CODEX_API_KEY') delete process.env[name]
  }
  Object.assign(process.env, {
    OPENCLAW_HOME: home, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: config,
    AW_AGENT_TOKEN_FILE: tokenPath, AW_EXPECTED_AGENT_ID: agentId, AW_OPENCLAW_AGENT_ID: identity,
    AW_OPENCLAW_LOCAL: '1', AW_OPENCLAW_BIN: executable,
    AW_BRIDGE_WORK_ROOT: workspace, AW_COLLABORATION_STATE_DIR: join(home, 'collaboration'),
    AW_RESULT_CACHE_DIR: join(home, 'job-results'),
  })
  if (oauth) await prepareConfig(mode, model)
  if (process.argv[2] === '--oauth-login') {
    if (!oauth) throw Error('Codex OAuth mode must be selected')
    await loginOAuth()
    return
  }
  let previous = ''
  while (!stop.signal.aborted) {
    const token = (await protectedFile(tokenPath)).trim()
    const apiSettings = oauth ? {} : parseEnv(await protectedFile(providerPath))
    const apiModel = apiSettings.AW_OPENCLAW_MODEL ?? model
    const apiKeys = Object.entries(apiSettings).filter(([name, value]) => keyPattern.test(name) && value?.trim())
    if (token && !new RegExp('^aw_' + agentId + '_[A-Za-z0-9_-]+$').test(token)) {
      throw Error('Unexpected workspace credential identity')
    }
    const phase = !token ? 'awaiting_workspace_token' : oauth
      ? (await checkStartupProfile(hasOAuthProfile, stop.signal, details =>
        console.warn(JSON.stringify({ event: 'profile_check_failed', service: identity, ...details })))
        ? 'oauth_saved' : 'awaiting_oauth_login')
      : !apiModel || !apiKeys.length ? 'awaiting_provider' : 'ready'
    if (phase !== previous) console.log(JSON.stringify({ event: phase, service: identity }))
    previous = phase
    if (phase !== 'ready' && phase !== 'oauth_saved') {
      await delay(15000, undefined, { signal: stop.signal }).catch(() => {})
      continue
    }
    if (!oauth) {
      await prepareConfig(mode, apiModel)
      Object.assign(process.env, Object.fromEntries(apiKeys))
    }
    if (phase === 'oauth_saved') process.env.AW_OPENCLAW_PROFILE_VERIFIED = '1'
    await import('../openclaw/index.js')
    return
  }
}

void launch().catch(() => {
  if (stop.signal.aborted) return
  console.error(JSON.stringify({ event: 'bridge_boot_failed', service: identity }))
  process.exitCode = 1
})
