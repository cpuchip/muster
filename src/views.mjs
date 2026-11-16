/* views.mjs: the pages the human reads, rendered on the server. Exceptions first, on a phone.
 * Every value from a ticket is escaped; the only script is the small one at the foot of the layout. */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function ago(at, now) {
  if (!at) return 'never';
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 90) return 'just now';
  const m = Math.round(s / 60);
  if (m < 90) return m + ' min ago';
  const h = Math.round(m / 60);
  if (h < 36) return h + ' h ago';
  return Math.round(h / 24) + ' days ago';
}

const CSS = `
:root{--bg:#f3f5f4;--surface:#fff;--ink:#17201d;--muted:#5d6b66;--line:#dbe2df;--accent:#1f6f5b;--accent-ink:#fff;--soft:#e4f1ec;
--wait:#8a5a0c;--wait-bg:#f9efd9;--bad:#a1302a;--bad-bg:#f8e2df;--ok:#256b45;--ok-bg:#e1f1e7;
--sans:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--mono:ui-monospace,"Cascadia Mono",Consolas,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#101513;--surface:#18201d;--ink:#e3eae7;--muted:#98a8a1;--line:#2a3531;--accent:#74c7a9;--accent-ink:#0d1a15;--soft:#1c3129;
--wait:#e6bf73;--wait-bg:#3a2e17;--bad:#f0a29b;--bad-bg:#3d1f1c;--ok:#86d3a3;--ok-bg:#1b3225;color-scheme:dark}}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 var(--sans);padding:0 max(16px,env(safe-area-inset-right,0px)) 56px max(16px,env(safe-area-inset-left,0px))}
main,header.top{max-width:720px;margin:0 auto}
header.top{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 18px;padding:18px 0 10px}
header.top .name{font-weight:700;font-size:1.15rem;letter-spacing:.01em;color:var(--ink);text-decoration:none}
nav{display:flex;flex-wrap:wrap;gap:4px 14px}
nav a{color:var(--muted);text-decoration:none;padding:4px 0;border-bottom:2px solid transparent}
nav a.on{color:var(--ink);border-color:var(--accent)}
main{display:flex;flex-direction:column;gap:26px}
h1{font-size:1.5rem;margin:6px 0 0;text-wrap:balance}
h2{font-size:.8rem;text-transform:uppercase;letter-spacing:.07em;color:var(--muted);margin:0 0 8px;font-weight:600}
h3{font-size:1.08rem;margin:2px 0 6px;text-wrap:balance}
p{margin:0 0 8px}
a{color:var(--accent)}
.muted{color:var(--muted)}
.small{font-size:.86rem}
.mono{font-family:var(--mono);font-size:.84em}
.stack{display:flex;flex-direction:column;gap:10px}
.card{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:14px 16px;min-width:0}
.ask{border-color:var(--wait)}
.meta{font-size:.84rem;color:var(--muted);display:flex;flex-wrap:wrap;gap:2px 10px;align-items:center}
.opts{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 0}
button{font:inherit;border-radius:8px;border:1px solid var(--line);background:var(--surface);color:var(--ink);padding:9px 14px;min-height:44px;cursor:pointer}
button.rec{border-color:var(--accent)}
button.sel{background:var(--accent);color:var(--accent-ink);border-color:var(--accent)}
button.go{background:var(--accent);color:var(--accent-ink);border-color:var(--accent);font-weight:600}
button.quiet{min-height:36px;padding:5px 10px;color:var(--muted)}
button:focus-visible,a:focus-visible,textarea:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
textarea,input[type=text]{font:inherit;width:100%;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);padding:8px 10px;margin-top:10px}
textarea{min-height:64px;resize:vertical}
.confirm{margin-top:10px;display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.err{color:var(--bad);font-size:.9rem;margin-top:8px}
ul.rows{list-style:none;margin:0;padding:0;background:var(--surface);border:1px solid var(--line);border-radius:10px}
ul.rows li{padding:10px 14px;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;gap:2px 12px;align-items:baseline;min-width:0}
ul.rows li:first-child{border-top:0}
ul.rows .t{flex:1 1 14rem;min-width:0;overflow-wrap:anywhere}
.pill{font-size:.76rem;font-family:var(--mono);padding:1px 8px;border-radius:999px;background:var(--soft);color:var(--accent);white-space:nowrap}
.pill.wait{background:var(--wait-bg);color:var(--wait)}.pill.bad{background:var(--bad-bg);color:var(--bad)}.pill.ok{background:var(--ok-bg);color:var(--ok)}
.calm{background:var(--ok-bg);color:var(--ok);border-radius:10px;padding:12px 16px}
.warn{background:var(--bad-bg);color:var(--bad);border-radius:10px;padding:12px 16px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}
.proj b{display:block;overflow-wrap:anywhere}
.proj .n{font-variant-numeric:tabular-nums;color:var(--muted);font-size:.9rem}
dl.kv{display:grid;grid-template-columns:minmax(0,7rem) minmax(0,1fr);gap:4px 12px;margin:0}
dl.kv dt{color:var(--muted)}dl.kv dd{margin:0;overflow-wrap:anywhere}
ol.log{list-style:none;margin:0;padding:0}
ol.log li{padding:8px 0;border-top:1px solid var(--line);overflow-wrap:anywhere}
ol.log li:first-child{border-top:0}
`;

