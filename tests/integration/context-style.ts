// Context Management reference styles, served only on the supervisor-bound listener.
export const contextStyle = `
[data-page=context] #turi{display:none}
#contextAdmin{--ink:var(--fg);--c-border:var(--edge);--c-soft:var(--hover);--chat-hover:var(--hover);--blue:var(--accent)}
.cmWrap{width:min(1180px,100% - clamp(48px,7.6vw,132px));margin:clamp(28px,4.6vh,60px) auto 48px;font-size:.875rem}
.cmWrap h1{font-size:clamp(1.7rem,2.12vw,2rem);font-weight:600;letter-spacing:-.047em;margin:0;justify-content:flex-start}
.cmTools,.cmTools form{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
#contextAdmin form,#cmTabs{padding:0;border:0;background:transparent;box-shadow:none;margin:0}
.cmTools .ceSearch{height:36px;border-radius:8px;background:var(--ce-card);border:1px solid var(--c-border);font-size:.844rem;padding-inline:11px;color:var(--muted);gap:8px;min-width:0}
.ceSearch input{min-width:0;flex:1;color:var(--ink)}
.ceSearch:focus-within{border-color:var(--ce-bar);box-shadow:0 0 0 3px #3686ec1c}
.cmWrap svg{width:16px;height:16px;flex:none}
.cePanel{background:var(--ce-card);border:1px solid var(--ce-stroke);border-radius:14px;min-width:0;box-shadow:0 1px 3px #00000005}
#contextAdmin .pfBtn,.cmButtons button,#cmForm button,.cmFilters input,.cmFilters select{border:1px solid var(--c-border);border-radius:8px;height:36px;padding-inline:12px;background:var(--ce-card);color:var(--fg);font-size:.824rem;font-weight:500;gap:7px;justify-content:center;min-width:0}
#contextAdmin .pfBtn:hover,.cmButtons button:hover{background:var(--chat-hover)}
#contextAdmin .pfBtn.pfPrimary{background:var(--fg);color:var(--inverse);font-weight:600}
[data-page=context] header>span:first-of-type{display:none}
[data-page=context] header .cmCrumb{order:-1}
[data-page=context] header .mobile{order:-2}
@media(max-width:600px){[data-page=context] header .cmCrumb{display:block;font-size:.875rem;min-width:0}}
@media(max-width:480px){#contextAdmin .cmWrap h1{font-size:1.22rem}}
#contextAdmin .cmBy b{overflow-wrap:anywhere}
#contextAdmin .cmDetail h3{margin:0}
#contextAdmin #cmForm .cmRemove{background:#bb303b;color:white;border-color:#bb303b}
.cmNotice:empty{display:none}
#contextAdmin dialog{width:min(500px,calc(100vw - 36px));max-width:none;max-height:92dvh;border:0;border-radius:16px;padding:0;background:var(--paper);color:var(--fg);overflow-wrap:anywhere}
.cmDialogBar{display:flex;align-items:center;justify-content:space-between;color:var(--muted);font-size:.8rem;margin:0 -17px 16px;padding:10px 17px;border-bottom:1px solid var(--line)}
#cmForm .cmDialogBar button{display:grid;place-items:center;width:32px;height:32px;border:none;padding:0;color:inherit}
#cmForm .cmDialogBar svg{width:15px;height:15px}
#cmForm h2{margin:0 0 16px;font-size:1.4rem;letter-spacing:-.04em}
#cmForm .cmButtons button{flex:none;padding-inline:12px}
#contextAdmin .cmFilters select,#contextAdmin .cmFilters input{width:100%;height:40px}
#contextAdmin .cmExample svg{width:15px;height:15px}
#contextAdmin dialog::backdrop{background:#10182855}
#cmForm textarea{display:block;width:100%}
[data-page=context] #contextAdmin{display:block;grid-area:2/2;min-height:0;min-width:0;overflow:auto;overflow-anchor:none;scrollbar-gutter:stable;scrollbar-width:thin;scrollbar-color:var(--c-border) transparent}
#contextAdmin{--ce-card:#fff;--ce-stroke:#dedfe3;--ce-bar:#2274eb;--ce-ok:#09845b;--ce-risk:#c27207;--ce-stop:#d13a35;--ce-shade:#f8f9fa;--ce-ink:#43464d;container-type:inline-size}
[data-theme=dark] #contextAdmin{--ce-card:#16171a;--ce-stroke:#303239;--ce-bar:#5693ff;--ce-ok:#42d69f;--ce-risk:#ffbc4b;--ce-stop:#ff7377;--ce-shade:#1c1d21;--ce-ink:#d5d7de}

#contextAdmin{--cm-green:#087851;--cm-gold:#976000;--cm-red:#bd343d;--cm-blue:#1764c6;--cm-pad:clamp(18px,2.2cqw,27px)}
[data-theme=dark] #contextAdmin{--cm-green:#50d7a4;--cm-gold:#eebe68;--cm-red:#ff888f;--cm-blue:#8cbaff}
.cmIntro{color:var(--muted);line-height:1.5;margin:7px 0 0;font-size:.881rem}
.cmTools{margin:23px 0 16px;gap:12px;flex-wrap:wrap}
#cmTabs,#cmTabs button,.cmLine,.cmBy,.cmButtons,.cmSource summary,.cmMeta,.cmFoot,.cmNotice{display:flex;align-items:center;gap:9px}
#cmTabs{gap:3px}
#cmTabs button{height:36px;border-radius:8px;padding:0 11px;gap:7px;font-size:.845rem;font-weight:500;color:var(--muted);white-space:nowrap}
#cmTabs button:hover{background:var(--c-soft)}
#cmTabs button[aria-pressed=true]{background:var(--chat-hover);color:var(--ink);font-weight:600}
#cmTabs span{font-size:.78rem;font-weight:450;color:var(--muted)}
.cmTools .ceSearch{width:clamp(178px,21cqw,254px)}
#cmStatus{position:absolute;height:1px;width:1px;clip-path:inset(50%);overflow:hidden}
#cmPanels{display:grid;grid-template-columns:minmax(290px, .8fr) minmax(0,1.3fr);gap:clamp(16px,1.8cqw,22px);align-items:stretch}
.cmList,.cmContent{min-height:0;overflow:auto;scrollbar-gutter:stable;scrollbar-width:thin;scrollbar-color:var(--c-border) transparent}
.cmContent{margin-right:-12px;padding-right:5px}
.cmRow{display:grid;gap:7px;width:100%;text-align:left;line-height:1.32;padding:16px clamp(16px,1.7cqw,22px);font-size:.854rem}
.cmRow+.cmRow{border-top:1px solid var(--line)}
.cmRow:hover{background:var(--ce-shade)}
.cmRow[aria-pressed=true]{background:color-mix(in srgb,var(--ce-bar) 8%,var(--ce-card));box-shadow:inset 3px 0 var(--ce-bar)}
.cmRow:focus-visible{outline-offset:-3px}
.cmRow b{font-weight:550;font-size:.916rem;letter-spacing:-.014em}
.cmLine strong{font-weight:500;font-size:.84rem}
.cmLine .ceLogo,.cmShared{height:19px;width:19px;display:grid;place-items:center}
.cmShared{color:var(--cm-blue)}
.cmLine time,.cmMeta,.cmCategory,.cmBy small,.cmDecision small,.cmSource small,.cmFoot{color:var(--muted);font-size:.794rem;font-weight:400}
.cmLine time,.cmLine .cmPill{margin-left:auto}
.cmMeta{gap:8px;min-height:19px}
.cmUpdate{color:var(--cm-blue);font-size:.74rem;padding:2px 6px;background:color-mix(in srgb,currentColor 11%,transparent);border-radius:5px}
.cmDetail{padding:var(--cm-pad);display:flex;flex-direction:column;min-height:0;scroll-margin-top:14px}
.cmDetail .cmButtons{flex:none}
/* Keep the queue independent of the selected note and its source excerpt. */
@container(min-width:761px){
 .cmWrap{margin-bottom:14px}
 #cmPanels{grid-template-rows:clamp(490px,100dvh - 300px,740px)}
 .cmEmpty{align-self:start}
}
.cmDetail:focus{outline:none}
.cmPill{display:inline-flex;align-items:center;gap:6px;font-size:.76rem;font-weight:500;border-radius:30px;line-height:1.4;padding:3px 10px;background:color-mix(in srgb,currentColor 10%,transparent);color:var(--muted)}
.cmPill:before{content:'';width:6px;height:6px;background:currentColor;border-radius:50%}
.cmPending,.cmReturned{color:var(--cm-gold)}
.cmActive,.cmApproved{color:var(--cm-green)}
.cmRemoved,.cmDanger{color:var(--cm-red)}
.cmDanger:hover{background:color-mix(in srgb,currentColor 9%,transparent)}
.cmDetail h2{font-size:clamp(1.22rem,1.85cqw,1.42rem);font-weight:600;line-height:1.32;letter-spacing:-.035em;margin:16px 0 4px}
.cmCategory{font-size:.84rem}
.cmBy{margin-top:17px;border-bottom:1px solid var(--line);padding-bottom:17px;gap:10px}
.cmBy>span{display:grid;place-items:center;border-radius:100%;width:34px;height:34px;background:color-mix(in srgb,var(--cm-blue) 14%,transparent);color:var(--cm-blue);font-size:.775rem;font-weight:600}
.cmBy b{font-size:.844rem;font-weight:500}
.cmBy small,.cmSource small{display:block;margin-top:3px}
.cmDetail section{margin-top:17px}
.cmDetail h3{font-size:.91rem;letter-spacing:-.015em;font-weight:600}
.cmDetail p{font-size:.875rem;color:var(--ce-ink);line-height:1.54;margin:6px 0 0;overflow-wrap:anywhere;white-space:pre-line}
.cmDetail .cmOld p,.cmDetail .cmOld h3{color:var(--muted)}
.cmSource{margin-top:18px;border:1px solid var(--line);border-radius:9px;background:var(--ce-shade);padding:11px 13px}
.cmSource summary{cursor:pointer;list-style:none;line-height:1.42;font-weight:500;font-size:.827rem}
.cmSource summary::-webkit-details-marker{display:none}
.cmSource small{margin:0 0 2px;font-size:.755rem}
.cmSource .ci{color:var(--muted)}.cmSource .ci:last-child{margin-left:auto}
.cmSource[open] .ci:last-child{transform:rotate(180deg)}
.cmSource p{padding-top:10px;margin:11px 0 0;border-top:1px solid var(--line);font-size:.835rem}
.cmDecision{padding:0 0 4px}
.cmDecision h3{margin-bottom:4px}
.cmButtons{justify-content:flex-end;padding-top:20px;margin-top:auto;flex-wrap:wrap}
.cmFoot{margin:15px 0 0;line-height:1.5}
.cmNotice{border:1px solid var(--line);padding:11px 14px;border-radius:9px;font-size:.837rem;margin-bottom:14px;flex-wrap:wrap}
.cmNotice span{flex:1}.cmNotice .ci{color:var(--cm-green)}
.cmNotice button:first-of-type{color:var(--cm-blue)}
.cmFilters{display:grid;grid-template-columns:1fr 1fr auto;gap:14px;align-items:end;padding:16px;margin-bottom:16px}
.cmFilters label,#cmForm label{display:grid;gap:6px;font-size:.84rem;font-weight:550;min-width:0}
.cmFilters button{height:39px;padding-inline:9px}
.cmEmpty{grid-column:1/-1;text-align:center;padding:65px 18px}
.cmEmpty .ci{width:24px;height:24px;color:var(--muted)}
.cmEmpty h2{font-size:1.06rem;margin:15px 0 8px}.cmEmpty p{color:var(--muted)}.cmEmpty .pfBtn{margin:16px auto 0}
#contextAdmin #cmForm{padding:0 17px 20px;line-height:1.55}
#cmForm strong{font-size:.94rem}#cmForm p{font-size:.89rem;color:var(--muted);margin-top:7px}
#cmForm blockquote{font-size:.87rem;margin:15px 0;padding:12px 14px;background:var(--c-soft);border-radius:9px}
#cmForm textarea{font:inherit;font-weight:400;padding:10px 12px;resize:vertical;color:var(--ink);background:var(--paper);border:1px solid var(--c-border);border-radius:8px;width:100%}
#cmForm .cmRemove{background:#bb303b;color:white;border-color:#bb303b}
@container(max-width:860px){
 .cmTools .pfControls{flex:1 1 100%}.cmTools .ceSearch{width:auto;flex:1}
}
@container(max-width:760px){
 #cmPanels{grid-template-columns:1fr}
 .cmList{height:252px}
 .cmContent{overflow:visible;margin-right:0;padding-right:0;scrollbar-gutter:auto}
 .cmRow{padding-block:12px;gap:4px}
 .cmDetail{min-height:0}
 .cmFoot{align-items:flex-start}
}
@container(max-width:500px){
 #cmTabs{width:100%;gap:2px;justify-content:space-between}
 #cmTabs button{padding:0 6px;gap:4px;font-size:.759rem}
 #cmTabs span{font-size:.72rem}
 .cmFilters{grid-template-columns:minmax(0,1fr);gap:10px}.cmFilters button{height:25px}
 .cmButtons .pfBtn{padding-inline:8px;font-size:.78rem;flex:auto}
 .cmIntro{font-size:.83rem}
 .cmNotice span{flex-basis:80%}
 .cmRow b{font-size:.87rem}
}
@container(max-width:355px){#cmTabs button{font-size:.73rem;padding:0 4px}#cmTabs button span{display:none}}
@media(max-width:650px){.cmCrumb span{display:none}}
@media(max-width:480px){[data-page=context] .top .sample{font-size:0;gap:0}}

@media(max-height:790px){
 @container(min-width:761px){
  .cmTools{margin:16px 0 14px}
  .cmRow{padding-block:11px;gap:6px}
  #cmPanels{grid-template-rows:clamp(420px,100dvh - 255px,535px)}
  .cmDetail{padding:18px 21px}
  .cmDetail h2,.cmDetail section,.cmBy,.cmSource{margin-top:12px}
  .cmBy{padding-bottom:12px}
  .cmSource{padding-block:8px}
  .cmDetail .cmButtons{padding-top:14px}
 }
}

#cmPendingCount{margin-left:auto;flex:none;min-width:19px;line-height:19px;padding:0 6px;border-radius:99px;text-align:center;font-size:.73rem;font-weight:600;font-variant-numeric:tabular-nums;background:#ffedc7;color:#844700}
[data-theme=dark] #cmPendingCount{background:#48351b;color:#ffd17d}

/* Reviewed notes are shown only after a search or filter. */
.cmTools .cmQuery{flex:1;max-width:620px}
.cmTools .cmQuery .ceSearch{flex:1;min-width:0}
.cmFilters.cmAdvanced{grid-template-columns:repeat(4,minmax(0,1fr))}
.cmFilters input{background:var(--paper);color:var(--ink);line-height:1.45;font-family:inherit;font-size:.86rem;font-weight:400;width:100%;min-width:0;height:40px;padding:8px 11px;border:1px solid var(--c-border);border-radius:8px}
.cmFilters input:focus{outline:none;border-color:var(--ce-bar);box-shadow:0 0 0 3px #3686ec1c}
.cmFilters.cmAdvanced .pfLink{justify-self:end;grid-column:-2/-1}
.cmStart{display:grid;place-items:center;grid-column:1/-1;padding:42px 22px}
.cmStart>div{max-width:510px}
.cmStart h2{font-size:1.19rem;letter-spacing:-.03em;font-weight:600}
.cmStart p{color:var(--muted);font-size:.87rem;line-height:1.55;margin:9px 0 22px}
.cmExamples{border-top:1px solid var(--line)}
.cmExample{display:flex;width:100%;text-align:left;align-items:center;gap:11px;font-size:.86rem;line-height:1.48;padding:14px 0;border-bottom:1px solid var(--line)}
.cmExample .ci{color:var(--muted);width:15px;height:15px;flex:none}
.cmExample:hover,.cmResults button:hover{color:var(--cm-blue)}
.cmResults,.cmResults>div,.cmTags{display:flex;align-items:center;gap:8px}
.cmResults{position:sticky;top:0;z-index:1;justify-content:space-between;background:var(--ce-card);border-bottom:1px solid var(--line);padding:10px clamp(16px,1.7cqw,22px);font-size:.77rem;color:var(--muted)}
.cmResults b{font-weight:500}.cmResults .pfLink{font-size:.76rem;color:var(--ink)}.cmResults button:disabled{opacity:.4;cursor:default}
.cmRow{scroll-margin-top:40px}
.cmTags{margin-top:12px;flex-wrap:wrap}
.cmTags span{padding:3px 7px;border-radius:5px;background:var(--c-soft);font-size:.76rem;color:var(--muted)}
.cmRecordActions .pfLink{margin-right:auto;padding:9px 0;color:var(--cm-blue)}
.cmTimeline{--cm-blue:var(--blue);--ce-shade:var(--c-soft);margin-top:8px}
.cmTimeline>p{margin-bottom:20px;color:var(--muted)}
.cmTimeline .cmSource{margin:12px 0 16px}
.cmTimeline .cmSource .ci{width:15px;height:15px}
.cmTimeline section h3{font-size:.95rem;margin:0 0 7px}
.cmTimeline li p{overflow-wrap:anywhere;white-space:pre-line}
.cmTimeline section{border-top:1px solid var(--line);padding:16px 2px 6px;margin:0}
.cmTimeline ol{margin:14px 0 0 5px;padding:0;list-style:none}
.cmTimeline li{position:relative;padding:0 0 16px 16px;border-left:1px solid var(--line)}
.cmTimeline li:last-child{padding-bottom:6px;border-color:transparent}
.cmTimeline li:before{content:'';position:absolute;left:-4px;top:6px;width:7px;height:7px;border-radius:50%;background:var(--muted)}
.cmTimeline li:first-child:before{background:var(--cm-blue)}
.cmTimeline b{font-size:.825rem;font-weight:500}
.cmTimeline small{display:block;margin-top:3px;color:var(--muted);font-size:.78rem}
.cmTimeline p{font-size:.83rem}
@container(max-width:860px){
 .cmTools .cmQuery{flex-basis:100%;max-width:none}
 .cmFilters.cmAdvanced{grid-template-columns:repeat(3,minmax(0,1fr))}
}
@container(max-width:590px){
 .cmFilters.cmAdvanced{grid-template-columns:repeat(2,minmax(0,1fr))}
 .cmFilters.cmAdvanced .pfLink{height:25px}
 .cmStart{padding:25px 18px}
 .cmStart h2{font-size:1.05rem}
 .cmTools #cmTabs{justify-content:flex-start}
}
@container(max-width:335px){
 .cmFilters.cmAdvanced{grid-template-columns:1fr}
 .cmQuery .ceSearch input{font-size:.78rem}
}
@media(max-width:840px){.cmWrap{width:calc(100% - 32px);margin-top:23px}.cmWrap h1{font-size:1.47rem}}
`;
