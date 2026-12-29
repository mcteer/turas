'use client';
import { useRef, useState } from 'react';
import type { Profile } from './contracts';

export const stages = [
  'First Value',
  'Production Confidence',
  'Repeatable Delivery',
  'Agentic Development Lifecycle',
  'Software Factory',
  'Business Automation Factory',
  'Agentic Enterprise',
];
const dimensions: Record<string, string> = {
  A: 'Value & Adoption',
  P: 'Production Delivery',
  G: 'Security & Governance',
  V: 'Verification & Evals',
  C: 'Agentic Creation & Orchestration',
  B: 'Business Execution & Integrations',
  L: 'Portfolio, Lifecycle & Ownership',
};

export function Milestones({ profile }: { profile: Profile }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const invoker = useRef<HTMLButtonElement>(null);
  const [selected, select] = useState(0);
  const requirements = profile.milestones.filter((item) =>
    item.code.startsWith(`S${selected + 1}.`),
  );
  return (
    <>
      <section>
        <h2>Workload Maturity</h2>
        <p>Select a workload to review its evidence. Each follows the same seven stages.</p>
        <strong>{profile.label}</strong>
        <ol className="journey">
          {stages.map((stage, index) => (
            <li key={stage}>
              <button
                type="button"
                onClick={(event) => {
                  invoker.current = event.currentTarget;
                  select(index);
                  dialog.current?.showModal();
                }}
              >
                <span>{index + 1}</span>
                {stage}
                <small>{index < (profile.stage ?? 0) ? 'Verified' : 'Unverified'}</small>
              </button>
            </li>
          ))}
        </ol>
      </section>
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
          {profile.label} / Stage {selected + 1}
        </small>
        <h2 id="stage-name">{stages[selected]}</h2>
        {!requirements.length && <p>No evidence available for this stage.</p>}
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
