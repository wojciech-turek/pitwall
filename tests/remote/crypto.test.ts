import { describe, expect, it } from 'vitest'
import {
  deviceIdOf, exportPrivate, exportPublic, generateAgreementKey, generateSigningKey, importSigningPrivate, newContentKey, seal, sign,
  trustCode, trustCommit, unseal, unwrapContentKey, verify, wrapContentKey, b64, unb64, randomBytes
} from '@shared/remote/crypto'

describe('remote crypto', () => {
  it('base64url round-trips bytes of any length', () => {
    for (const n of [0, 1, 2, 3, 70_000]) {
      const bytes = randomBytes(n > 65536 ? 16 : n)
      const big = n > 65536 ? new Uint8Array(n).fill(7) : bytes
      expect([...unb64(b64(big))]).toEqual([...big])
    }
    expect(b64(new Uint8Array([251, 255]))).toBe('-_8')
  })

  it('a signature holds only for the same fields and key', async () => {
    const a = await generateSigningKey(true)
    const b = await generateSigningKey(true)
    const pub = await exportPublic(a.publicKey)
    const sig = await sign(a.privateKey, ['x', 'yz'])
    expect(await verify(pub, ['x', 'yz'], sig)).toBe(true)
    expect(await verify(pub, ['xy', 'z'], sig)).toBe(false) // fields can't be shifted
    expect(await verify(await exportPublic(b.publicKey), ['x', 'yz'], sig)).toBe(false)
    expect(await verify('nonsense', ['x', 'yz'], sig)).toBe(false)
    const again = await importSigningPrivate(await exportPrivate(a.privateKey))
    expect(await verify(pub, ['q'], await sign(again, ['q']))).toBe(true)
  })

  it('sealed text opens only with the same key in the same place', async () => {
    const key = await newContentKey()
    const sealed = await seal(key, ['message', 'c1', 's1', '4'], 'hello ✓')
    expect(await unseal(key, ['message', 'c1', 's1', '4'], sealed)).toBe('hello ✓')
    await expect(unseal(key, ['message', 'c1', 's1', '5'], sealed)).rejects.toThrow()
    await expect(unseal(await newContentKey(), ['message', 'c1', 's1', '4'], sealed)).rejects.toThrow()
    expect(await seal(key, ['a'], 'same')).not.toBe(await seal(key, ['a'], 'same'))
  })

  it('a wrapped content key opens only for the device it was wrapped for', async () => {
    const key = await newContentKey()
    const device = await generateAgreementKey(false)
    const other = await generateAgreementKey(false)
    const wrapped = await wrapContentKey(key, await exportPublic(device.publicKey), ['key', 'c1', 'd1'])
    const got = await unwrapContentKey(device.privateKey, wrapped, ['key', 'c1', 'd1'])
    expect(got.extractable).toBe(false)
    expect(await unseal(got, ['x'], await seal(key, ['x'], 'secret'))).toBe('secret')
    await expect(unwrapContentKey(other.privateKey, wrapped, ['key', 'c1', 'd1'])).rejects.toThrow()
    await expect(unwrapContentKey(device.privateKey, wrapped, ['key', 'c1', 'd2'])).rejects.toThrow()
  })

  it('the trust code is six digits and changes with any key, label or nonce', async () => {
    const card = { signPublic: 'S', agreementPublic: 'A', label: 'iPhone' }
    const code = await trustCode('C', card, 'n1', 'n2')
    expect(code).toMatch(/^\d{6}$/)
    expect(await trustCode('C', card, 'n1', 'n2')).toBe(code)
    const others = await Promise.all([
      trustCode('C2', card, 'n1', 'n2'), trustCode('C', { ...card, signPublic: 'S2' }, 'n1', 'n2'),
      trustCode('C', { ...card, agreementPublic: 'A2' }, 'n1', 'n2'), trustCode('C', { ...card, label: 'iPad' }, 'n1', 'n2'),
      trustCode('C', card, 'n3', 'n2'), trustCode('C', card, 'n1', 'n3')
    ])
    expect(others.filter((c) => c === code).length).toBeLessThan(2) // six digits can collide once by chance, not all
    expect(await trustCommit(card, 'n')).not.toBe(await trustCommit({ ...card, label: 'iPad' }, 'n'))
    expect(await deviceIdOf('S', 'A')).not.toBe(await deviceIdOf('A', 'S'))
  })
})
