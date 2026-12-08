// PR gate: every pull request states whether it bumps the plugin version.
// The "## Version" section starts with "Bump: yes" or "Bump: no" and a reason.
// yes: the head version is higher than the base, manifests agree and CHANGELOG has it.
// no: the version stays as on the base, and the reason says why.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { versions, checkChangelog } from './version.mjs';

const MIN_REASON_CHARS = 10;

export function parseVersionDecision(body) {
  const text = String(body ?? '').replace(/\r\n?/g, '\n');
  const section = text.match(/^##[ \t]+Version[ \t]*\n([\s\S]*?)(?=^##[ \t]|(?![\s\S]))/m);
  if (!section) return { error: 'Missing "## Version" section: start it with "Bump: yes" or "Bump: no", followed by the reason.' };
  const content = section[1].replace(/<!--[\s\S]*?-->/g, '').trim();
  const match = content.match(/^Bump:[ \t]*(yes|no)\b[ \t]*[-—:.,]?[ \t]*([\s\S]*)$/i);
  if (!match) return { error: '"## Version" must start with "Bump: yes" or "Bump: no".' };
  const reason = match[2].trim();
  if (reason.length < MIN_REASON_CHARS) return { error: `"## Version" needs a reason for the decision (at least ${MIN_REASON_CHARS} characters).` };
  return { bump: match[1].toLowerCase() === 'yes', reason };
}

const compare = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
};

export function checkVersionDecision({ body, baseVersion, headVersions, changelogError }) {
  const decision = parseVersionDecision(body);
  if (decision.error) return decision.error;
  const distinct = [...new Set(headVersions.map(([, v]) => v))];
  if (distinct.length !== 1) return `Manifest versions disagree:\n${headVersions.map(([f, v]) => `${f}: ${v}`).join('\n')}`;
  const head = distinct[0];
  if (decision.bump) {
    if (baseVersion && compare(head, baseVersion) <= 0) return `"Bump: yes" but the version is ${head}, not higher than ${baseVersion} on the base; run node scripts/bump-version.mjs <x.y.z>.`;
    if (changelogError) return changelogError;
  } else if (baseVersion && head !== baseVersion) {
    return `"Bump: no" but the version changed from ${baseVersion} to ${head}.`;
  }
  return null;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    const pr = event.pull_request;
    if (!pr) throw new Error('Not a pull_request event.');
    const base = versions(pr.base.sha, { tolerateMissing: true, strict: false });
    const headVersions = versions(pr.head.sha);
    const error = checkVersionDecision({
      body: pr.body,
      baseVersion: base[0]?.[1] ?? null,
      headVersions,
      changelogError: checkChangelog(headVersions[0][1], { revision: pr.head.sha }),
    });
    if (error) throw new Error(error);
    console.log('Version decision OK.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