const JS = `
async function post(path, body){const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})});
let j={};try{j=await r.json()}catch(e){}if(!r.ok)throw new Error(j.message||('refused ('+r.status+')'));return j}
document.addEventListener('click',async(ev)=>{const b=ev.target.closest('button');if(!b)return;const card=b.closest('[data-card]');
if(b.dataset.pick!==undefined&&card){card.querySelectorAll('[data-pick]').forEach(x=>x.classList.toggle('sel',x===b));
const c=card.querySelector('.confirm');c.hidden=false;c.querySelector('.go').textContent=(card.dataset.verb||'Decide')+': '+b.dataset.label;card.dataset.choice=b.dataset.pick;return}
if(b.classList.contains('go')&&card){const err=card.querySelector('.err');err.hidden=true;b.disabled=true;
const note=(card.querySelector('textarea')||{}).value||'';let body;
if(card.dataset.kind==='approval')body={approval:card.dataset.approval,choice:card.dataset.choice,note};
else if(card.dataset.kind==='check')body={pass:card.dataset.choice==='pass',evidence:note};
else if(card.dataset.kind==='overturn')body={approval:card.dataset.approval,note};
else if(card.dataset.kind==='reopen')body={note};
else body={};
try{await post(card.dataset.path,body);location.reload()}catch(e){err.textContent=e.message;err.hidden=false;b.disabled=false}return}
if(b.dataset.reveal&&card){card.querySelector('.confirm').hidden=false;b.hidden=true;return}
if(b.dataset.post){b.disabled=true;try{await post(b.dataset.post,JSON.parse(b.dataset.body||'{}'));location.reload()}catch(e){alertLine(b,e.message);b.disabled=false}}});
function alertLine(el,msg){let p=el.parentNode.querySelector('.err');if(!p){p=document.createElement('p');p.className='err';el.parentNode.appendChild(p)}p.textContent=msg;p.hidden=false}
document.querySelectorAll('form[data-post]').forEach((f)=>f.addEventListener('submit',async(ev)=>{ev.preventDefault();const b={};
new FormData(f).forEach((v,k)=>{b[k]=v===''?null:v});
try{await post(f.dataset.post,b);location.reload()}catch(e){alertLine(f.querySelector('button'),e.message)}}));
`;

