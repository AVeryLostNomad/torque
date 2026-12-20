import { expect, test } from 'bun:test'
import { rate, scores, sounds, synthesize, wav, type Samples } from './chime.ts'

// How much of one frequency a stretch of the sound holds (Goertzel).
function power({ left, right }: Samples, hz: number, from: number, to: number) {
  const coefficient = 2 * Math.cos((2 * Math.PI * hz) / rate)
  let previous = 0
  let before = 0
  for (let i = Math.round(from * rate); i < Math.round(to * rate); i++) {
    const next = (left[i] + right[i]) / 2 + coefficient * previous - before
    before = previous
    previous = next
  }
  return previous * previous + before * before - coefficient * previous * before
}
// Every semitone from A4 to E6: what a wrong note would be.
const semitones = Array.from({ length: 20 }, (_, step) => 440 * 2 ** (step / 12))
// The loudest of them while each note of the score is the newest one.
function heard(sound: (typeof sounds)[number]) {
  const samples = synthesize(sound)
  return scores[sound].map((note, index) => {
    const until = scores[sound][index + 1]?.at ?? note.at + 0.1
    return semitones.reduce((best, hz) =>
      power(samples, hz, note.at + 0.01, until) > power(samples, best, note.at + 0.01, until) ? hz : best
    )
  })
}
const peak = ({ left, right }: Samples) => Math.max(...left.map(Math.abs), ...right.map(Math.abs))

test.each(sounds)('%s is short, well below clipping and has no click at either end', (sound) => {
  const samples = synthesize(sound)
  const seconds = samples.left.length / rate
  expect(samples.right.length).toBe(samples.left.length)
  expect(seconds).toBeGreaterThan(0.4)
  expect(seconds).toBeLessThanOrEqual(0.7)
  expect(peak(samples)).toBeCloseTo(0.4, 3)
  for (const channel of [samples.left, samples.right]) {
    expect(Math.abs(channel[0])).toBe(0)
    expect(Math.abs(channel.at(-1)!)).toBe(0)
    // The first and last millisecond stay near silence.
    const edge = Math.round(0.001 * rate)
    expect(Math.max(...channel.subarray(0, edge).map(Math.abs))).toBeLessThan(0.02)
    expect(Math.max(...channel.subarray(-edge).map(Math.abs))).toBeLessThan(0.02)
    // No jump between neighbouring samples beyond what its highest note
    // makes: a larger one is heard as a tick.
    let step = 0
    for (let i = 1; i < channel.length; i++) step = Math.max(step, Math.abs(channel[i] - channel[i - 1]))
    expect(step).toBeLessThan(0.12)
  }
  // The two channels differ a little: width, not two copies.
  expect(samples.left).not.toEqual(samples.right)
})

test.each(sounds)('%s sounds the notes it was written with', (sound) => {
  const written = scores[sound].map((note) => note.hz)
  const found = heard(sound)
  expect(found.length).toBe(written.length)
  found.forEach((hz, index) => expect(Math.abs(hz - written[index])).toBeLessThan(written[index] * 0.01))
})

test('done rises to its highest note, a request rises, a failure falls to the lowest note of all', () => {
  const done = heard('done')
  const request = heard('request')
  const failed = heard('failed')
  expect(done).toEqual([...done].sort((a, b) => a - b))
  expect(request).toEqual([...request].sort((a, b) => a - b))
  expect(failed).toEqual([...failed].sort((a, b) => b - a))
  expect(failed.at(-1)!).toBeLessThan(Math.min(...done, ...request))
  // Three different gestures, in notes and in samples.
  expect(new Set([done, request, failed].map(String)).size).toBe(3)
  expect(new Set(sounds.map((sound) => Buffer.from(wav(synthesize(sound))).toString('base64'))).size).toBe(3)
  // A major third and a fourth up for done; an open fifth for a request.
  expect(done[1] / done[0]).toBeCloseTo(2 ** (3 / 12), 2)
  expect(request[1] / request[0]).toBeCloseTo(2 ** (7 / 12), 2)
})

test('the file is 16-bit stereo PCM WAV with consistent sizes, quieter when asked', () => {
  const samples = synthesize('done')
  const bytes = wav(samples)
  const file = new DataView(bytes.buffer)
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4))
  const data = samples.left.length * 4
  expect(bytes.length).toBe(44 + data)
  expect([tag(0), tag(8), tag(12), tag(36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data'])
  expect(file.getUint32(4, true)).toBe(bytes.length - 8)
  expect(file.getUint32(16, true)).toBe(16)
  expect([file.getUint16(20, true), file.getUint16(22, true)]).toEqual([1, 2])
  expect(file.getUint32(24, true)).toBe(rate)
  expect(file.getUint32(28, true)).toBe(rate * 4)
  expect([file.getUint16(32, true), file.getUint16(34, true)]).toEqual([4, 16])
  expect(file.getUint32(40, true)).toBe(data)
  const loudest = (file: DataView) => {
    let most = 0
    for (let at = 44; at < file.byteLength; at += 2) most = Math.max(most, Math.abs(file.getInt16(at, true)))
    return most
  }
  expect(loudest(file)).toBe(Math.round(0.4 * 32767))
  expect(loudest(new DataView(wav(synthesize('done', 0.12)).buffer))).toBe(Math.round(0.12 * 32767))
})
