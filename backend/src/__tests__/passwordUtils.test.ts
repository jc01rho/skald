import crypto from 'crypto'
import { checkPassword, makePassword } from '../lib/passwordUtils'

describe('passwordUtils', () => {
    it('verifies a Django pbkdf2_sha256 hash', async () => {
        const salt = 'testsalt'
        const iterations = 1000
        const derived = crypto.pbkdf2Sync('correct horse', salt, iterations, 32, 'sha256')
        const hash = `pbkdf2_sha256$${iterations}$${salt}$${derived.toString('base64')}`

        await expect(checkPassword('correct horse', hash)).resolves.toBe(true)
        await expect(checkPassword('wrong horse', hash)).resolves.toBe(false)
    })

    it('round-trips a password created by makePassword', async () => {
        const hash = await makePassword('s3cret-pass')

        expect(hash.startsWith('pbkdf2_sha256$260000$')).toBe(true)
        await expect(checkPassword('s3cret-pass', hash)).resolves.toBe(true)
        await expect(checkPassword('other-pass', hash)).resolves.toBe(false)
    })

    it('rejects an unsupported algorithm', async () => {
        await expect(checkPassword('x', 'md5$1$salt$hash')).rejects.toThrow('Unsupported algorithm')
    })
})
