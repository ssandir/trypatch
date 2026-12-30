import { createVault } from 'flare-redact'
import {
    createInvestigationVault,
    redactInvestigationText,
    restoreInvestigationResponse,
} from './flareRedact'

describe('flareRedact', () => {
    it('should redact secrets and emails by default', () => {
        const redacted = redactInvestigationText('Token sk-live-abcdefghijklmnopqrstuvwx failed for user@example.com', createInvestigationVault(undefined))

        expect(redacted).not.toContain('sk-live-abcdefghijklmnopqrstuvwx')
        expect(redacted).not.toContain('user@example.com')
    })

    it('should redact configured terms reversibly', () => {
        const secret = 'super-secret-api-key'
        const vault = createInvestigationVault({ terms: [secret] })
        const redacted = redactInvestigationText(`Authorization failed for ${secret}`, vault)

        expect(redacted).not.toContain(secret)
        expect(redacted).toMatch(/\[FR_CUSTOM_TERM_[0-9a-f]+\]/)
        expect(restoreInvestigationResponse(redacted, vault)).toContain(secret)
    })

    it('should restore structured provider responses', () => {
        const vault = createVault({
            terms: ['secret-value'],
        })
        const redacted = vault.redact({ rootCause: 'Failed with secret-value' })

        expect(restoreInvestigationResponse(redacted, vault)).toEqual({
            rootCause: 'Failed with secret-value',
        })
    })
})
