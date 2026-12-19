import { writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { basename } from 'node:path'
import { z } from 'zod'
import { local, sensitive, statIfPresent } from '../../git/files.ts'
import type { DirectRequest, Tool } from '../contracts.ts'
import { approve, key, parse, request, result, tool } from './common.ts'

const searchResults = z.object({
  success: z.literal(true),
  data: z.object({
    web: z.array(z.object({ title: z.string().optional(), url: z.string(), description: z.string().optional() })),
  }),
})
const page = z.object({
  success: z.literal(true),
  data: z.object({ markdown: z.string(), metadata: z.object({ statusCode: z.number().optional() }).optional() }),
})
const image = z.object({ data: z.array(z.object({ b64_json: z.string().base64() })).nonempty() })

function publicUrl(raw: string) {
  const url = URL.parse(raw)
  if (
    !url ||
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port ||
    !url.hostname.includes('.') ||
    url.hostname.endsWith('.') ||
    isIP(url.hostname) ||
    /\.(?:local|localhost|internal|home|lan|arpa|test|invalid)\.?$/i.test(url.hostname)
  ) {
    throw Error('Use a public HTTP(S) URL without credentials or a custom port.')
  }
  return url.href
}

function usesOpenAI(req: DirectRequest) {
  return !req.env?.OPENAI_BASE_URL || req.env.OPENAI_BASE_URL === 'https://api.openai.com/v1'
}

async function post(
  req: DirectRequest,
  path: 'search' | 'scrape' | 'images/generations' | 'audio/speech',
  data: object,
  title: string,
  disclosure = ''
) {
  const web = path === 'search' || path === 'scrape'
  if (!web && !usesOpenAI(req))
    throw Error('A custom endpoint key cannot be sent to OpenAI for image or speech generation.')
  const variable = web ? 'FIRECRAWL_API_KEY' : 'OPENAI_API_KEY'
  const token = key(req, variable)
  const base = web ? 'https://api.firecrawl.dev/v2/' : 'https://api.openai.com/v1/'
  const body = JSON.stringify(data)
  await approve(req, title, disclosure ? `${disclosure}\n${body}` : body)
  if (key(req, variable) !== token || (!web && !usesOpenAI(req)))
    throw Error('Service credentials changed. Request access again.')
  return request(
    req,
    base + path,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body,
    },
    (web ? 4 : 16) * 1024 * 1024
  )
}

async function destination(req: DirectRequest, path: string) {
  if (sensitive(path)) throw Error('Cannot write to a private path.')
  const target = await local(req.cwd, path)
  if (await statIfPresent(target)) throw Error('Choose a new file in an existing workspace directory.')
}

async function save(req: DirectRequest, path: string, data: Buffer) {
  req.signal.throwIfAborted()
  await writeFile(await local(req.cwd, path), data, { flag: 'wx', mode: 0o600, signal: req.signal })
}

const output = z.string().max(512).describe('New relative workspace file, in an existing directory. Never overwrites.')

export function cloudTools(req: DirectRequest) {
  const tools: Tool[] = []
  if (req.env?.FIRECRAWL_API_KEY?.trim())
    tools.push(
      tool(
        'web_search',
        'Search the public web with Firecrawl for links and snippets. Cite source URLs. Requires FIRECRAWL_API_KEY.',
        z.strictObject({ query: z.string().trim().min(1).max(500), limit: z.int().min(1).max(20).optional() }),
        async ({ query, limit = 5 }) => {
          const body = { query, limit, sources: [{ type: 'web' }] }
          const response = await post(req, 'search', body, 'Send search to Firecrawl? Uses API credits.')
          const hits = searchResults.safeParse(parse(response.toString()))
          if (!hits.success) throw Error('Firecrawl did not return web results.')
          return result(req, JSON.stringify(hits.data.data.web.slice(0, limit)))
        }
      ),
      tool(
        'web_read',
        'Read a public HTTP(S) URL as Markdown via Firecrawl. Requires FIRECRAWL_API_KEY.',
        z.strictObject({ url: z.string().max(4096), fresh: z.boolean().optional() }),
        async ({ url, fresh }) => {
          const body = {
            url: publicUrl(url),
            formats: ['markdown'],
            onlyMainContent: true,
            ...(fresh && { maxAge: 0 }),
          }
          const response = await post(req, 'scrape', body, 'Send URL to Firecrawl? Uses API credits.')
          const doc = page.safeParse(parse(response.toString()))
          if (!doc.success) throw Error('Firecrawl did not return Markdown.')
          const { markdown, metadata } = doc.data.data
          if (metadata?.statusCode && metadata.statusCode >= 400)
            throw Error(`Page returned HTTP ${metadata.statusCode}.`)
          return result(req, `${body.url}\n${markdown}`)
        }
      )
    )
  if (usesOpenAI(req) && req.env?.OPENAI_API_KEY?.trim())
    tools.push(
      tool(
        'generate_image',
        'Generate one PNG with OpenAI (paid; OPENAI_API_KEY). Returns an image; optionally save it in the workspace.',
        z.strictObject({
          prompt: z.string().trim().min(1).max(16_000),
          size: z.enum(['1024x1024', '1024x1536', '1536x1024']).optional(),
          quality: z.enum(['low', 'medium', 'high']).optional(),
          path: output.regex(/\.png$/i).optional(),
        }),
        async ({ prompt, size = '1024x1024', quality = 'medium', path }) => {
          if (path) await destination(req, path)
          const response = await post(
            req,
            'images/generations',
            { model: 'gpt-image-1.5', prompt, size, quality, n: 1, output_format: 'png' },
            'Send prompt to OpenAI? Paid image generation.',
            `Billed for prompt and one image at your API rates.${path ? ` Create ${JSON.stringify(path)}.` : ''}`
          )
          const generated = image.safeParse(parse(response.toString()))
          if (!generated.success) throw Error('OpenAI did not return an image.')
          const base64 = generated.data.data[0].b64_json
          if (!base64.startsWith('iVBORw0KGgo')) throw Error('Invalid PNG response.')
          if (path) await save(req, path, Buffer.from(base64, 'base64'))
          return {
            text: path ? `Generated ${path}.` : 'Generated one PNG.',
            image: { base64, mime: 'image/png', name: path ? basename(path) : 'generated.png' },
          }
        }
      ),
      tool(
        'tts',
        'Save AI-generated speech to a new MP3 via OpenAI (paid; OPENAI_API_KEY). Tell listeners this is AI speech.',
        z.strictObject({
          text: z.string().trim().min(1).max(4096),
          voice: z.enum(['alloy', 'coral', 'echo', 'nova', 'onyx', 'sage', 'shimmer']).optional(),
          path: output.regex(/\.mp3$/i),
        }),
        async ({ text, voice = 'coral', path }) => {
          await destination(req, path)
          const audio = await post(
            req,
            'audio/speech',
            { model: 'gpt-4o-mini-tts', input: text, voice, response_format: 'mp3' },
            'Send text to OpenAI? Paid speech synthesis.',
            `Billed for text and audio at your API rates. Create ${JSON.stringify(path)}.`
          )
          if (audio.toString('ascii', 0, 3) !== 'ID3' && !(audio[0] === 255 && (audio[1] & 224) === 224))
            throw Error('Invalid MP3 response.')
          await save(req, path, audio)
          return { text: `Saved AI-generated speech to ${path}. Disclose that this is an AI voice.` }
        }
      )
    )
  return tools
}
