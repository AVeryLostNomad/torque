import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export function keyBytes(value: string) {
  const key = Buffer.from(value, 'base64')
  if (key.length !== 32 || key.toString('base64') !== value) throw Error('Provide a 32-byte key encoded as base64.')
  return key
}

// Authenticate the row address as well as its contents. An encrypted backup can
// neither disclose a value nor move it between users, projects or versions.
export class Sealed {
  constructor(private readonly key: Buffer) {}

  seal(scope: string, name: string, value: unknown): Buffer {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce)
    cipher.setAAD(Buffer.from(JSON.stringify([scope, name])))
    const body = cipher.update(JSON.stringify(value), 'utf8')
    const end = cipher.final()
    return Buffer.concat([nonce, cipher.getAuthTag(), body, end])
  }

  open<T>(scope: string, name: string, data: Uint8Array): T {
    const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12))
    decipher.setAAD(Buffer.from(JSON.stringify([scope, name])))
    decipher.setAuthTag(data.subarray(12, 28))
    const plain = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()])
    return JSON.parse(plain.toString()) as T
  }
}