function layout(title, active, body, who) {
  const nav = [['/', 'Waiting'], ['/tickets', 'Tickets'], ['/crew', 'Crew'], ['/grants', 'Setup']]
    .map(([h, l]) => `<a href="${h}"${active === h ? ' class="on" aria-current="page"' : ''}>${l}</a>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)}</title><style>${CSS}</style></head><body>
<header class="top"><a class="name" href="/">muster</a>${who ? `<nav>${nav}</nav>` : ''}</header>
<main>${body}</main>${who ? `<script>${JS}</script>` : ''}</body></html>`;
}

const pillFor = (t) => {
  if (t.stale) return '<span class="pill bad">stale</span>';
  const cls = { needs_human: 'wait', needs_foreman: 'wait', needs_lead: 'wait', blocked: 'wait', failed: 'bad', canceled: 'bad', checked_done: 'ok' }[t.state] || '';
  const words = { needs_human: 'waits on you', needs_foreman: 'with the foreman', needs_lead: 'with its lead', blocked: t.hold && t.hold.kind !== 'worker' ? 'held' : 'blocked', claimed_done: 'done, unchecked', checked_done: 'done, ' + checkedBy(t) }[t.state] || t.state.replace('_', ' ');
  return `<span class="pill ${cls}">${esc(words)}</span>`;
};
/* who stood behind a closed ticket: the forge (a commit or a CI run the board read), a peer, or the human */
const checkedBy = (t) => ({ forge: t.closedSelf ? 'checked by the forge, on a check its worker chose' : 'checked by the forge', peer: 'checked by a peer', human: 'checked by you' }[t.closedHow] || 'checked');
const holdWords = (t) => (!t.hold ? '' : t.hold.kind === 'expired' ? 'an ask expired with no decision' : t.hold.kind === 'overturn' ? 'you overturned a decision; it waits for you'
  : t.hold.kind === 'worker' ? 'blocked by its worker' : 'held by ' + t.hold.by);
const when = (at, now) => (at ? ago(at, now) : 'never');
const row = (t, now, extra = '') => `<li><span class="t"><a href="/t/${esc(t.id)}">${esc(t.id)}</a> ${esc(t.title)}</span>
<span class="small muted">${esc(t.project || '')}${t.worker ? ' · ' + esc(t.worker) : ''} · ${ago(t.updated, now)}</span>${pillFor(t)}${extra}</li>`;
const section = (title, inner) => (inner ? `<section><h2>${esc(title)}</h2>${inner}</section>` : '');
const rows = (list, now) => (list.length ? `<ul class="rows">${list.map((t) => row(t, now)).join('')}</ul>` : '');

/* the page a sign-in link opens: one button. The code is spent only when the button is pressed. */
export function signinConfirm(code) {
  return layout('muster', '', `<h1>Sign in</h1><p>This link signs this browser in to the board. It works once.</p>
<form method="post" action="/signin"><input type="hidden" name="code" value="${esc(code)}"><div class="confirm"><button type="submit" class="go">Sign in</button></div></form>`, null);
}

export function signedOut(message = '') {
  return layout('muster', '', `<h1>Sign in</h1><p>This board is read with a one-time sign-in link.</p>
<p class="muted">Ask the board's operator for one (<span class="mono">muster signin</span>). A link works once and for 15 minutes.</p>${message ? `<p class="err">${esc(message)}</p>` : ''}`, null);
}

export function home(x, who) {
  const now = x.at;
  const asks = x.waiting.map((t) => {
    if (t.state === 'needs_human' && t.approval) {
      const a = t.approval;
      const opts = a.options.map((o) => `<button type="button" data-pick="${esc(o)}" data-label="${esc(o)}"${a.recommend === o ? ' class="rec"' : ''}>${esc(o)}${a.recommend === o ? ' <span class="small">(recommended)</span>' : ''}</button>`).join('');
      return `<article class="card ask" data-card data-kind="approval" data-approval="${esc(a.id)}" data-path="/api/tickets/${esc(t.id)}/decide">
<div class="meta"><span>${esc(t.project || 'no project')}</span><a href="/t/${esc(t.id)}">${esc(t.id)}</a><span>asked ${ago(a.askedAt, now)} by ${esc(a.by)}</span></div>
<h3>${esc(a.what)}</h3>${a.why ? `<p>${esc(a.why)}</p>` : ''}
${a.against ? `<p><span class="small muted">Against${a.recommend ? ' "' + esc(a.recommend) + '"' : ''}:</span> ${esc(a.against)}</p>` : ''}
${a.auto ? `<p class="small muted">The foreman did not triage this in time, so it came to you as the seat wrote it${a.recommend ? '' : ', with no recommendation'}.</p>` : (a.promotedBy ? `<p class="small muted">Brought to you by ${esc(a.promotedBy)}.</p>` : '')}
<p class="small muted">On: ${esc(t.title)}</p>
<div class="opts">${opts}</div><div class="confirm" hidden><textarea aria-label="A note for the seat" placeholder="A note for the seat (optional)"></textarea><button type="button" class="go">Decide</button></div><p class="err" hidden></p></article>`;
    }
    return `<article class="card ask" data-card data-kind="check" data-verb="Record" data-path="/api/tickets/${esc(t.id)}/check-result">
<div class="meta"><span>${esc(t.project || 'no project')}</span><a href="/t/${esc(t.id)}">${esc(t.id)}</a><span>done ${ago(t.updated, now)}${t.worker ? ' by ' + esc(t.worker) : ''}</span></div>
<h3>${esc(t.title)}</h3><p class="small muted">This ticket is done when you say it is.</p>
<div class="opts"><button type="button" data-pick="pass" data-label="It is done" class="rec">It is done</button><button type="button" data-pick="fail" data-label="Send it back">Send it back</button></div>
<div class="confirm" hidden><textarea aria-label="A note for the seat" placeholder="A note for the seat (optional)"></textarea><button type="button" class="go">Record</button></div><p class="err" hidden></p></article>`;
  }).join('');
  const calls = x.calls.map((c) => `<li data-card data-kind="overturn" data-approval="${esc(c.approval)}" data-path="/api/tickets/${esc(c.ticket.id)}/overturn" style="display:block">
<div class="meta"><span>${esc(c.ticket.project || 'no project')}</span><a href="/t/${esc(c.ticket.id)}">${esc(c.ticket.id)}</a><span>${esc(c.by)} ${c.answered ? 'answered it as the seat\'s own to do' : 'under ' + esc(c.under)}, ${ago(c.at, now)}</span></div>
<div>${esc(c.what)}${c.answered ? '' : `: <b>${esc(c.choice)}</b>`}${c.note ? ` <span class="muted">(${esc(c.note)})</span>` : ''}</div>
${c.overturned ? '<span class="pill bad">overturned</span>' : `<button type="button" class="quiet" data-reveal="1">Overturn</button>
<div class="confirm" hidden><textarea aria-label="Why" placeholder="Why (the seat and the foreman are told)"></textarea><button type="button" class="go">Overturn it</button></div><p class="err" hidden></p>`}</li>`).join('');
  const trouble = x.stale.length + x.blocked.length + x.deadBlocked.length + x.unchecked.length + x.failed.length + x.backup.problems.length;
  const n = x.waitingTotal;
  const rv = x.reviews;
  const body = `<h1>${n ? (n === 1 ? '1 thing waits on you' : n + ' things wait on you') : 'Nothing waits on you'}</h1>
${asks ? `<section class="stack">${asks}${x.waitingBehind ? `<p class="small muted">${x.waitingBehind} more behind ${x.waiting.length === 1 ? 'this one' : 'these'}. They show as you decide.</p>` : ''}</section>` : (trouble ? '' : '<p class="calm">Nothing is stuck. The crew is working.</p>')}
${x.withForeman + x.withLead ? `<p class="small muted">${x.withForeman + x.withLead === 1 ? '1 ask is' : (x.withForeman + x.withLead) + ' asks are'} with a lead or the foreman, not yet yours.</p>` : ''}
<p class="small ${x.pulse.quiet ? 'err' : 'muted'}">Last write by a seat: ${when(x.pulse.lastSeatWrite, now)}. Your last decision here: ${when(x.pulse.lastHumanAct, now)}.${x.pulse.quiet ? ' No seat has written in three days: the board is not being used.' : ''}</p>
${x.backup.problems.length ? `<section><h2>Backups</h2><div class="warn">${x.backup.problems.map(esc).join('; ')}.</div></section>` : ''}
${section('Stale: the worker went quiet', rows(x.stale, now))}
${section('Blocked', x.blocked.length ? `<ul class="rows">${x.blocked.map((t) => row(t, now, `<span class="small muted" style="flex-basis:100%">${esc(holdWords(t))}${t.blocked ? ': ' + esc(t.blocked) : ''}</span>`)).join('')}</ul>` : '')}
${section('Cannot start: waits on a ticket that was canceled or failed', x.deadBlocked.length ? `<ul class="rows">${x.deadBlocked.map((t) => row(t, now, `<span class="small muted" style="flex-basis:100%">waits on ${t.deadBlockers.map(esc).join(', ')}</span>`)).join('')}</ul>` : '')}
${section('Marked done, not yet checked for over a day', rows(x.unchecked, now))}
${section('Failed this week', rows(x.failed, now))}
${section('Calls the foreman made for you (7 days)', calls ? `<ul class="rows">${calls}</ul>` : '')}
${rv.passed + rv.failed ? `<p class="small muted">Peer reviews this week: ${rv.passed} passed, ${rv.failed} sent back.${rv.failed === 0 && rv.passed >= 5 ? ' Not one was sent back. When everyone agrees, look at one yourself.' : ''}</p>` : ''}
${rv.selfChecked ? `<p class="small muted">${rv.selfChecked} closed this week on a forge check its own worker chose. That proves a push, not more.</p>` : ''}
${section('Projects', x.projects.length ? `<div class="grid">${x.projects.map((p) => `<a class="card proj" style="text-decoration:none;color:inherit" href="/tickets?project=${encodeURIComponent(p.name)}"><b>${esc(p.name || 'no project')}</b><span class="n">${p.lead ? 'lead ' + esc(p.lead) + ' · ' : ''}${p.open} open${p.waiting ? ' · ' + p.waiting + ' on you' : ''} · ${p.done} done</span></a>`).join('')}</div>` : '<p class="muted">No tickets yet.</p>')}
${x.backup.configured && !x.backup.problems.length ? `<p class="small muted">Last backup ${ago(x.backup.last?.at, now)}; last restore drill ${ago(x.backup.restore?.at, now)}.</p>` : ''}`;
  return layout('muster', '/', body, who);
}

export function tickets(list, now, filter, who) {
  const open = list.filter((t) => !['checked_done', 'failed', 'canceled'].includes(t.state));
  const closed = list.filter((t) => ['checked_done', 'failed', 'canceled'].includes(t.state)).sort((a, b) => b.updated - a.updated).slice(0, 50);
  const body = `<h1>${filter ? esc(filter) : 'All tickets'}</h1>${filter ? '<p><a href="/tickets">All projects</a></p>' : ''}
${section('Open', rows(open.sort((a, b) => b.updated - a.updated), now) || '<p class="muted">Nothing open.</p>')}
${section('Closed (latest 50)', rows(closed, now))}`;
  return layout('Tickets', '/tickets', body, who);
}

export function crew(x, who) {
  const now = x.at;
  const body = `<h1>Crew</h1><section class="stack">${x.seats.map((s) => `<article class="card"><div class="meta"><b style="color:var(--ink)">${esc(s.name)}</b>
<span class="pill ${s.live ? 'ok' : ''}">${s.live ? 'live' : 'quiet'}</span><span>${[s.vendor, s.box].filter(Boolean).map(esc).join(' on ') || ''}</span><span>seen ${ago(s.lastSeen, now)}</span><span>woken ${s.wakes} time${s.wakes === 1 ? '' : 's'} this week</span>${s.leads.length ? `<span>leads ${s.leads.map(esc).join(', ')}</span>` : ''}</div>
${s.open.length ? `<ul class="rows" style="margin-top:8px;border:0">${s.open.map((t) => row(t, now)).join('')}</ul>` : '<p class="small muted" style="margin:6px 0 0">No open tickets.</p>'}</article>`).join('') || '<p class="muted">No seat has checked in yet.</p>'}</section>`;
  return layout('Crew', '/crew', body, who);
}

export function grants(list, now, who, projects = []) {
  const body = `<h1>Grants</h1><p class="muted">A grant lets the foreman decide one kind of approval for you. Every call it makes shows on the first page for a week, and you can overturn it.</p>
<ul class="rows">${list.map((g) => `<li><span class="t"><b>${esc(g.kind)}</b> <span class="muted">${esc(g.scope)}</span></span><span class="small muted">${esc(g.id)} · ${ago(g.at, now)}</span>
${g.ended ? '<span class="pill bad">ended</span>' : `<button type="button" class="quiet" data-post="/api/grants/${esc(g.id)}/end">End it</button>`}</li>`).join('') || '<li class="muted">No grants. The foreman decides nothing.</li>'}</ul>
<section><h2>New grant</h2><form data-post="/api/grants" class="card"><label class="small muted" for="g-kind">Kind (a short name seats put on their asks)</label><input id="g-kind" type="text" name="kind" required maxlength="40">
<label class="small muted" for="g-scope" style="display:block;margin-top:10px">Scope, in your words</label><input id="g-scope" type="text" name="scope" required maxlength="300">
<div class="confirm"><button type="submit" class="go">Create grant</button></div></form></section>
<section><h2>Projects</h2><p class="muted">Every ticket belongs to a project. A project's lead hears its seats' asks first and assigns and reviews its work.</p>
<ul class="rows">${projects.map((p) => `<li><span class="t"><b>${esc(p.name)}</b></span><span class="small muted">${p.lead ? 'lead ' + esc(p.lead) : 'no lead: asks go to the foreman'}</span></li>`).join('') || '<li class="muted">No projects yet. Nothing can be opened until there is one.</li>'}</ul>
<form data-post="/api/projects" class="card" style="margin-top:10px"><label class="small muted" for="p-name">Project name (new, or an existing one to change its lead)</label><input id="p-name" type="text" name="name" required maxlength="60">
<label class="small muted" for="p-lead" style="display:block;margin-top:10px">Lead (a seat's name; leave empty for none)</label><input id="p-lead" type="text" name="lead" maxlength="64">
<div class="confirm"><button type="submit" class="go">Save project</button></div></form></section>`;
  return layout('Grants and projects', '/grants', body, who);
}

export function ticket(t, events, now, who) {
  const check = t.check ? (t.check.kind === 'commit' ? `commit ${t.check.commit} on ${t.check.branch} of ${t.check.repo}`
    : t.check.kind === 'ci' ? `"${t.check.workflow}" passes on ${t.check.commit} in ${t.check.repo}`
      : t.check.kind === 'review' ? `review by ${t.reviewer || 'a reviewer not yet assigned'}` : 'you say so') : 'none set yet';
  const line = (e) => {
    const d = { open: e.selfOpened ? 'opened it for itself' : 'opened', claim: 'claimed', heartbeat: 'still on it', note: e.text, link: `${e.label || 'link'}: ${e.url}`,
      set: 'changed ' + Object.keys(e.fields || {}).join(', '), reassign: `reassigned${e.from ? ' from ' + e.from : ''} to ${e.to}`,
      request_approval: `asked ${e.approval?.to === 'foreman' ? 'the foreman' : e.approval?.to === 'lead' ? 'its lead' : 'you'}: ${e.approval?.what}`,
      promote: e.auto ? `nobody triaged it in time; it went up to ${e.to === 'human' ? 'you' : 'the foreman'}` : e.to === 'human' ? `took the ask to you, recommending "${e.recommend}"` : 'passed the ask up to the foreman',
      answer: `answered the ask as the seat's own to do · ${e.note}`,
      decide_approval: `decided: ${e.choice}${e.under ? ' (under ' + e.under + ')' : ''}${e.note ? ' · ' + e.note : ''}`,
      approval_expire: 'the ask expired with no decision; the ticket is held', block: `${e.hold && e.hold.kind !== 'worker' ? 'put it on hold' : 'blocked'}: ${e.reason}`, unblock: 'lifted the hold',
      done: `marked done${e.evidence ? ' · ' + e.evidence : ''}${e.skipped ? ' · skipped: ' + e.skipped : ''}`,
      check_result: `check ${e.pass ? 'passed' : 'failed'} (${e.how === 'forge' ? 'the forge' : e.how === 'peer' ? 'a peer' : 'you'})${e.evidence ? ' · ' + e.evidence : ''}`,
      overturn: `overturned ${e.approval}${e.note ? ' · ' + e.note : ''}${e.stop ? ' · the ticket is held' : ''}`, reopen: `reopened${e.note ? ' · ' + e.note : ''}`,
      fail: `failed${e.reason ? ': ' + e.reason : ''}`, cancel: `canceled${e.reason ? ': ' + e.reason : ''}` }[e.kind] || e.kind;
    return `<li><span class="small muted">${esc(new Date(e.at).toISOString().replace('T', ' ').slice(0, 16))}Z · ${esc(e.by)}</span><br>${esc(d)}</li>`;
  };
  const shown = events.filter((e) => e.kind !== 'heartbeat');
  const closed = ['checked_done', 'failed', 'canceled'].includes(t.state);
  const body = `<p class="meta"><span>${esc(t.project || 'no project')}</span><span class="mono">${esc(t.id)}</span>${pillFor(t)}</p><h1>${esc(t.title)}</h1>
${t.why ? `<p>${esc(t.why)}</p>` : ''}
<section class="card"><dl class="kv"><dt>Owner</dt><dd>${esc(t.owner || '')}${t.selfOpened ? ' (opened it for itself)' : ''}</dd><dt>Lead</dt><dd>${esc(t.lead || 'none')}</dd><dt>Worker</dt><dd>${esc(t.worker || 'unclaimed')}</dd><dt>Reviewer</dt><dd>${esc(t.reviewer || 'none')}</dd>
<dt>Done when</dt><dd>${esc(check)}</dd>${t.waitsOn.length ? `<dt>Waits on</dt><dd>${t.waitsOn.map((id) => `<a href="/t/${esc(id)}">${esc(id)}</a>`).join(', ')}</dd>` : ''}
${t.state === 'blocked' ? `<dt>${t.hold && t.hold.kind !== 'worker' ? 'Held' : 'Blocked'}</dt><dd>${esc(holdWords(t))}${t.blocked ? ': ' + esc(t.blocked) : ''}</dd>` : ''}${t.lastCheck ? `<dt>Last check</dt><dd>${t.lastCheck.pass ? 'passed' : 'failed'} · ${esc(t.lastCheck.evidence || '')}</dd>` : ''}
${t.state === 'checked_done' ? `<dt>Closed</dt><dd>${esc(checkedBy(t))}${t.lastCheck ? ' (' + esc(t.lastCheck.by) + ')' : ''}</dd>` : ''}${t.closedWhy ? `<dt>Why</dt><dd>${esc(t.closedWhy)}</dd>` : ''}
${t.reopened ? `<dt>Reopened</dt><dd>${t.reopened} time${t.reopened === 1 ? '' : 's'}</dd>` : ''}</dl></section>
${t.state === 'blocked' ? `<section data-card data-kind="unblock" data-path="/api/tickets/${esc(t.id)}/unblock"><button type="button" class="quiet" data-reveal="1">Let it go on</button>
<div class="confirm" hidden><button type="button" class="go">Lift the hold</button></div><p class="err" hidden></p></section>` : ''}
${closed ? `<section data-card data-kind="reopen" data-path="/api/tickets/${esc(t.id)}/reopen"><button type="button" class="quiet" data-reveal="1">Reopen it</button>
<div class="confirm" hidden><textarea aria-label="Why" placeholder="What is not right (the seat and the foreman are told)"></textarea><button type="button" class="go">Reopen</button></div><p class="err" hidden></p></section>` : ''}
<section><h2>What happened</h2><ol class="log">${shown.map(line).join('')}</ol>${events.length !== shown.length ? `<p class="small muted">${events.length - shown.length} heartbeats not shown.</p>` : ''}</section>`;
  return layout(`${t.id} ${t.title}`, '', body, who);
}
