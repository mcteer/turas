import type { PublicReport } from './public-companies.ts';

export const stages = [
  'First Value',
  'Production Confidence',
  'Repeatable Delivery',
  'Agentic Development Lifecycle',
  'Software Factory',
  'Business Automation Factory',
  'Agentic Enterprise',
];

// These prompts for follow-up are deliberately separate from the verified
// rubric. Never add up hints from different teams or infer prior stages.
const signals = [
  {
    stage: 7,
    tests: [
      /across (?:multiple |several )?business units/,
      /portfolio governance/,
      /retir(?:ed|ement)/,
      /measured outcomes/,
    ],
    next: 'Verify cross-unit outcomes, emergency controls and lifecycle ownership.',
  },
  {
    stage: 6,
    tests: [/automated workflows? across/, /business functions/, /reconcil/, /human fallback/],
    next: 'Verify independent process owners, approvals and measured business outcomes.',
  },
  {
    stage: 5,
    tests: [
      /automated (?:delivery|software) pipeline/,
      /specifications?/,
      /independent verification/,
      /release approvals?/,
      /production feedback/,
    ],
    next: 'Verify the entire delivery loop, including interruption and recovery.',
  },
  {
    stage: 4,
    tests: [
      /agent[- ]generated (?:code|changes)/,
      /independent (?:tests|verification)/,
      /release approvals?/,
    ],
    next: 'Verify fault detection, release authority and comparative quality.',
  },
  {
    stage: 3,
    tests: [
      /(?:multiple|several|two) teams/,
      /independently (?:deploy|operate)/,
      /shared (?:pipeline|platform|template)/,
    ],
    next: 'Verify independent operation, recovery and support for each workload.',
  },
  {
    stage: 2,
    tests: [/production/, /monitor(?:s|ed|ing)?/, /(?:tested|rehearsed) (?:rollbacks?|recovery)/],
    next: 'Check access controls, failure tests and recovery with the operating team.',
  },
  {
    stage: 1,
    tests: [
      /\b(?:runs? [^.]{0,55}code (?:inside|in) isolated sandboxes|(?:isolates?|isolated|isolating) (?:untrusted |agent |developer )*code|deployed (?:its |their |the )?(?:app|site|website|storefront)\b|moved (?:its |their )?(?:ecommerce |marketing )?site to|uses? [a-z0-9. ]{1,48} to (?:serve|process|deploy|run|protect|cache) (?:customer |production |user )?(?:requests|workloads|traffic|transactions|applications|builds|jobs))\b/,
    ],
    next: 'Confirm the workload owner, real usage, baseline, measured benefit and recovery checks.',
  },
];

export function estimate(report: PublicReport) {
  const clip = report.clip?.reported ? report.clip : undefined;
  const evidence = clip?.excerpt || report.finding;
  if (
    !evidence ||
    /\b(?:not|no|never|may|might|would|could|plan(?:s|ned)?|considering|hypothetical|stopped|retired from|prototype|demo|trial|if|will|should|without|failed|formerly)\b|\?/i.test(
      evidence,
    )
  )
    return;
  const text = evidence.toLowerCase();
  const rule = signals.find((item) => item.tests.every((test) => test.test(text)));
  if (!rule) return;
  return {
    stage: rule.stage,
    label: 'Provisional · Stage ' + rule.stage + ' — ' + stages[rule.stage - 1],
    next: rule.next,
    evidence,
    report,
  };
}

export type Estimate = NonNullable<ReturnType<typeof estimate>>;
export function estimates(reports: PublicReport[]) {
  return reports
    .flatMap((report) => estimate(report) ?? [])
    .sort(
      (a, b) =>
        (b.report.published ?? b.report.observed).localeCompare(
          a.report.published ?? a.report.observed,
        ) || a.report.source.localeCompare(b.report.source),
    );
}

export function reportedProducts(reports: PublicReport[]) {
  return [
    ...new Set(
      reports.flatMap((row) => [
        ...(row.finding ? row.products : []),
        ...(row.clip?.reported ? [row.clip.product] : []),
      ]),
    ),
  ];
}
