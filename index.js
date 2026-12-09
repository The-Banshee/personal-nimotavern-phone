// Phone Lite — a minimal standalone side-messenger for SillyTavern-compatible frontends.
// Solo thread per character, or one optional group thread for an open group chat.
// Replies go through the frontend's own connected API (generateRaw).
(() => {
  const MODULE = 'phone_lite';
  const loadedAt = Date.now();

  const DEFAULT_PROMPT =
`You are {{char}} texting {{user}} on a phone, outside the main scene.
Write only {{char}}'s text message(s): casual, in {{char}}'s own voice, consistent with their personality.
Keep it to 1-3 short messages separated by blank lines. No narration, no quotation marks, no name prefix.
Stay in character and react to what is happening in the story and in this conversation.`;

  const DEFAULT_GROUP_PROMPT =
`You are writing a group text chat on a phone between {{user}} and these people: {{members}}.
Write the next messages from one or more of them, each on its own line in the form:
Name: message
Only use names from that list. Never write messages for {{user}}.
They can talk to {{user}} and to each other, tease, argue or agree, but each stays strictly in their own voice and personality.
Write 2-5 short casual texts in total. No narration, no quotation marks, no extra commentary.
React to what is happening in the story and in this conversation.`;

  const DEFAULTS = {
    enabled: true,
    groupEnabled: true,  // use a shared thread when a group chat is open
    initiative: false,
    silenceMin: 45,
    quietStart: 23,
    quietEnd: 8,
    dailyCap: 6,
    historyDepth: 12,
    storyDepth: 6,
    maxTokens: 300,
    systemPrompt: DEFAULT_PROMPT,
    groupPrompt: DEFAULT_GROUP_PROMPT,
    threads: {},   // { [key]: [{role:'user'|'char', from, text, ts}] }
    daily: {},
  };

  let busy = false;
  let panel, fab, msgsEl, nameEl, inputEl, sendBtn;

  const ctx = () => SillyTavern.getContext();
  const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  function S() {
    const c = ctx();
    if (!c.extensionSettings[MODULE]) c.extensionSettings[MODULE] = structuredClone(DEFAULTS);
    const s = c.extensionSettings[MODULE];
    for (const k of Object.keys(DEFAULTS)) if (s[k] === undefined) s[k] = structuredClone(DEFAULTS[k]);
    return s;
  }
  const save = () => ctx().saveSettingsDebounced();

  // The "target" is whatever the phone is currently talking to: one character or one group.
  function target() {
    const c = ctx(), s = S();
    if (c.groupId) {
      if (!s.groupEnabled) return null;
      const g = (c.groups || []).find(x => String(x.id) === String(c.groupId));
      if (!g) return null;
      const off = g.disabled_members || [];
      const members = (g.members || [])
        .filter(a => !off.includes(a))
        .map(a => c.characters.find(ch => ch.avatar === a))
        .filter(Boolean)
        .map(ch => ({ name: ch.name, card: ch }));
      if (!members.length) return null;
      return { key: 'group:' + g.id, name: g.name || 'Group', kind: 'group', members };
    }
    if (c.characterId === undefined || c.characterId === null) return null;
    const ch = c.characters[c.characterId];
    if (!ch) return null;
    return { key: ch.avatar || ch.name, name: ch.name, kind: 'solo', members: [{ name: ch.name, card: ch }] };
  }
  const thread = (key) => (S().threads[key] ||= []);

  // ---------- prompt ----------
  function cut(t, n) { t = String(t || '').trim(); return t.length > n ? t.slice(0, n) + '…' : t; }

  function fill(text, t) {
    const user = ctx().name1 || 'User';
    return text
      .replaceAll('{{char}}', t.name)
      .replaceAll('{{user}}', user)
      .replaceAll('{{members}}', t.members.map(m => m.name).join(', '));
  }

  function buildPrompt(t, reason) {
    const x = ctx(), s = S();
    const user = x.name1 || 'User';
    const group = t.kind === 'group';
    const personaLen = group ? 700 : 1800;

    const personas = t.members.map(m =>
      `[Character: ${m.name}]\n` + cut([m.card.description, m.card.personality].filter(Boolean).join('\n'), personaLen)
    ).join('\n\n');

    const story = (x.chat || [])
      .filter(m => !m.is_system && m.mes)
      .slice(-s.storyDepth)
      .map(m => `${m.name}: ${cut(m.mes, 400)}`)
      .join('\n');

    const msgs = thread(t.key).slice(-s.historyDepth)
      .map(m => `${m.role === 'user' ? user : (m.from || t.name)}: ${m.text}`)
      .join('\n');

    const now = new Date().toLocaleString([], { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });

    let ask;
    if (group) {
      ask = reason
        ? `[Why someone is texting now] ${reason}\nWrite the next messages in the group chat.`
        : `Write the next messages in the group chat, in response to ${user}'s last text.`;
    } else {
      ask = reason
        ? `[Why ${t.name} is texting now] ${reason}\nWrite ${t.name}'s next text.`
        : `Write ${t.name}'s reply to ${user}'s last text.`;
    }

    return [
      personas,
      story ? `[Recent main story]\n${story}` : '',
      `[Current date and time] ${now}`,
      `[Phone conversation so far]\n${msgs || '(no messages yet)'}`,
      ask,
    ].filter(Boolean).join('\n\n');
  }

  async function generate(prompt, systemPrompt, group) {
    const x = ctx(), len = S().maxTokens * (group ? 2 : 1);
    try {
      return await x.generateRaw({ prompt, systemPrompt, responseLength: len });
    } catch (e) {
      console.warn('[PhoneLite] object-style generateRaw failed, trying positional', e);
      return await x.generateRaw(prompt, null, false, false, systemPrompt, len);
    }
  }

  function unquote(s) { return String(s).replace(/^["“]|["”]$/g, '').trim(); }

  function parseReply(raw, t) {
    const text = String(raw || '').trim();
    if (t.kind === 'solo') {
      const body = text.replace(new RegExp('^' + esc(t.name) + '\\s*:\\s*', 'i'), '');
      return unquote(body).split(/\n\s*\n/).map(p => p.trim()).filter(Boolean).slice(0, 3)
        .map(p => ({ from: t.name, text: p }));
    }
    const names = t.members.map(m => m.name);
    const re = new RegExp('^\\s*(?:\\*\\*)?(' + names.map(esc).join('|') + ')(?:\\*\\*)?\\s*:\\s*(.*)$', 'i');
    const out = [];
    for (const line of text.split('\n')) {
      const m = line.match(re);
      if (m) {
        const nm = names.find(n => n.toLowerCase() === m[1].toLowerCase());
        out.push({ from: nm, text: m[2].trim() });
      } else if (line.trim()) {
        if (out.length) out.at(-1).text += '\n' + line.trim();
        else out.push({ from: names[0], text: line.trim() }); // unlabeled fallback
      }
    }
    return out.map(o => ({ from: o.from, text: unquote(o.text) })).filter(o => o.text).slice(0, 5);
  }

  // ---------- core actions ----------
  async function reply(reason) {
    const t = target();
    if (!t || busy) return;
    busy = true; setTyping(true);
    try {
      const sys = fill(t.kind === 'group' ? S().groupPrompt : S().systemPrompt, t);
      const raw = await generate(buildPrompt(t, reason), sys, t.kind === 'group');
      const parts = parseReply(raw, t);
      if (!parts.length) throw new Error('empty reply');
      for (const p of parts) thread(t.key).push({ role: 'char', from: p.from, text: p.text, ts: Date.now() });
      save();
      if (!panel.classList.contains('phl-open')) fab.classList.add('phl-unread');
    } catch (e) {
      console.error('[PhoneLite]', e);
      toastr.error('Phone Lite: reply failed (see console)');
    } finally {
      busy = false; setTyping(false); render();
    }
  }

  async function sendUser() {
    const t = target(), text = inputEl.value.trim();
    if (!t || !text || busy) return;
    thread(t.key).push({ role: 'user', text, ts: Date.now() });
    inputEl.value = '';
    save(); render();
    await reply();
  }

  async function reroll() {
    const t = target();
    if (!t || busy) return;
    const th = thread(t.key);
    while (th.length && th.at(-1).role === 'char') th.pop();
    save(); render();
    await reply(th.length ? undefined : 'They feel like texting.');
  }

  function clearThread() {
    const t = target();
    if (!t || !confirm(`Clear the phone thread with ${t.name}?`)) return;
    S().threads[t.key] = [];
    save(); render();
  }

  // ---------- initiative ----------
  function inQuiet(h) {
    const { quietStart: a, quietEnd: b } = S();
    if (a === b) return false;
    return a > b ? (h >= a || h < b) : (h >= a && h < b);
  }

  function tick() {
    const s = S(), t = target();
    if (!s.enabled || !s.initiative || busy || !t) return;
    const now = new Date();
    if (inQuiet(now.getHours())) return;

    const day = now.toISOString().slice(0, 10);
    const d = (s.daily[t.key] ||= { date: day, count: 0 });
    if (d.date !== day) { d.date = day; d.count = 0; }
    if (d.count >= s.dailyCap) return;

    const th = thread(t.key);
    const last = th.length ? th.at(-1) : null;
    const lastTs = last ? last.ts : loadedAt;
    // back off: if their last text went unanswered, wait 3x as long
    const need = s.silenceMin * 60000 * (last && last.role === 'char' ? 3 : 1);
    if (Date.now() - lastTs < need) return;

    const mins = Math.round((Date.now() - lastTs) / 60000);
    const reason = last && last.role === 'char'
      ? `They wrote last and never got an answer; ${mins} minutes have passed.`
      : `The conversation has been quiet for ${mins} minutes and they want to reach out.`;
    d.count++; save();
    reply(reason);
  }

  // ---------- UI ----------
  const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  function setTyping(on) {
    msgsEl?.querySelector('.phl-typing')?.remove();
    if (on && msgsEl) {
      const el = document.createElement('div');
      el.className = 'phl-typing'; el.textContent = 'typing…';
      msgsEl.appendChild(el); msgsEl.scrollTop = msgsEl.scrollHeight;
    }
    if (sendBtn) sendBtn.disabled = on;
  }

  function render() {
    if (!panel) return;
    const t = target();
    nameEl.textContent = t ? (t.kind === 'group' ? '👥 ' : '') + t.name : 'No chat';
    msgsEl.innerHTML = '';
    if (!t) {
      const empty = document.createElement('div');
      empty.className = 'phl-empty';
      empty.textContent = ctx().groupId
        ? 'Group thread is switched off in Phone Lite settings.'
        : 'Open a chat to use the phone.';
      msgsEl.appendChild(empty);
      return;
    }
    const th = thread(t.key);
    if (!th.length) {
      const empty = document.createElement('div');
      empty.className = 'phl-empty';
      empty.textContent = `No messages yet. Say hi to ${t.name}.`;
      msgsEl.appendChild(empty);
    }
    let prevFrom = null;
    for (const m of th) {
      if (t.kind === 'group' && m.role === 'char' && m.from !== prevFrom) {
        const lab = document.createElement('div');
        lab.className = 'phl-from'; lab.textContent = m.from || t.name;
        msgsEl.appendChild(lab);
      }
      prevFrom = m.role === 'char' ? m.from : null;
      const el = document.createElement('div');
      el.className = 'phl-msg ' + (m.role === 'user' ? 'phl-user' : 'phl-char');
      el.textContent = m.text;
      const tm = document.createElement('span');
      tm.className = 'phl-time'; tm.textContent = fmtTime(m.ts);
      el.appendChild(tm); msgsEl.appendChild(el);
    }
    if (busy) setTyping(true);
    msgsEl.scrollTop = msgsEl.scrollHeight;
  }

  function togglePanel(force) {
    const open = force ?? !panel.classList.contains('phl-open');
    panel.classList.toggle('phl-open', open);
    if (open) { fab.classList.remove('phl-unread'); render(); inputEl.focus(); }
  }

  function buildUI() {
    fab = document.createElement('div');
    fab.id = 'phl-fab'; fab.title = 'Phone';
    fab.innerHTML = '📱<span class="phl-dot"></span>';
    fab.addEventListener('click', () => togglePanel());

    panel = document.createElement('div');
    panel.id = 'phl-panel';
    panel.innerHTML = `
      <div class="phl-head">
        <span class="phl-name"></span>
        <button class="phl-reroll" title="Reroll last reply">🔄</button>
        <button class="phl-clear" title="Clear thread">🗑</button>
        <button class="phl-close" title="Close">✕</button>
      </div>
      <div class="phl-msgs"></div>
      <div class="phl-input">
        <textarea placeholder="Text…"></textarea>
        <button class="phl-send">Send</button>
      </div>`;
    document.body.append(fab, panel);

    nameEl = panel.querySelector('.phl-name');
    msgsEl = panel.querySelector('.phl-msgs');
    inputEl = panel.querySelector('textarea');
    sendBtn = panel.querySelector('.phl-send');
    panel.querySelector('.phl-close').onclick = () => togglePanel(false);
    panel.querySelector('.phl-reroll').onclick = reroll;
    panel.querySelector('.phl-clear').onclick = clearThread;
    sendBtn.onclick = sendUser;
    inputEl.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendUser(); }
    });
    applyEnabled();
  }

  function applyEnabled() {
    const on = S().enabled;
    fab.style.display = on ? '' : 'none';
    if (!on) panel.classList.remove('phl-open');
  }

  function buildSettings() {
    const s = S();
    const html = `
<div class="inline-drawer">
  <div class="inline-drawer-toggle inline-drawer-header">
    <b>Phone Lite</b>
    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
  </div>
  <div class="inline-drawer-content">
    <label class="checkbox_label"><input type="checkbox" id="phl_enabled"><span>Enable phone</span></label>
    <label class="checkbox_label"><input type="checkbox" id="phl_groupEnabled"><span>Group thread (shared conversation when a group chat is open)</span></label>
    <label class="checkbox_label"><input type="checkbox" id="phl_initiative"><span>They can text first</span></label>
    <label>Minutes of silence before they text first <input type="number" id="phl_silenceMin" class="text_pole" min="5"></label>
    <label>Quiet hours start (0-23) <input type="number" id="phl_quietStart" class="text_pole" min="0" max="23"></label>
    <label>Quiet hours end (0-23) <input type="number" id="phl_quietEnd" class="text_pole" min="0" max="23"></label>
    <label>Max self-started texts per day <input type="number" id="phl_dailyCap" class="text_pole" min="0"></label>
    <label>Phone messages sent to the model <input type="number" id="phl_historyDepth" class="text_pole" min="2"></label>
    <label>Main-story messages sent to the model <input type="number" id="phl_storyDepth" class="text_pole" min="0"></label>
    <label>Max reply tokens (doubled for group replies) <input type="number" id="phl_maxTokens" class="text_pole" min="50"></label>
    <label>Solo system prompt ({{char}} / {{user}})
      <textarea id="phl_systemPrompt" class="text_pole" rows="7"></textarea></label>
    <div class="menu_button" id="phl_reset_prompt">Reset solo prompt</div>
    <label>Group system prompt ({{user}} / {{members}})
      <textarea id="phl_groupPrompt" class="text_pole" rows="8"></textarea></label>
    <div class="menu_button" id="phl_reset_group">Reset group prompt</div>
  </div>
</div>`;
    $('#extensions_settings2').append(html);

    const bindCheck = (k, after) => $('#phl_' + k).prop('checked', s[k]).on('change', e => { s[k] = e.target.checked; save(); after?.(); });
    bindCheck('enabled', applyEnabled);
    bindCheck('groupEnabled', render);
    bindCheck('initiative');
    for (const k of ['silenceMin', 'quietStart', 'quietEnd', 'dailyCap', 'historyDepth', 'storyDepth', 'maxTokens']) {
      $('#phl_' + k).val(s[k]).on('change', e => {
        const v = parseInt(e.target.value, 10);
        if (!Number.isNaN(v)) { s[k] = v; save(); }
      });
    }
    $('#phl_systemPrompt').val(s.systemPrompt).on('input', e => { s.systemPrompt = e.target.value; save(); });
    $('#phl_groupPrompt').val(s.groupPrompt).on('input', e => { s.groupPrompt = e.target.value; save(); });
    $('#phl_reset_prompt').on('click', () => { s.systemPrompt = DEFAULT_PROMPT; $('#phl_systemPrompt').val(DEFAULT_PROMPT); save(); });
    $('#phl_reset_group').on('click', () => { s.groupPrompt = DEFAULT_GROUP_PROMPT; $('#phl_groupPrompt').val(DEFAULT_GROUP_PROMPT); save(); });
  }

  // ---------- init ----------
  jQuery(() => {
    const x = ctx();
    buildSettings();
    buildUI();
    x.eventSource.on(x.eventTypes?.CHAT_CHANGED || x.event_types.CHAT_CHANGED, render);
    setInterval(tick, 60000);
    console.log('[PhoneLite] loaded');
  });
})();
