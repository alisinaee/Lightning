/** Where a person can reach the project: the Help menu and Settings → General open these. */
export const REPO_URL = 'https://github.com/alisinaee/Lightning'

const SYSTEMS: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }

/** The bug form with the version and system filled in. Nothing else is sent: a report can hold
 * addresses and folder names, so the person pastes what they want to share. The names match the
 * field ids in .github/ISSUE_TEMPLATE/bug_report.yml. */
export function reportProblemUrl(version: string, platform: string): string {
  const query = new URLSearchParams({ template: 'bug_report.yml', version })
  const system = SYSTEMS[platform]
  if (system) query.set('system', system)
  return `${REPO_URL}/issues/new?${query}`
}

export const SUGGEST_FEATURE_URL = `${REPO_URL}/issues/new?template=feature_request.yml`
