// Reviewed, non-attributable vocabulary. Neither passages nor their vectors
// are derived from customer names, source locators, dates or raw snippets.
export const practices = [
  {
    sector: 'general',
    product: 'Vercel Sandbox',
    purpose: 'isolation',
    control: 'egress',
    text: 'Run generated code in a disposable environment for each task to limit the impact of a compromised agent. Deny outbound traffic by default and allow only required destinations.',
  },
  {
    sector: 'general',
    product: 'Vercel Sandbox',
    purpose: 'isolation',
    control: 'credentials',
    text: 'Keep upstream credentials outside the agent environment. Use managed credentials for approved destinations so generated code does not need the underlying secret.',
  },
  {
    sector: 'general',
    product: 'Vercel Sandbox',
    purpose: 'validation',
    control: 'scope',
    text: 'For PCI DSS validation, map all paths to the cardholder data environment, including tools, network access, logs and artifacts. Test segmentation with synthetic data and agree on scope with a qualified assessor.',
  },
  {
    sector: 'general',
    product: 'Vercel Sandbox',
    purpose: 'validation',
    control: 'evidence',
    text: 'Collect evidence that controls work in production, including audit logging. Testing a pre-production sandbox alone cannot establish PCI DSS compliance. Keep payment data out of prompts and traces.',
  },
  {
    sector: 'general',
    product: 'Edge Config',
    purpose: 'experimentation',
    control: 'fallback',
    text: 'Separate experiment configuration from deployment so a rollout can be paused quickly. Test the default variant with configuration unavailable and monitor both cohorts.',
  },
  {
    sector: 'general',
    product: 'Next.js',
    purpose: 'deployment',
    control: 'verification',
    text: 'For a headless storefront, check both static pages and dynamic checkout paths against a production build. Verify that personalized content stays out of shared caches.',
  },
  {
    sector: 'general',
    product: 'AI SDK',
    purpose: 'tools',
    control: 'approval',
    text: 'Constrain tool access per request and validate arguments before execution to limit the impact of untrusted model output.',
  },
  {
    sector: 'general',
    product: 'Instant Rollback',
    purpose: 'recovery',
    control: 'compatibility',
    text: 'Keep the last working build compatible with schema changes during rollout. Confirm that the older application can still read newly written data.',
  },
];
