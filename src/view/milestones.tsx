'use client';
import { useRef, useState } from 'react';
import type { Profile } from './contracts';
import { type Estimate, stages } from './provisional';
import { Icon } from './sidebar';

export { stages };

const dimensions: Record<string, string> = {
  A: 'Value & Adoption',
  P: 'Production Delivery',
  G: 'Security & Governance',
  V: 'Verification & Evals',
  C: 'Agentic Creation & Orchestration',
  B: 'Business Execution & Integrations',
  L: 'Portfolio, Lifecycle & Ownership',
};

export function Milestones({
  profile,
  assess,
  suggestions = [],
}: {
  suggestions?: Estimate[];
  assess?: () => void;
  profile?: Profile;
}) {
  const estimate = profile ? undefined : suggestions[0];
  const compact = Boolean(assess);
  const dialog = useRef<HTMLDialogElement>(null);
  const invoker = useRef<HTMLButtonElement>(null);
  const [selected, select] = useState(0);
  const requirements =
    profile?.milestones.filter((item) => item.code.startsWith(`S${selected + 1}.`)) ?? [];
  return (
    <>
      <section>
        <div className="ceBetween">
          <h2>
            <Icon name="maturity" />
            {compact ? 'Maturity Journey' : 'Workload Maturity'}
          </h2>
          {assess && (
            <button type="button" onClick={assess}>
              View assessment
            </button>
          )}
        </div>
        {profile ? (
          <>
            {!compact && (
              <p>Select a workload to review its evidence. Each follows the same seven stages.</p>
            )}
            <p>{profile.label}</p>
          </>
        ) : estimate ? (
          <p>Limited confidence · Based on the reported work only. No verified attainment.</p>
        ) : (
          <p>Insufficient public evidence to estimate a workload stage.</p>
        )}
        {estimate && <h3>{estimate.label}</h3>}
        {compact && !estimate && (
          <h3>
            {profile?.stage
              ? stages[profile.stage - 1]
              : profile?.stage === null
                ? 'No Verified Stage'
                : 'Assessment unavailable'}
          </h3>
        )}
        <ol className="journey">
          {stages.map((stage, index) => (
            <li
              key={stage}
              data-current={(profile?.stage ?? estimate?.stage) === index + 1}
              data-verified={index < (profile?.stage ?? 0)}
            >
              <button
                type="button"
                title={stage}
                aria-label={
                  stage +
                  (!profile
                    ? estimate?.stage === index + 1
                      ? ' · Provisional'
                      : ' · Unknown'
                    : index < (profile?.stage ?? 0)
                      ? ' · Verified'
                      : ' · Unverified')
                }
                onClick={(event) => {
                  invoker.current = event.currentTarget;
                  select(index);
                  dialog.current?.showModal();
                }}
              >
                <span>{index + 1 < (profile?.stage ?? 0) ? '✓' : index + 1}</span>
                {!compact && stage}
                <small>
                  {!profile
                    ? estimate?.stage === index + 1
                      ? 'Provisional'
                      : 'Unknown'
                    : index < (profile?.stage ?? 0)
                      ? 'Verified'
                      : 'Unverified'}
                </small>
              </button>
            </li>
          ))}
        </ol>
        {compact && (
          <p className="cpNote">
            {estimate?.next ??
              profile?.milestones.find((m) => m.next)?.next ??
              'Select a stage to inspect its evidence.'}
          </p>
        )}
      </section>
      {profile && !compact && (
        <section>
          <h2>Capability Evidence · {profile.label}</h2>
          <p>Only verified stage requirements establish the workload’s maturity.</p>
          {profile.dimensions.map(({ key, score, basis }) => (
            <div key={key} className="capability">
              <h3>{dimensions[key]}</h3>
              <span>
                {basis === 'unknown'
                  ? 'Unknown'
                  : basis === 'inapplicable'
                    ? 'Not Applicable'
                    : `${score} / 4 · ${basis}`}
              </span>
            </div>
          ))}
        </section>
      )}
      <dialog ref={dialog} aria-labelledby="stage-name" onClose={() => invoker.current?.focus()}>
        <button
          className="exit"
          type="button"
          aria-label="Close"
          onClick={() => dialog.current?.close()}
        >
          ×
        </button>
        <small>
          {profile?.label ?? 'Maturity Journey'} / Stage {selected + 1}
        </small>
        <h2 id="stage-name">{stages[selected]}</h2>
        {estimate?.stage === selected + 1 ? (
          <>
            <p>{estimate.label} · Limited confidence</p>
            <p>{estimate.evidence}</p>
            <p>{estimate.next}</p>
          </>
        ) : (
          !requirements.length && <p>No evidence available for this stage.</p>
        )}
        {requirements.map((item) => (
          <div className="finding" key={item.code}>
            <h3>
              {item.code} · {item.result}
            </h3>
            {item.reason && <p>{item.reason}</p>}
            {item.next && <p>Next proof · {item.next}</p>}
            {item.proof.map((c) => (
              <p key={JSON.stringify(c)}>
                {c.relation} · {c.locator} · {c.revision}
              </p>
            ))}
          </div>
        ))}
      </dialog>
    </>
  );
}
