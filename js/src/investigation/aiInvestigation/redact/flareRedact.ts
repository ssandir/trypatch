import { createVault, type Vault, type VaultOptions } from 'flare-redact'

export function createInvestigationVault (options: VaultOptions | false | undefined): Vault | undefined {
    return options === false ? undefined : createVault(options)
}

export function redactInvestigationText (text: string, vault: Vault | undefined): string {
    return vault ? String(vault.redact(text)) : text
}

export function restoreInvestigationResponse<T> (
    value: T,
    vault: Vault | undefined,
): T {
    if (!vault) {
        return value
    }

    return vault.restore(value)
}
