import { setTimeout as delay } from 'node:timers/promises'
import type { Inspection, Interaction, Picture } from '../types.ts'
import { launch } from './chrome.ts'
import { frameLimit, picture } from './picture.ts'
import { loopback } from './targets.ts'

const width = 1280,
  height = 800
const keyCodes: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  Space: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
}
const modifiers: Record<string, number> = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Shift: 8 }

function keyEvent(input: string) {
  const parts = input === '+' ? ['+'] : input.split('+')
  const last = parts.pop()!
  const key = last === 'Space' ? ' ' : last
  let flags = 0
  for (const mod of parts) {
    if (!Object.hasOwn(modifiers, mod)) throw new Error('Unrecognized key modifier')
    flags |= modifiers[mod]
  }
  const single = [...key].length === 1
  if (!single && !Object.hasOwn(keyCodes, key)) throw new Error('Unrecognized key')
  const code = /^[a-z]$/i.test(key)
    ? `Key${key.toUpperCase()}`
    : /^\d$/.test(key)
      ? `Digit${key}`
      : key === ' '
        ? 'Space'
        : key
  const text = flags & 7 ? '' : key === 'Enter' ? '\r' : single ? key : ''
  const windowsVirtualKeyCode = single ? key.toUpperCase().charCodeAt(0) : keyCodes[key]
  return { key, code, modifiers: flags, windowsVirtualKeyCode, text }
}

// Resolved against the actual hit-tested node (including a nested frame or shadow DOM).
const describeNode = `function () {
  let node = this.nodeType === 1 ? this : this.parentElement;
  const text = (node.innerText || node.getAttribute('aria-label') || node.getAttribute('alt') || node.placeholder || '').trim().slice(0, 700);
  const parts = [];
  while (node && parts.length < 32) {
    if (node.id && node.getRootNode().querySelectorAll('#' + CSS.escape(node.id)).length === 1) {
      parts.unshift('#' + CSS.escape(node.id));
      break;
    }
    let part = CSS.escape(node.localName), index = 1;
    for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) {
      if (prev.localName === node.localName) index++;
    }
    if (index > 1 || node.parentElement?.querySelectorAll(':scope > ' + part).length > 1) part += ':nth-of-type(' + index + ')';
    parts.unshift(part);
    node = node.parentElement;
  }
  return { selector: parts.join(' > ').slice(0, 1024), text };
}`

type AX = { role?: { value?: string }; name?: { value?: string } }
type Details = { result: { value?: { selector: string; text: string } } }

export async function webSource(value: string, signal: AbortSignal) {
  const url = loopback(value)
  const { call, loaded, pageUrl, close } = await launch(url, signal)
  try {
    await call('Page.enable')
    await call('Page.setInterceptFileChooserDialog', { enabled: true })
    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    const nav = await call<{ errorText?: string }>('Page.navigate', { url: url.href })
    if (nav.errorText) throw new Error(`Local preview navigation failed: ${nav.errorText}`)
    await Promise.race([loaded, delay(4000, undefined, { signal, ref: false })])
  } catch (error) {
    await close()
    throw error
  }

  async function capture(): Promise<Picture> {
    const { data } = await call<{ data: string }>('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 82,
      fromSurface: true,
      captureBeyondViewport: false,
    })
    if (data.length > (frameLimit * 4) / 3) return picture(Buffer.from(data, 'base64'))
    return { mime: 'image/jpeg', base64: data }
  }

  async function inspect(x: number, y: number): Promise<Inspection> {
    // DOM hit testing uses document coordinates, unlike Input.dispatchMouseEvent.
    const { cssVisualViewport: view } = await call<{ cssVisualViewport: { pageX: number; pageY: number } }>(
      'Page.getLayoutMetrics'
    )
    const { backendNodeId } = await call<{ backendNodeId: number }>('DOM.getNodeForLocation', {
      x: Math.floor(x + view.pageX),
      y: Math.floor(y + view.pageY),
    })
    const { object } = await call<{ object: { objectId: string } }>('DOM.resolveNode', { backendNodeId })
    const objectId = object.objectId
    try {
      const [details, tree] = await Promise.all([
        call<Details>('Runtime.callFunctionOn', { objectId, functionDeclaration: describeNode, returnByValue: true }),
        call<{ nodes: AX[] }>('Accessibility.getPartialAXTree', { backendNodeId, fetchRelatives: false }),
      ])
      const info = details.result.value
      if (!info) throw new Error('Element is no longer available')
      const node = tree.nodes[0]
      const name = String(node?.name?.value ?? '').slice(0, 700)
      return {
        text: [info.selector, node?.role?.value, name, info.text !== name && info.text].filter(Boolean).join('\n'),
      }
    } finally {
      if (!signal.aborted) await call('Runtime.releaseObject', { objectId }).catch(() => {})
    }
  }

  async function interact(action: Interaction): Promise<Inspection> {
    if ('x' in action) {
      const x = Math.min(width - 1, Math.floor(action.x * width))
      const y = Math.min(height - 1, Math.floor(action.y * height))
      if (action.kind === 'inspect') return inspect(x, y)
      if (action.kind === 'scroll') {
        await call('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: action.dy })
      } else {
        await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
        if (action.kind === 'click') {
          const click = { x, y, button: 'left', clickCount: 1 }
          await call('Input.dispatchMouseEvent', { type: 'mousePressed', buttons: 1, ...click })
          await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...click })
        }
      }
    } else if (action.kind === 'type') {
      await call('Input.insertText', { text: action.text })
    } else if (action.kind === 'key') {
      const { text, ...event } = keyEvent(action.text)
      await call('Input.dispatchKeyEvent', { ...event, type: text ? 'keyDown' : 'rawKeyDown', text })
      await call('Input.dispatchKeyEvent', { ...event, type: 'keyUp' })
    } else if (action.kind === 'reload') {
      await call('Page.reload', { ignoreCache: true })
    } else if (action.kind === 'back') {
      const history = await call<{ currentIndex: number; entries: { id: number; url: string }[] }>(
        'Page.getNavigationHistory'
      )
      const previous = history.entries[history.currentIndex - 1]
      if (!previous || URL.parse(previous.url)?.origin !== url.origin) throw new Error('No earlier local page')
      await call('Page.navigateToHistoryEntry', { entryId: previous.id })
    } else throw new Error('Unsupported browser interaction')
    return { text: action.kind }
  }
  return { capture, interact, pageUrl, close }
}
