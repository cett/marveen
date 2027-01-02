#!/usr/bin/env node
// Print the done-notice recipient from the vault, and only that entry: no argument selects another id.
// Called by scripts/send-digest-email.py with a clean environment. The vault it reads is the one beside this file's
// own project root (dist/web/vault.js resolves the store from its own location).
//
// stdout: the address, nothing else. Exit 0: printed. Exit 3: there is no entry. Exit 1: the vault cannot be read.
// The value is never written to stderr or to a log.
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

// stdout carries the value only: whatever the vault module logs (a key migration notice) goes to stderr.
process.env.LOG_TO_STDERR = '1'
process.env.NODE_ENV = 'production'

try {
  const { readDoneNoticeRecipient } = await import(join(projectRoot, 'dist', 'web', 'vault.js'))
  const value = readDoneNoticeRecipient()
  if (value === null) {
    process.exitCode = 3
  } else {
    process.stdout.write(value)
  }
} catch (err) {
  process.stderr.write(`done-notice-recipient: the vault cannot be read (${err?.name ?? 'Error'})\n`)
  process.exitCode = 1
}
