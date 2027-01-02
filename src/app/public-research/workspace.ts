import type { CustomerResult } from '../../server/data-customer.ts';
import { entryCommand } from '../../server/delivery-command.ts';
import { recoveryGuidance } from '../../server/delivery-continuity.ts';
import { allowedViewResult, parseRequest, usablePosture } from '../../server/view-contract.ts';
import { projectProfile } from '../../server/view-profile.ts';
import type { Profile, Tile } from '../../view/contracts.ts';
import { type ViewResult, workloadBrief } from '../../view/contracts.ts';

export function workspaceInput(raw: unknown) {
  const request = parseRequest(raw);
  if (!request) return null;
  switch (request.action) {
    case 'report':
    case 'transfer':
    case 'coverage':
    case 'outcome':
    case 'reviewTarget':
    case 'directory':
    case 'engagements':
    case 'engagement':
    case 'rememberList':
    case 'profile':
      return request;
    case 'saveEntry': {
      const entry = entryCommand(request.entry, '0001-01-01', '9999-12-31');
      return entry && { ...request, entry };
    }
    default:
      return null;
  }
}

type AssessmentInput = Tile & {
  track: Profile['track'];
  scopeRevision: string;
  input: CustomerResult | null;
};
function posture(row: AssessmentInput, period: Profile['period']): ViewResult {
  if (!row.input) return { status: 'partial', profile: null };
  const value = projectProfile(
    row.input,
    {
      customer: row.customer,
      label: row.label,
      customerId: row.group,
      track: row.track,
      scope: { id: row.selection, revisionId: row.scopeRevision },
    },
    'internal',
    period,
  );
  if (!usablePosture(value) || !('profile' in value) || !value.profile)
    return { status: 'partial', profile: null };
  const { stage } = value.profile;
  if (stage !== null && (stage < 1 || stage > 7)) return { status: 'unavailable' };
  return value;
}
export function projectWorkspace(
  request: object,
  result: ViewResult | { assessmentInput: AssessmentInput },
): ViewResult {
  const period = {
    from: new Date(Date.now() - 90 * 86400000).toISOString(),
    to: new Date().toISOString(),
  };
  if ('assessmentInput' in result) {
    const parsed = parseRequest(request);
    if (parsed?.action === 'profile' && parsed.selection !== result.assessmentInput.selection)
      return { status: 'blocked' };
    return posture(result.assessmentInput, parsed?.action === 'profile' ? parsed.period : period);
  }
  if ('items' in result) {
    return {
      status: 'complete',
      items: (result.items as readonly AssessmentInput[]).map((row) => {
        const { label, group, selection, customer } = row;
        const view = posture(row, period);
        const profile = 'profile' in view ? view.profile : null;
        const health = profile?.healthHistory?.at(-1)?.score;
        return {
          label,
          group,
          selection,
          customer,
          stage: profile?.stage ?? null,
          ...(health === undefined ? {} : { health }),
        };
      }),
    };
  }
  return result;
}

export function checkedView(request: object, result: ViewResult): ViewResult {
  const parsed = parseRequest({ version: 1, ...request });
  if (!parsed || !allowedViewResult(parsed, result)) return { status: 'unavailable' };
  if (
    'profile' in result &&
    result.profile &&
    (!usablePosture(result) ||
      (result.profile.stage !== null && (result.profile.stage < 1 || result.profile.stage > 7)))
  )
    return { status: 'unavailable' };
  return result;
}

const denied =
  'This account has no access to engagement records or private maturity assessments. No changes were made.';

// Persist only an opaque selection and a controlled intent. Re-read the scoped
// record whenever the conversation is opened, including after reassignment.
export async function domainReference(text: string, read: (cmd: object) => Promise<ViewResult>) {
  const result = await read({ action: 'engagements', reference: true });
  if (!('engagements' in result) || !result.engagements.length) return { answer: denied };
  const query = text.trim().replace(/\s+/g, ' ').toLowerCase();
  if (/^(?:show |list |what are )?(?:my current|my|current|assigned) engagements[?.]?$/.test(query))
    return { intent: query.includes('current') && !query.includes('my') ? 'list' : 'assigned' };
  const target = query
    .replace(
      /^(?:what changed for|who owns recovery for|what are the incident roles for|(?:what is (?:the )?)?maturity (?:score|stage|proof) for) /,
      '',
    )
    .replace(/[?.]$/, '');
  const matches = result.engagements.filter((row) =>
    [
      row.title,
      row.customer,
      row.customer + ' ' + row.title,
      row.customer + ' / ' + row.title,
      row.customer + ' · ' + row.title,
    ].some((label) => label.toLowerCase() === target),
  );
  if (matches.length !== 1)
    return {
      answer: 'Specify one accessible customer and engagement title. No changes were made.',
    };
  const item = matches[0];
  if (!item || !('generation' in item) || typeof item.generation !== 'string')
    return { answer: denied };
  if (/maturity (score|stage|proof)/.test(query))
    return { intent: 'assessment', selection: item.selection, generation: item.generation };
  if (
    query.startsWith('who owns recovery for ') ||
    query.startsWith('what are the incident roles for ')
  )
    return {
      intent: query.startsWith('who ') ? 'recovery' : 'roles',
      selection: item.selection,
      generation: item.generation,
    };
  if (query.startsWith('what changed for '))
    return { intent: 'summary', selection: item.selection, generation: item.generation };
  return { answer: 'Open the engagement to review and confirm changes. No changes were made.' };
}

export async function resolveDomain(
  message: { intent?: string; selection?: string; generation?: string },
  read: (cmd: object) => Promise<ViewResult>,
) {
  const { intent, selection, generation } = message;
  if (intent === 'assigned' || intent === 'list') {
    const result = await read({ action: 'engagements' });
    if (!('engagements' in result)) return denied;
    return (
      result.engagements
        .filter((row) => intent === 'list' || row.assigned)
        .map((row) => row.customer + ' · ' + row.title + ' — ' + row.summary)
        .join('\n') || denied
    );
  }
  if (!selection || !generation) return denied;
  if (intent === 'assessment') {
    const result = await read({ action: 'profile', selection, generation, tab: 'Maturity' });
    return usablePosture(result) && 'profile' in result && result.profile
      ? workloadBrief(result.profile)
      : denied;
  }
  if (intent === 'summary' || intent === 'recovery' || intent === 'roles') {
    const result = await read({ action: 'engagement', selection, generation });
    if ('engagement' in result) {
      const row = result.engagement;
      if (intent !== 'summary')
        return [
          row.customer + ' · ' + row.title,
          row.recovery || 'No verified recovery owner is recorded.',
          recoveryGuidance(
            intent === 'roles' ? 'tam-support-guidance' : 'engagement-health-and-risk',
            null,
            false,
          ),
        ].join('\n');
      return [
        row.customer + ' · ' + row.title,
        row.summary,
        ...row.log.slice(0, 3).map((entry) => entry.day + ' · ' + entry.work),
      ].join('\n');
    }
  }
  return denied;
}
