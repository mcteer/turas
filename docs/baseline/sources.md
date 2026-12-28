# BASE01 private source register

The initial checkout has no commit, on `main` with `origin/main` gone. Original inputs were untracked. The single root AGENTS.md already exists despite the roadmap snapshot. Preserve local work; use no backup mechanisms. Only BASE01–05 is authorized. Staffing labels and the three Administration breadcrumbs are the only allowed reference differences. Scope or source disputes go to the owner, not a timestamp tie-break. All sources are private: exclude from builds, public reports, model examples and CI caches. Never inventory credentials or interview notes. The separate private manifest binds these decisions to bytes and records the current Git state.

| ID | Kind | Path | Owner | Subject | Mirror |
| --- | --- | --- | --- | --- | --- |
| policy | document | AGENTS.md | maintainer | Engineering |  |
| roadmap | document | turas-rebuild-roadmap.md | maintainer | Scope |  |
| guide | document | design-references/README.md | maintainer | Ownership |  |
| acceptance | document | design-references/checks/acceptance.md | maintainer | Cases |  |
| journey | document | design-references/customer-maturity-journey.md | maintainer | Maturity |  |
| services | document | design-references/services-operating-model.md | maintainer | Delivery |  |
| journey-copy | document | design-references/skill-designs/customer-maturity-journey/references/journey.md | Turi | Maturity | journey |
| services-copy | document | design-references/reference/Vercel-Services-Operating-Model.md | maintainer | Delivery | services |
| foundation-01-database-schema-and-relationships | foundation | design-references/01-database-schema-and-relationships.md | maintainer | 01-database-schema-and-relationships |  |
| foundation-02-model-performance-and-failover | foundation | design-references/02-model-performance-and-failover.md | maintainer | 02-model-performance-and-failover |  |
| foundation-03-evaluations-and-observability | foundation | design-references/03-evaluations-and-observability.md | maintainer | 03-evaluations-and-observability |  |
| foundation-04-disaster-recovery-and-authorization | foundation | design-references/04-disaster-recovery-and-authorization.md | maintainer | 04-disaster-recovery-and-authorization |  |
| html-artifact-creator | html | design-references/visual-mocks/artifact-creator.html | design | artifact-creator |  |
| html-context-management | html | design-references/visual-mocks/context-management.html | design | context-management |  |
| html-current-engagements | html | design-references/visual-mocks/current-engagements.html | design | current-engagements |  |
| html-customer-profile-details | html | design-references/visual-mocks/customer-profile-details.html | design | customer-profile-details |  |
| html-customer-profiles | html | design-references/visual-mocks/customer-profiles.html | design | customer-profiles |  |
| html-delivery-engagement-plan-v1 | html | design-references/visual-mocks/delivery-engagement-plan-v1.html | design | delivery-engagement-plan-v1 |  |
| html-engagement-details | html | design-references/visual-mocks/engagement-details.html | design | engagement-details |  |
| html-engagement-planner | html | design-references/visual-mocks/engagement-planner.html | design | engagement-planner |  |
| html-financials | html | design-references/visual-mocks/financials.html | design | financials |  |
| html-home | html | design-references/visual-mocks/home.html | design | Shell and navigation |  |
| html-product-feedback-details | html | design-references/visual-mocks/product-feedback-details.html | design | product-feedback-details |  |
| html-product-feedback | html | design-references/visual-mocks/product-feedback.html | design | product-feedback |  |
| html-staff-profile-details | html | design-references/visual-mocks/staff-profile-details.html | design | staff-profile-details |  |
| html-staff-profiles | html | design-references/visual-mocks/staff-profiles.html | design | staff-profiles |  |
| html-user-access | html | design-references/visual-mocks/user-access.html | design | user-access |  |
| print-delivery-engagement-plan-v1 | print | design-references/visual-mocks/delivery-engagement-plan-v1.pdf | design | delivery-engagement-plan-v1 |  |
| assembler-assemble-engagement-plan | assembler | design-references/checks/assemble-engagement-plan.mjs | maintainer | assemble-engagement-plan |  |
| assembler-test-engagement-plan | assembler | design-references/checks/test-engagement-plan.mjs | maintainer | test-engagement-plan |  |
| turi | agent | design-references/turi-main-agent-design-review.md | Turi | Primary routing |  |
| customer-recon | agent | design-references/subagent-designs/customer-recon-design.md | Customer Recon | Specialist |  |
| product-capabilities | agent | design-references/subagent-designs/product-capabilities-design.md | Product Capabilities | Specialist |  |
| best-practices | agent | design-references/subagent-designs/best-practices-design.md | Best Practices | Specialist |  |
| solution-builder | agent | design-references/subagent-designs/solution-builder-design.md | Solution Builder | Specialist |  |
| customer-maturity-journey | skill | design-references/skill-designs/customer-maturity-journey/SKILL.md | Turi | customer-maturity-journey |  |
| customer-posture | skill | design-references/skill-designs/customer-posture/SKILL.md | Turi | customer-posture |  |
| delivery-methodology | skill | design-references/skill-designs/delivery-methodology/SKILL.md | Turi | delivery-methodology |  |
| delivery-planning | skill | design-references/skill-designs/delivery-planning/SKILL.md | Turi | delivery-planning |  |
| engagement-health-and-risk | skill | design-references/skill-designs/engagement-health-and-risk/SKILL.md | Turi | engagement-health-and-risk |  |
| execution-explanation | skill | design-references/skill-designs/execution-explanation/SKILL.md | Turi | execution-explanation |  |
| partner-enablement | skill | design-references/skill-designs/partner-enablement/SKILL.md | Turi | partner-enablement |  |
| product-expansion | skill | design-references/skill-designs/product-expansion/SKILL.md | Turi | product-expansion |  |
| product-feedback | skill | design-references/skill-designs/product-feedback/SKILL.md | Turi | product-feedback |  |
| services-business-review | skill | design-references/skill-designs/services-business-review/SKILL.md | Turi | services-business-review |  |
| staffing-advice | skill | design-references/skill-designs/staffing-advice/SKILL.md | Turi | staffing-advice |  |
| tam-support-guidance | skill | design-references/skill-designs/tam-support-guidance/SKILL.md | Turi | tam-support-guidance |  |
| governed-learning | skill | design-references/subagent-designs/best-practices/skills/governed-learning/SKILL.md | Best Practices | governed-learning |  |
| agent-authoring | skill | design-references/subagent-designs/solution-builder/skills/agent-authoring/SKILL.md | Solution Builder | agent-authoring |  |

## Original acceptance cases (source: acceptance)

- Account scope
- Maturity migration
- First value
- Production confidence
- Repeatability
- Agentic development
- Software factory
- Business automation
- Agentic enterprise
- Customer Recon
- Risk learning
- Changed risk
- Reusable guidance
- Staff and delivery
- Draft race
- Feedback
- Artifact consistency
- Delivery health
- Economics
- Failure recovery
