// Split from the former monolithic src/db.ts (see db/index.ts for the
// re-export surface and boot orchestration).
//
// Read/write access to vault_bindings (migration 0062, #985 group 7/8) plus
// the one-time migrator that copies an existing install's
// store/vault-bindings.json into it. Unlike group 6's costops-config.json,
// the WHOLE file's content moves here -- nothing else lives in
// vault-bindings.json, so it is fully retired (see retireVaultBindingsFile
// in db/index.ts), not merely one field of it.
//
// SECURITY: this module never stores or returns an actual secret value --
// only the metadata a binding is (which vault_secret_id maps to which
// env_var, and which MCP file/server it syncs into). See the migration
// file's own header comment for the full rationale.


import { dbx } from './facade.js'


export interface VaultBindingTarget {
  mcpFilePath: string
  serverName: string
}

export interface VaultBinding {
  vaultSecretId: string
  envVar: string
  targets: VaultBindingTarget[]
}

interface VaultBindingRow {
  vault_secret_id: string
  env_var: string
  targets: string
  tenant_id: string
}

function rowToBinding(row: VaultBindingRow): VaultBinding {
  let targets: VaultBindingTarget[]
  try { targets = JSON.parse(row.targets) } catch { targets = [] }
  return { vaultSecretId: row.vault_secret_id, envVar: row.env_var, targets }
}

export async function listVaultBindings(tenantId: string = 'default'): Promise<VaultBinding[]> {
  const rows = await dbx.all<VaultBindingRow>(
    'SELECT vault_secret_id, env_var, targets, tenant_id FROM vault_bindings WHERE tenant_id = ? ORDER BY vault_secret_id, env_var',
    tenantId,
  )
  return rows.map(rowToBinding)
}

// Insert-or-replace keyed by (vaultSecretId, envVar, tenantId) -- mirrors
// the pre-migration addBinding()'s find-by-pair-and-replace semantics.
export async function upsertVaultBinding(tenantId: string, binding: VaultBinding): Promise<void> {
  await dbx.run(`
    INSERT INTO vault_bindings (vault_secret_id, env_var, targets, tenant_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, unixepoch(), unixepoch())
    ON CONFLICT(vault_secret_id, env_var, tenant_id) DO UPDATE SET
      targets = excluded.targets,
      updated_at = excluded.updated_at
  `, binding.vaultSecretId, binding.envVar, JSON.stringify(binding.targets), tenantId)
}

// Returns true iff a matching row existed and was deleted -- mirrors
// removeBinding()'s pre-migration boolean return.
export async function deleteVaultBinding(tenantId: string, vaultSecretId: string, envVar: string): Promise<boolean> {
  const result = await dbx.run(
    'DELETE FROM vault_bindings WHERE vault_secret_id = ? AND env_var = ? AND tenant_id = ?',
    vaultSecretId, envVar, tenantId,
  )
  return result.changes > 0
}

// Returns the bindings that were deleted (their targets are still needed by
// the caller -- removeBindingsForSecret() -- to strip the env var from each
// target MCP file before the row itself disappears). ONE statement: DELETE ... RETURNING hands back exactly the rows it
// deleted. A SELECT followed by a DELETE in one transaction was enough on SQLite (the facade's transaction lock), but
// on PostgreSQL (READ COMMITTED, no global lock) a binding written between the two was deleted without being returned,
// and its target MCP file kept the env var of a secret that no longer exists.
export async function deleteVaultBindingsForSecret(tenantId: string, vaultSecretId: string): Promise<VaultBinding[]> {
  const rows = await dbx.all<VaultBindingRow>(
    'DELETE FROM vault_bindings WHERE vault_secret_id = ? AND tenant_id = ? RETURNING vault_secret_id, env_var, targets, tenant_id',
    vaultSecretId, tenantId,
  )
  return rows.map(rowToBinding)
}

// Whole-value replace within a transaction: used by fleet-transfer import
// (P3 semantics, matching the old whole-file overwrite this store used to
// get from trackedWrite('vault-bindings.json', ...)).
export async function replaceVaultBindings(tenantId: string, bindings: VaultBinding[]): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  await dbx.tx(async (tx) => {
    await tx.run('DELETE FROM vault_bindings WHERE tenant_id = ?', tenantId)
    for (const b of bindings) {
      await tx.run(
        `INSERT INTO vault_bindings (vault_secret_id, env_var, targets, tenant_id, created_at, updated_at)
         VALUES (@vault_secret_id, @env_var, @targets, @tenant_id, @now, @now)`,
        {
          vault_secret_id: b.vaultSecretId,
          env_var: b.envVar,
          targets: JSON.stringify(b.targets ?? []),
          tenant_id: tenantId,
          now,
        },
      )
    }
  })
}
