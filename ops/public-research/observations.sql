-- Reviewed public reports. Publication is evidence of a past deployment, not current entitlement.
INSERT INTO public_research.evidence (organization, source, published, products, finding) VALUES
('Notion', 'https://vercel.com/customers/notion-workers-vercel-sandbox', '2026-03-12', ARRAY['Vercel Sandbox'], 'Notion Workers runs developer and agent code inside isolated sandboxes.'),
('Notion', 'https://vercel.com/customers/how-notion-powers-rapid-and-performant-experimentation', '2024-11-25', ARRAY['Next.js','Vercel Hosting','Edge Config','Middleware','Instant Rollback'], 'The marketing team deployed its site on Vercel and used Edge Config and Middleware with Statsig to run experiments.'),
('Sonos', 'https://vercel.com/customers/how-sonos-amplified-their-devex', '2023-08-17', ARRAY['Next.js','Vercel Hosting'], 'Sonos moved its ecommerce site to a headless architecture on Next.js and Vercel.'),
('Chatbase', 'https://vercel.com/customers/how-chatbase-scaled-rapidly-with-vercels-developer-experience-and-ai-sdk', '2024-10-09', ARRAY['AI SDK','Next.js','Vercel Hosting'], 'Chatbase used the AI SDK for its playground and deployed its app and marketing site on Vercel.');
