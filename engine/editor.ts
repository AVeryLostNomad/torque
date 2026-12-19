import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { listModels } from './agent/models.ts'
import { dataDir, profile } from './profile.ts'
import { serve, type Configuration } from './editor/server.ts'

async function configuration(): Promise<Configuration> {
  let model = 'default'
  let env: Record<string, string> = {}
  // Don't initialize a desktop profile (or prompt for a new keychain entry) for a standalone editor.
  if (existsSync(join(dataDir, 'desktop.sqlite'))) {
    const { settings, store } = await profile()
    store.close()
    env = { ...settings.apiKeys }
    if (settings.provider === 'omp') model = settings.model
  }
  // Never combine a key from one source with a custom API endpoint from another.
  if (process.env.OPENAI_BASE_URL || process.env.OPENAI_API_KEY) {
    delete env.OPENAI_API_KEY
    delete env.OPENAI_BASE_URL
    delete env.OPENAI_MODEL
    delete env.OPENAI_FORMAT
    for (const name of Object.keys(env)) if (name.startsWith('MODEL_')) delete env[name]
    model = 'default'
  }
  if (process.env.AZURE_OPENAI_RESOURCE || process.env.AZURE_OPENAI_ACCESS_TOKEN || process.env.AZURE_OPENAI_API_KEY) {
    for (const name of Object.keys(env)) if (name.startsWith('AZURE_OPENAI_')) delete env[name]
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (
      !value ||
      !/(?:_API_KEY|^HF_TOKEN|^DEEPINFRA_TOKEN|^OPENAI_(?:BASE_URL|MODEL|FORMAT)|^AZURE_OPENAI_(?:RESOURCE|DEPLOYMENT|ACCESS_TOKEN)|^GOOGLE_CLOUD_(?:PROJECT|LOCATION|ACCESS_TOKEN)|^AWS_BEARER_TOKEN_BEDROCK|^AWS_REGION)$/.test(
        name
      )
    )
      continue
    env[name] = value.trim()
    delete process.env[name]
  }
  if (env.OPENAI_MODEL && model === 'default') model = `openai/${env.OPENAI_MODEL}`
  return { env, model, models: await listModels(env) }
}

export async function serveEditor(): Promise<void> {
  await serve(process.stdin, process.stdout, configuration)
}
