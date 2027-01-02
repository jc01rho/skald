import crypto from 'crypto'

const pbkdf2 = (password: string, salt: string, iterations: number, keylen: number): Promise<Buffer> =>
    new Promise((resolve, reject) => {
        crypto.pbkdf2(password, salt, iterations, keylen, 'sha256', (error, derivedKey) => {
            if (error) {
                reject(error)
            } else {
                resolve(derivedKey)
            }
        })
    })

/**
 * Verify a password hash against a plaintext password. This follows the same algorithm as Django.
 * @param {string} password - Plaintext password to check
 * @param {string} hash - e.g. "pbkdf2_sha256$260000$salt$hash"
 * @returns {Promise<boolean>}
 */
export async function checkPassword(password: string, hash: string): Promise<boolean> {
    const [algorithm, iterationsStr, salt, expectedHash] = hash.split('$')
    if (algorithm !== 'pbkdf2_sha256') {
        throw new Error(`Unsupported algorithm: ${algorithm}`)
    }

    const iterations = parseInt(iterationsStr, 10)
    const derived = await pbkdf2(password, salt, iterations, 32)
    const expected = Buffer.from(expectedHash, 'base64')

    // Constant-time comparison to avoid timing attacks
    return crypto.timingSafeEqual(derived, expected)
}

export async function makePassword(password: string): Promise<string> {
    const algorithm = 'pbkdf2_sha256'
    const iterations = 260000
    const salt = crypto.randomBytes(12).toString('base64')
    const derived = await pbkdf2(password, salt, iterations, 32)
    const hash = derived.toString('base64')
    return `${algorithm}$${iterations}$${salt}$${hash}`
}
