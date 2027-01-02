# Public research operations

The signed-in build site can discover public reports and consult approved technical practices. Members can propose an excerpt from their own saved research. ADMIN can approve, reject or explicitly withdraw a different account’s proposed practice in Context Management. Only the protected operator may replace existing practices. Never copy production evidence into Git, prompts, tickets, test fixtures or logs.

## Release and recovery

Apply workspace.sql and guidance.sql together after excerpts.sql in a reviewed owner transaction. Verify no membership, assignment, assessment or engagement rows and no table rights for application logins. Build sign-in alone never grants delivery access. Leave these tables empty until an approved source supplies verified identities, scope and dated evidence. Use the existing isolated rehearsal for synthetic data. To roll back, restore the previous application and revoke execution on the two new functions from the three build logins. Preserve records and withdrawal triggers.

Check the timecoded excerpt against the proposed recommendation. Reject mismatches and marketing claims. Only controlled recommendations for five supported products can be published. The owner-only ballot links the source to the dependent series for erasure. Anonymous retrieval has no access to the ballot. A correction or removal invalidates the dependent guidance, its vector and affected saved answers. Approval reserves a single embedding call before transmission. If interrupted, reconcile the Gateway receipt before further action. A reserved proposal cannot make another paid request. An existing practice requires the measured replacement process below.

## Decide what to keep

- A public lead is a locator and product signals. Confirm publisher, workload, date and contrary evidence before admitting a finding. Repeated matches never extend a deadline. Report historical use with its date. Do not infer a live deployment.
- A shared practice explains a problem, a decision, the intended effect and its limits. Remove identifiers, links, exact dates, distinctive figures and rare combinations before embedding. Omit the sector if it would make a customer identifiable. Use a neutral design option when adoption is unverified.
- Treat a related approach as a hypothesis. The current catalog maps gradual rollout, agent tools, code execution and recovery to compatible purposes. Only a current general practice with a cosine similarity of at least 0.30 to the common constraint may appear. This initial threshold is a relevance filter. Test transfer on a representative workload before considering promotion. PCI answers exclude these suggestions and require fresh checks against the two published Council references.

## Decide what takes precedence

Establish the workload, risk constraints, baseline, success measure, units and minimum meaningful gain before the trial. Check reliability, safety, operational complexity and cost under comparable conditions. Have a receiving operator reproduce the outcome independently. A different scope merits a separate option. A newer date, more citations or a higher similarity score alone cannot replace a practice.

1. Independently approve the exact sanitized revision, evidence, scope and vector. Verify reviewer identity, authority, independence and reproducibility outside the database. The database checks supplied attestations. It cannot authenticate the people behind them.
2. In a protected read-committed transaction, call `public_research.supersede` with bound values for the active series, expected edition, reviewed text and its fresh vector, approved design labels, metric, baseline, measured result, predeclared absolute gain, required checks and distinct proposer and approver IDs. Use percentage points for rates. Do not use a direct update to promote a replacement.
3. Check one edition advance, the single replacement embedding and the new decision before committing. A failure rolls back the transaction. An outdated edition must be reviewed again.
4. Only the current practice is retrieved as advice. Its history stores the edition, prior and successor design labels and improved metric. The UI shows the last five decisions per practice. No older advice text, account, original numbers or old vectors are kept in the history. No history is fabricated for an initial version.

## Recheck, expire or remove

Use `review_by` as a hard deadline. Initial windows are 30 days for leads and validation guidance and 90 days for other reviewed material. An authorized operator can renew after checking the original evidence and applicability. Set a finite deadline consistent with the risk. An unchanged search result does not qualify as review.

- Reads exclude expired content immediately. The next admitted request calls `public_research.purge_expired()`. An operator can call it directly during idle periods. There is no background timer. When a practice series ends its decisions are removed with it.
- For inaccurate or irrelevant material, verify the exact target and known aliases before deletion. Delete the evidence row or the practice series in a protected transaction. Verify affected row counts, absent vectors and absent dependent decisions before commit. Remove separately known aliases too. The URL marker prevents rediscovery of common equivalent forms. It contains no readable locator. It is an equality check and can be tested against a known URL.
- Review affected generic controls separately. Anonymous retrieval has no customer join. Remove unsupported guidance and any affected series, including its decision history. Do not keep a withdrawn example in a revised description.
- Confirm omission in search, profiles and active answers. Visible clients recheck the revision every 45 seconds. Hidden tabs discard their results. In-flight changes invalidate the response. Boundaries apply to application data. Existing Git history, previously downloaded copies and infrastructure backups require separate handling. After any restore, reconcile withdrawals and deadlines before enabling reads.
- For recovery, disable research access and roll forward from reviewed schema and application code. Do not roll back to an application containing retired static guidance or replay historic seeds.
