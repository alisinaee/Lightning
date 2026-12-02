// electron-builder afterSign hook: on a Mac that has a local signing identity, the finished app is
// signed with it instead of ad hoc.
//
// Why: an ad hoc signature changes with every build, so macOS treats each update as a new app and
// asks again for the "Lightning Safe Storage" keychain item. A self-signed identity gives every
// build the same designated requirement (the certificate's hash), so "Always Allow" given once
// holds across updates.
//
// electron-builder only signs with identities macOS trusts, and a self-signed one is not trusted,
// so it signs ad hoc first (mac.identity '-') and this re-signs the outer bundle. The nested
// helpers keep their ad hoc signatures; the keychain is read by the main process.
//
// The identity is "Lightning Local" unless LIGHTNING_SIGN_IDENTITY names another; '-' turns this
// off. Without the identity in the keychain nothing changes (ad hoc, as before).

import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const DEFAULT_IDENTITY = 'Lightning Local'

/** @param {import('electron-builder').AfterPackContext} context */
export default async function signMacLocal(context) {
  if (context.electronPlatformName !== 'darwin') return
  const identity = process.env.LIGHTNING_SIGN_IDENTITY ?? DEFAULT_IDENTITY
  if (!identity || identity === '-') return

  const identities = execFileSync('security', ['find-identity', '-p', 'codesigning'], {
    encoding: 'utf-8'
  })
  if (!identities.includes(`"${identity}"`)) {
    console.log(`  • local signing skipped  reason=no "${identity}" identity in the keychain`)
    return
  }

  const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  const entitlements = join(context.packager.info.buildResourcesDir, 'entitlements.mac.plist')
  execFileSync(
    'codesign',
    ['--force', '--sign', identity, '--entitlements', entitlements, '--timestamp=none', app],
    { stdio: 'inherit' }
  )
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' })
  console.log(`  • signed with the local identity  identity=${identity}`)
}
