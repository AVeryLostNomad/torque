// Torque's alert sounds, made here from sine waves: no audio file ships with
// the app and no system beep is borrowed.

export const rate = 44_100
export type Sound = 'done' | 'request' | 'failed'
export const sounds = ['done', 'request', 'failed'] as const satisfies readonly Sound[]
/** When a note is struck (seconds), its pitch, and where it sits between the
 * left (-1) and right (1) speaker. */
export type Note = { at: number; hz: number; pan: number }
export type Samples = { left: Float32Array; right: Float32Array }

const A4 = 440.0
const C5 = 523.25
const E5 = 659.26
const G5 = 783.99
const C6 = 1046.5
const D6 = 1174.66
// One key and one voice, so the three are heard as a family.
export const scores: Record<Sound, Note[]> = {
  // Up a C major triad onto its root: settled.
  done: [
    { at: 0, hz: E5, pan: -0.3 },
    { at: 0.1, hz: G5, pan: 0 },
    { at: 0.2, hz: C6, pan: 0.3 },
  ],
  // Up an open fifth and left on the second degree, like a question.
  request: [
    { at: 0, hz: G5, pan: -0.25 },
    { at: 0.16, hz: D6, pan: 0.25 },
  ],
  // The same first note, then down the relative minor: lower and slower.
  failed: [
    { at: 0, hz: E5, pan: 0.3 },
    { at: 0.13, hz: C5, pan: 0 },
    { at: 0.26, hz: A4, pan: -0.3 },
  ],
}
// A struck bar: the fundamental rings, each overtone is quieter and dies
// sooner. The top one is a hair sharp, which is what makes it a bell and not
// an organ. [multiple of the pitch, level, seconds to fall to 1/e]
const partials = [
  [1, 1, 0.15],
  [2, 0.22, 0.085],
  [3, 0.07, 0.055],
  [4.02, 0.04, 0.035],
] as const
// A soft mallet: the note swells in instead of starting with a click.
const attack = 0.008
// How long the last note rings, and the fade that takes it to true silence.
const ring = 0.44
const release = 0.06
// Each ear hears the note a fraction of a cent apart: width without a chorus.
const spread = 0.0005

/** The stereo samples of a sound, scaled so the loudest one is `peak` (1 is
 * full scale). The first and last samples are silent. */
export function synthesize(sound: Sound, peak = 0.4): Samples {
  const notes = scores[sound]
  const length = Math.round((notes.at(-1)!.at + ring) * rate)
  const left = new Float32Array(length)
  const right = new Float32Array(length)
  for (const note of notes) {
    const start = Math.round(note.at * rate)
    const angle = ((note.pan + 1) * Math.PI) / 4
    const toLeft = Math.cos(angle)
    const toRight = Math.sin(angle)
    for (const [multiple, level, decay] of partials) {
      const step = (2 * Math.PI * note.hz * multiple) / rate
      for (let i = start; i < length; i++) {
        const n = i - start
        const t = n / rate
        const swell = t < attack ? 0.5 - 0.5 * Math.cos((Math.PI * t) / attack) : 1
        const loud = level * swell * Math.exp(-t / decay)
        left[i] += toLeft * loud * Math.sin(step * (1 - spread) * n)
        right[i] += toRight * loud * Math.sin(step * (1 + spread) * n)
      }
    }
  }
  const fade = Math.round(release * rate)
  let loudest = 0
  for (let i = 0; i < length; i++) {
    const remaining = length - 1 - i
    if (remaining < fade) {
      const gain = 0.5 - 0.5 * Math.cos((Math.PI * remaining) / fade)
      left[i] *= gain
      right[i] *= gain
    }
    loudest = Math.max(loudest, Math.abs(left[i]), Math.abs(right[i]))
  }
  const scale = peak / loudest
  for (let i = 0; i < length; i++) {
    left[i] *= scale
    right[i] *= scale
  }
  return { left, right }
}

/** A 16-bit stereo PCM WAV file holding the samples. */
export function wav({ left, right }: Samples) {
  const size = left.length * 4
  const file = new DataView(new ArrayBuffer(44 + size))
  const tag = (at: number, text: string) => {
    for (let i = 0; i < 4; i++) file.setUint8(at + i, text.charCodeAt(i))
  }
  tag(0, 'RIFF')
  file.setUint32(4, 36 + size, true)
  tag(8, 'WAVE')
  tag(12, 'fmt ')
  file.setUint32(16, 16, true)
  // PCM, two channels.
  file.setUint16(20, 1, true)
  file.setUint16(22, 2, true)
  file.setUint32(24, rate, true)
  file.setUint32(28, rate * 4, true)
  file.setUint16(32, 4, true)
  file.setUint16(34, 16, true)
  tag(36, 'data')
  file.setUint32(40, size, true)
  for (let i = 0; i < left.length; i++) {
    file.setInt16(44 + i * 4, Math.round(left[i] * 32767), true)
    file.setInt16(46 + i * 4, Math.round(right[i] * 32767), true)
  }
  return new Uint8Array(file.buffer)
}
