// Checks an updater signature the way the Tauri updater plugin does (minisign, Ed25519): the signature of the file
// with the public key, then the trusted comment with the global signature, and the version the comment names. Used by
// feed.mjs before a package goes into a feed, so a feed never points at bytes the installed app would refuse.
import { createHash, createPublicKey, verify } from 'node:crypto'

const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex')

// a public key or signature as Tauri writes it: base64 of the minisign text
const text = base64 => Buffer.from(base64.trim(), 'base64').toString('utf8')

export function readPublicKey(base64) {
  const lines = text(base64).split('\n')
  const raw = Buffer.from(lines[1] ?? '', 'base64')
  if (raw.length !== 42 || raw.subarray(0, 2).toString() !== 'Ed') throw new Error('not a minisign public key')
  return {
    id: Buffer.from(raw.subarray(2, 10)).reverse().toString('hex').toUpperCase(),
    key: createPublicKey({ key: Buffer.concat([SPKI_ED25519, raw.subarray(10)]), format: 'der', type: 'spki' }),
    rawId: raw.subarray(2, 10),
  }
}

// the trusted comment's fields (tab separated name:value)
export function trustedFields(comment) {
  const fields = {}
  for (const part of comment.split('\t')) {
    const at = part.indexOf(':')
    if (at > 0) fields[part.slice(0, at)] = part.slice(at + 1)
  }
  return fields
}

// Throws unless the signature is of these bytes by this key; returns the trusted comment's fields
export function checkSignature(bytes, signatureBase64, publicKeyBase64) {
  const pub = readPublicKey(publicKeyBase64)
  const lines = text(signatureBase64).split('\n')
  const raw = Buffer.from(lines[1] ?? '', 'base64')
  const comment = (lines[2] ?? '').replace(/^trusted comment: /, '')
  const global = Buffer.from(lines[3] ?? '', 'base64')
  if (raw.length !== 74) throw new Error('not a minisign signature')
  const alg = raw.subarray(0, 2).toString()
  if (!raw.subarray(2, 10).equals(pub.rawId)) throw new Error(`signed by another key than ${pub.id}`)
  const signature = raw.subarray(10)
  const message = alg === 'ED' ? createHash('blake2b512').update(bytes).digest() : alg === 'Ed' ? bytes : null
  if (!message) throw new Error(`unknown signature algorithm ${alg}`)
  if (!verify(null, message, pub.key, signature)) throw new Error('the signature does not match the file')
  if (global.length !== 64 || !verify(null, Buffer.concat([signature, Buffer.from(comment)]), pub.key, global)) {
    throw new Error('the trusted comment is not signed')
  }
  return trustedFields(comment)
}
