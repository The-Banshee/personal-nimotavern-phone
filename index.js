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
    storyDepth: 20,      // main-chat messages the phone characters can see
    storyChars: 1000,    // max characters kept per main-chat message
    awayOnly: true,      // they only text first when not in the same place as you
    reactInScene: true,  // after you text someone who is in the scene, the main chat reacts
    inject: true,        // feed recent phone texts back into the main chat
    injectCount: 12,     // how many recent phone lines to feed back
    maxTokens: 600,
    ver: 2,
    systemPrompt: DEFAULT_PROMPT,
    groupPrompt: DEFAULT_GROUP_PROMPT,
    groups: {},    // { [cardKey]: [{id, name, members:[contact names]}] } custom group texts
    fabPos: null,  // {x, y} where the 📱 button was dragged to
    casts: {},     // { [cardKey]: [{name, note}] } extra people living in one card
    selected: {},  // { [cardKey]: contact name | '*' } last chosen contact
    threads: {},   // { [key]: [{role:'user'|'char', from, text, ts}] }
    daily: {},
  };

  let busy = false;
  let panel, fab, msgsEl, nameEl, inputEl, sendBtn, contactEl, castBtn, castEl, castText, groupsBtn, groupsEl;

  const ctx = () => SillyTavern.getContext();
  const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  function S() {
    const c = ctx();
    if (!c.extensionSettings[MODULE]) c.extensionSettings[MODULE] = structuredClone(DEFAULTS);
    const s = c.extensionSettings[MODULE];
    const oldVer = s.ver || 0;
    for (const k of Object.keys(DEFAULTS)) if (s[k] === undefined) s[k] = structuredClone(DEFAULTS[k]);
    if (oldVer < 2) {            // earlier defaults were too small: replies got cut, context was thin
      s.maxTokens = Math.max(s.maxTokens, 600);
      s.storyDepth = Math.max(s.storyDepth, 20);
      s.ver = 2;
    }
    return s;
  }
  const save = () => { ctx().saveSettingsDebounced(); updateInjection(); };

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
    const cardKey = ch.avatar || ch.name;
    const cts = contactsFor(ch, cardKey);
    const sel = s.selected[cardKey];
    if (typeof sel === 'string' && sel.startsWith('g:')) {
      const g = (s.groups[cardKey] || []).find(x => 'g:' + x.id === sel);
      const ms = g ? cts.filter(ct => g.members.includes(ct.name)) : [];
      if (g && ms.length >= 2) {
        return {
          key: cardKey + '::' + sel, name: g.name, kind: 'group',
          members: ms.map(ct => ({ name: ct.name, card: pseudoCard(ch, ct) })),
          cardKey, contacts: cts, selected: sel,
        };
      }
    }
    if (sel === '*' && cts.length > 1) {
      return {
        key: cardKey + '::*', name: ch.name + ' & co', kind: 'group',
        members: cts.map(ct => ({ name: ct.name, card: pseudoCard(ch, ct) })),
        cardKey, contacts: cts, selected: '*',
      };
    }
    const ct = cts.find(x => x.name === sel) || cts[0];
    return {
      key: ct.main ? cardKey : cardKey + '::' + ct.name,
      name: ct.name, kind: 'solo',
      members: [{ name: ct.name, card: pseudoCard(ch, ct) }],
      cardKey, contacts: cts, selected: ct.name,
    };
  }

  // People who live in one card: the card's main character plus the cast the user listed.
  function contactsFor(ch, cardKey) {
    const cast = S().casts[cardKey] || [];
    return [{ name: ch.name, main: true, note: '' },
      ...cast.map(n => ({ name: n.name, main: false, note: n.note || '' }))];
  }
  function pseudoCard(ch, ct) {
    if (ct.main) return ch;
    return {
      description: `${ct.name}${ct.note ? ': ' + ct.note : ''}\n(Context from the card "${ch.name}":\n${cut(ch.description, 1200)})`,
      personality: '',
    };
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
      .map(m => `${m.name}: ${cut(m.mes, s.storyChars)}`)
      .join('\n');

    const msgs = thread(t.key).slice(-s.historyDepth)
      .map(m => `${m.role === 'user' ? user : (m.from || t.name)}: ${m.text}`)
      .join('\n');

    const now = new Date().toLocaleString([], { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });

    const up = (x.powerUserSettings && x.powerUserSettings.persona_description) || '';
    const who = group ? 'Everyone texting' : t.name;
    const continuity =
      `[Continuity] This text conversation happens at the same moment as the latest events of the main story above. ` +
      `${who} knows what they have actually witnessed or been told in that story, answers with that knowledge ` +
      `(referring to specific events, people and places from it), and never contradicts it. ` +
      `If they are in the middle of a scene, their texts reflect what they are doing or feeling right now. ` +
      `Do not re-explain things the other side already knows.`;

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
      up ? `[About ${user}]\n${cut(up, 600)}` : '',
      story ? `[Recent main story, oldest first, newest last]\n${story}` : '',
      `[Current date and time] ${now}`,
      `[Phone conversation so far]\n${msgs || '(no messages yet)'}`,
      continuity,
      ask,
    ].filter(Boolean).join('\n\n');
  }

  async function generate(prompt, systemPrompt, group, lenOverride) {
    const x = ctx(), len = lenOverride || S().maxTokens * (group ? 2 : 1);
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

  // If a reply ran into the token limit it ends mid-sentence: drop the unfinished tail.
  function dropCutTail(raw, budget) {
    const text = String(raw || '').trim();
    if (!text || text.length / 3.6 < budget * 0.85) return text;
    if (/[.!?…"”')\]~]\s*$/.test(text) || /\p{Extended_Pictographic}\s*$/u.test(text)) return text;
    let idx = text.lastIndexOf('\n');
    for (const m of text.matchAll(/[.!?…]["”')\]]*(?=\s)/g)) idx = Math.max(idx, m.index + m[0].length);
    return idx > text.length * 0.3 ? text.slice(0, idx).trim() : text;
  }

  // ---------- main chat awareness ----------
  function logSources() {
    const c = ctx(), s = S();
    if (c.groupId) {
      return s.groupEnabled ? [{ key: 'group:' + c.groupId, label: 'the group chat', group: true }] : [];
    }
    if (c.characterId === undefined || c.characterId === null) return [];
    const ch = c.characters[c.characterId];
    if (!ch) return [];
    const cardKey = ch.avatar || ch.name;
    const cts = contactsFor(ch, cardKey);
    const out = cts.map(ct => ({ key: ct.main ? cardKey : cardKey + '::' + ct.name, label: ct.name }));
    if (cts.length > 1) out.push({ key: cardKey + '::*', label: 'the card\'s group text', group: true });
    for (const g of (s.groups[cardKey] || [])) out.push({ key: cardKey + '::g:' + g.id, label: g.name, group: true });
    return out;
  }

  function buildLog() {
    const s = S(), user = ctx().name1 || 'User';
    const entries = [];
    for (const src of logSources()) {
      for (const m of (s.threads[src.key] || []).slice(-s.injectCount)) {
        const line = m.role === 'user'
          ? `${user} → ${src.label}: ${m.text}`
          : src.group ? `${m.from || src.label} (in ${src.label}): ${m.text}` : `${m.from || src.label} → ${user}: ${m.text}`;
        entries.push({ ts: m.ts, line });
      }
    }
    if (!entries.length) return '';
    entries.sort((a, b) => a.ts - b.ts);
    const lines = entries.slice(-s.injectCount).map(e => e.line.replace(/\n+/g, ' / '));
    return `[Phone texts, oldest first. These were sent by phone, outside the scene. The people in them know their own texts; anyone else only knows them if told or if they saw the screen. Treat them as real events and stay consistent with them.]\n` + lines.join('\n');
  }

  function updateInjection() {
    try {
      const c = ctx(), s = S();
      if (typeof c.setExtensionPrompt !== 'function') return;
      const text = s.enabled && s.inject ? buildLog() : '';
      c.setExtensionPrompt('phone_lite_log', text, 1, 1, false, 0);   // IN_CHAT, depth 1, system role
    } catch (e) { console.warn('[PhoneLite] injection failed', e); }
  }

  // ---------- core actions ----------
  async function reply(reason, only, noReact) {
    const t0 = target();
    if (!t0 || busy) return;
    let t = t0;
    if (only && only.length) {
      const ms = t0.members.filter(m => only.includes(m.name));
      if (ms.length) t = { ...t0, members: ms };
    }
    let ok = false;
    busy = true; setTyping(true);
    try {
      const sys = fill(t.kind === 'group' ? S().groupPrompt : S().systemPrompt, t);
      const budget = S().maxTokens * (t.kind === 'group' ? 2 : 1);
      const raw = dropCutTail(await generate(buildPrompt(t, reason), sys, t.kind === 'group'), budget);
      const parts = parseReply(raw, t);
      if (!parts.length) throw new Error('empty reply');
      for (const p of parts) thread(t.key).push({ role: 'char', from: p.from, text: p.text, ts: Date.now() });
      save();
      if (!panel.classList.contains('phl-open')) fab.classList.add('phl-unread');
      ok = true;
    } catch (e) {
      console.error('[PhoneLite]', e);
      toastr.error('Phone Lite: reply failed (see console)');
    } finally {
      busy = false; setTyping(false); render();
    }
    if (ok && !reason && !noReact && S().reactInScene) reactInMain(t0);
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
    await reply(th.length ? undefined : 'They feel like texting.', undefined, true);
  }

  function clearThread() {
    const t = target();
    if (!t || !confirm(`Clear the phone thread with ${t.name}?`)) return;
    S().threads[t.key] = [];
    save(); render();
  }

  // ---------- scene presence & in-scene reactions ----------
  // Asks the model which of the target's people are physically with the user right now.
  // Returns an array of names (possibly empty), or null if it could not tell.
  async function presentMembers(t) {
    const x = ctx(), s = S(), user = x.name1 || 'User';
    const story = (x.chat || [])
      .filter(m => !m.is_system && m.mes)
      .slice(-Math.min(s.storyDepth, 12))
      .map(m => `${m.name}: ${cut(m.mes, s.storyChars)}`)
      .join('\n');
    if (!story) return [];
    const names = t.members.map(m => m.name);
    const prompt =
      `[Recent main story, oldest first]\n${story}\n\n` +
      `Based only on the story above, which of these people are physically in the same place as ${user} right now, ` +
      `close enough to see and talk to them in person? People: ${names.join(', ')}.\n` +
      `Answer with only their names, comma separated, or NONE.`;
    try {
      const raw = String(await generate(prompt, 'You are a strict story-state tracker. Reply with only the requested names or NONE. No explanation.', false, 300) || '');
      const found = names.filter(n => new RegExp('(^|[^\\w])' + esc(n) + '($|[^\\w])', 'i').test(raw));
      if (found.length) return found;
      return /\bnone\b/i.test(raw) ? [] : null;
    } catch (e) {
      console.warn('[PhoneLite] presence check failed', e);
      return null;
    }
  }

  let reactTimer = null;
  function clearReaction() {
    clearTimeout(reactTimer); reactTimer = null;
    try { ctx().setExtensionPrompt('phone_lite_react', '', 1, 0, false, 0); } catch (e) { /* ignore */ }
  }

  function mainIsGenerating() {
    const stop = document.getElementById('mes_stop');
    return !!(stop && getComputedStyle(stop).display !== 'none');
  }

  // After a text exchange: if the people texted are in the scene with the user,
  // make the main chat react to it without the user sending anything there.
  async function reactInMain(t) {
    try {
      const x = ctx(), user = x.name1 || 'User';
      if (mainIsGenerating()) return;
      const present = await presentMembers(t);
      if (!present || !present.length || mainIsGenerating()) return;

      // the latest exchange: the user's last text and whatever came after it
      const th = thread(t.key);
      let i = th.length - 1;
      while (i >= 0 && th[i].role !== 'user') i--;
      const recent = th.slice(Math.max(0, i)).slice(-6)
        .map(m => m.role === 'user' ? `${user} texted: "${m.text}"` : `${m.from || t.name} replied by text: "${m.text}"`)
        .join('\n');

      const list = present.join(' and ');
      const text =
        `[Phone event] Just now, by phone:\n${recent}\n` +
        `${list} ${present.length > 1 ? 'are' : 'is'} in the same place as ${user}. Continue the scene from ${list}'s side: ` +
        `show their immediate physical reaction to this exchange (noticing the phone, reading or typing, a glance at ${user}, ` +
        `an expression, a gesture), consistent with their personality and the setting. ` +
        `Do not write ${user}'s actions, words or thoughts, and do not just repeat the texts word for word.`;

      x.setExtensionPrompt('phone_lite_react', text, 1, 0, false, 0);   // IN_CHAT, depth 0
      clearTimeout(reactTimer);
      reactTimer = setTimeout(clearReaction, 20000);   // safety: cleared when generation starts/ends
      if (typeof x.executeSlashCommandsWithOptions === 'function') await x.executeSlashCommandsWithOptions('/trigger');
      else if (typeof x.executeSlashCommands === 'function') await x.executeSlashCommands('/trigger');
      else if (typeof x.generate === 'function') await x.generate('normal');
      else clearReaction();
    } catch (e) {
      console.warn('[PhoneLite] in-scene reaction failed', e);
      clearReaction();
    }
  }

  // ---------- initiative ----------
  function inQuiet(h) {
    const { quietStart: a, quietEnd: b } = S();
    if (a === b) return false;
    return a > b ? (h >= a || h < b) : (h >= a && h < b);
  }

  let ticking = false;
  const presenceCache = {};   // { [key]: ts } last time everyone was found to be with the user

  async function tick() {
    const s = S(), t = target();
    if (!s.enabled || !s.initiative || busy || ticking || !t) return;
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
    let only;
    if (s.awayOnly) {
      // someone who is in the scene with the user shouldn't text them; re-check at most every 10 minutes
      if (presenceCache[t.key] && Date.now() - presenceCache[t.key] < 600000) return;
      ticking = true;
      try {
        const present = await presentMembers(t);
        if (present === null) return;                       // couldn't tell: don't text
        const absent = t.members.map(m => m.name).filter(n => !present.includes(n));
        if (!absent.length) { presenceCache[t.key] = Date.now(); return; }
        if (t.kind === 'group') only = absent;
      } finally { ticking = false; }
      if (busy) return;
    }
    d.count++; save();
    reply(reason, only);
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

  function renderHeader(t) {
    contactEl.innerHTML = '';
    if (!t || !t.contacts) {
      contactEl.style.display = 'none'; castBtn.style.display = 'none'; groupsBtn.style.display = 'none';
      nameEl.style.display = '';
      nameEl.textContent = t ? '👥 ' + t.name : 'No chat';
      return;
    }
    nameEl.style.display = 'none'; contactEl.style.display = ''; castBtn.style.display = ''; groupsBtn.style.display = '';
    for (const ct of t.contacts) contactEl.add(new Option(ct.name, ct.name));
    for (const g of (S().groups[t.cardKey] || [])) {
      if (g.members.filter(n => t.contacts.some(c => c.name === n)).length >= 2) contactEl.add(new Option('👥 ' + g.name, 'g:' + g.id));
    }
    if (t.contacts.length > 1) contactEl.add(new Option('👥 Everyone', '*'));
    contactEl.value = t.selected;
  }

  function openCast() {
    const t = target();
    if (!t || !t.cardKey) return;
    const cast = S().casts[t.cardKey] || [];
    castText.value = cast.map(n => n.note ? `${n.name}: ${n.note}` : n.name).join('\n');
    castEl.classList.add('phl-open');
    castText.focus();
  }
  function mk(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function openGroups() {
    const t = target();
    if (!t || !t.cardKey) return;
    groupsEl.classList.add('phl-open');
    renderGroups(t);
  }
  function closeGroups() { groupsEl.classList.remove('phl-open'); render(); }

  // list view (editId undefined) or editor (editId '' = new group, otherwise that group's id)
  function renderGroups(t, editId) {
    const s = S();
    const list = (s.groups[t.cardKey] ||= []);
    groupsEl.innerHTML = '';
    groupsEl.appendChild(mk('b', '', 'Group chats'));

    if (t.contacts.length < 2) {
      groupsEl.appendChild(mk('small', '', 'Add people to this card first (the 👥 button), then you can make groups from them.'));
      const close = mk('button', 'phl-btn', 'Close'); close.onclick = closeGroups;
      groupsEl.appendChild(close);
      return;
    }

    if (editId !== undefined) {
      const g = list.find(x => x.id === editId) || { id: '', name: '', members: [] };
      const nameIn = mk('input', 'phl-group-name'); nameIn.placeholder = 'Group name'; nameIn.value = g.name;
      groupsEl.appendChild(nameIn);
      groupsEl.appendChild(mk('small', '', 'Pick at least two people. You are always in the group.'));
      const box = mk('div', 'phl-group-members');
      const checks = [];
      for (const ct of t.contacts) {
        const row = mk('label', 'phl-group-row');
        const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = g.members.includes(ct.name);
        checks.push([ct.name, cb]);
        row.append(cb, mk('span', '', ct.name));
        box.appendChild(row);
      }
      groupsEl.appendChild(box);
      const row = mk('div', 'phl-cast-row');
      const cancel = mk('button', 'phl-btn', 'Cancel'); cancel.onclick = () => renderGroups(t);
      const saveB = mk('button', 'phl-btn phl-primary', 'Save');
      saveB.onclick = () => {
        const members = checks.filter(([, cb]) => cb.checked).map(([n]) => n);
        if (members.length < 2) { toastr.warning('Pick at least two people.'); return; }
        const name = nameIn.value.trim() || 'Group ' + (list.length + (g.id ? 0 : 1));
        if (g.id) { g.name = name; g.members = members; }
        else {
          const ng = { id: Date.now().toString(36), name, members };
          list.push(ng); s.selected[t.cardKey] = 'g:' + ng.id;
        }
        save(); closeGroups();
      };
      row.append(cancel, saveB);
      groupsEl.appendChild(row);
      return;
    }

    if (!list.length) groupsEl.appendChild(mk('small', '', 'No groups yet.'));
    const box = mk('div', 'phl-group-members');
    for (const g of list) {
      const row = mk('div', 'phl-group-row');
      const label = mk('span', 'phl-group-label', `${g.name} (${g.members.join(', ')})`);
      const edit = mk('button', 'phl-icon', '✏️'); edit.title = 'Edit'; edit.onclick = () => renderGroups(t, g.id);
      const del = mk('button', 'phl-icon', '🗑'); del.title = 'Delete';
      del.onclick = () => {
        if (!confirm(`Delete the group "${g.name}" and its messages?`)) return;
        s.groups[t.cardKey] = list.filter(x => x.id !== g.id);
        delete s.threads[t.cardKey + '::g:' + g.id];
        if (s.selected[t.cardKey] === 'g:' + g.id) delete s.selected[t.cardKey];
        save(); renderGroups(target() || t);
      };
      row.append(label, edit, del);
      box.appendChild(row);
    }
    groupsEl.appendChild(box);
    const row = mk('div', 'phl-cast-row');
    const close = mk('button', 'phl-btn', 'Close'); close.onclick = closeGroups;
    const add = mk('button', 'phl-btn phl-primary', '+ New group'); add.onclick = () => renderGroups(t, '');
    row.append(close, add);
    groupsEl.appendChild(row);
  }

  function saveCast() {
    const t = target();
    if (!t || !t.cardKey) return;
    const mainName = t.contacts[0].name.toLowerCase();
    const seen = new Set();
    const cast = [];
    for (const line of castText.value.split('\n')) {
      const i = line.indexOf(':');
      const name = (i < 0 ? line : line.slice(0, i)).trim();
      const note = i < 0 ? '' : line.slice(i + 1).trim();
      const k = name.toLowerCase();
      if (!name || k === mainName || seen.has(k)) continue;
      seen.add(k); cast.push({ name, note });
    }
    const s = S();
    s.casts[t.cardKey] = cast;
    if (s.selected[t.cardKey] && s.selected[t.cardKey] !== '*' && !String(s.selected[t.cardKey]).startsWith('g:') && !seen.has(String(s.selected[t.cardKey]).toLowerCase()) && s.selected[t.cardKey].toLowerCase() !== mainName) {
      delete s.selected[t.cardKey];
    }
    save();
    castEl.classList.remove('phl-open');
    render();
  }

  function render() {
    if (!panel) return;
    const t = target();
    renderHeader(t);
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

  const isTouch = () => window.matchMedia('(pointer: coarse)').matches;
  const isNarrow = () => window.matchMedia('(max-width: 700px)').matches;

  // On phones the panel is a full-screen sheet that must shrink when the keyboard opens.
  function fitPanel() {
    if (!panel) return;
    const vv = window.visualViewport;
    if (isNarrow() && panel.classList.contains('phl-open') && vv) {
      panel.style.height = vv.height + 'px';
      panel.style.top = vv.offsetTop + 'px';
      panel.style.bottom = 'auto';
      msgsEl.scrollTop = msgsEl.scrollHeight;
    } else {
      panel.style.height = ''; panel.style.top = ''; panel.style.bottom = '';
    }
  }

  function togglePanel(force) {
    const open = force ?? !panel.classList.contains('phl-open');
    panel.classList.toggle('phl-open', open);
    if (open) { fab.classList.remove('phl-unread'); render(); if (!isTouch()) inputEl.focus(); }
    fitPanel();
  }

  // Drag the 📱 button anywhere so it never sits on top of the main UI; a tap opens the phone.
  function placeFab(x, y) {
    const w = fab.offsetWidth || 48, h = fab.offsetHeight || 48;
    x = Math.min(Math.max(0, x), Math.max(0, window.innerWidth - w));
    y = Math.min(Math.max(0, y), Math.max(0, window.innerHeight - h));
    fab.style.left = x + 'px'; fab.style.top = y + 'px';
    fab.style.right = 'auto'; fab.style.bottom = 'auto';
    return { x, y };
  }

  function setupFab() {
    let dragging = false, moved = false, pid = null, sx = 0, sy = 0, ox = 0, oy = 0;
    fab.addEventListener('pointerdown', e => {
      dragging = true; moved = false; pid = e.pointerId; sx = e.clientX; sy = e.clientY;
      const r = fab.getBoundingClientRect(); ox = r.left; oy = r.top;
      try { fab.setPointerCapture(pid); } catch (err) { /* ignore */ }
    });
    fab.addEventListener('pointermove', e => {
      if (!dragging) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (!moved && Math.hypot(dx, dy) < 8) return;
      moved = true;
      placeFab(ox + dx, oy + dy);
    });
    fab.addEventListener('pointerup', () => {
      if (!dragging) return;
      dragging = false;
      try { fab.releasePointerCapture(pid); } catch (err) { /* ignore */ }
      if (moved) {
        const r = fab.getBoundingClientRect();
        S().fabPos = { x: r.left, y: r.top }; save();
      } else togglePanel();
    });
    fab.addEventListener('pointercancel', () => { dragging = false; });

    const restore = () => { const pos = S().fabPos; if (pos) placeFab(pos.x, pos.y); };
    restore();
    window.addEventListener('resize', () => { restore(); fitPanel(); });
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', fitPanel);
      window.visualViewport.addEventListener('scroll', fitPanel);
    }
  }

  function buildUI() {
    fab = document.createElement('div');
    fab.id = 'phl-fab'; fab.title = 'Phone';
    fab.innerHTML = '📱<span class="phl-dot"></span>';

    panel = document.createElement('div');
    panel.id = 'phl-panel';
    panel.innerHTML = `
      <div class="phl-head">
        <span class="phl-name"></span>
        <select class="phl-contact" title="Who to text"></select>
        <button class="phl-cast-btn" title="Edit the cast (other people on this card)">👥</button>
        <button class="phl-groups-btn" title="Group chats">💬</button>
        <button class="phl-reroll" title="Reroll last reply">🔄</button>
        <button class="phl-clear" title="Clear thread">🗑</button>
        <button class="phl-close" title="Close">✕</button>
      </div>
      <div class="phl-msgs"></div>
      <div class="phl-input">
        <textarea placeholder="Text…"></textarea>
        <button class="phl-send">Send</button>
      </div>
      <div class="phl-groups"></div>
      <div class="phl-cast">
        <b>People on this card</b>
        <small>One per line. Optionally add a short description after a colon, e.g.<br>Mara: the sharp-tongued innkeeper</small>
        <textarea class="phl-cast-text" placeholder="Name: short description"></textarea>
        <div class="phl-cast-row">
          <button class="phl-cast-save">Save</button>
          <button class="phl-cast-cancel">Cancel</button>
        </div>
      </div>`;
    document.body.append(fab, panel);

    nameEl = panel.querySelector('.phl-name');
    contactEl = panel.querySelector('.phl-contact');
    castBtn = panel.querySelector('.phl-cast-btn');
    castEl = panel.querySelector('.phl-cast');
    castText = panel.querySelector('.phl-cast-text');
    contactEl.onchange = () => {
      const t = target();
      if (!t || !t.cardKey) return;
      S().selected[t.cardKey] = contactEl.value; save(); render();
    };
    groupsBtn = panel.querySelector('.phl-groups-btn');
    groupsEl = panel.querySelector('.phl-groups');
    groupsBtn.onclick = openGroups;
    castBtn.onclick = openCast;
    panel.querySelector('.phl-cast-save').onclick = saveCast;
    panel.querySelector('.phl-cast-cancel').onclick = () => castEl.classList.remove('phl-open');
    msgsEl = panel.querySelector('.phl-msgs');
    inputEl = panel.querySelector('textarea');
    sendBtn = panel.querySelector('.phl-send');
    panel.querySelector('.phl-close').onclick = () => togglePanel(false);
    panel.querySelector('.phl-reroll').onclick = reroll;
    panel.querySelector('.phl-clear').onclick = clearThread;
    sendBtn.onclick = sendUser;
    inputEl.addEventListener('keydown', e => {
      // on phones Enter is a newline; the Send button sends
      if (e.key === 'Enter' && !e.shiftKey && !isTouch()) { e.preventDefault(); sendUser(); }
    });
    setupFab();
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
    <label class="checkbox_label"><input type="checkbox" id="phl_awayOnly"><span>...but only when they are not in the same place as you (extra model call)</span></label>
    <label class="checkbox_label"><input type="checkbox" id="phl_reactInScene"><span>After I text someone who is in the scene with me, the main chat reacts on its own (extra model calls)</span></label>
    <label>Minutes of silence before they text first <input type="number" id="phl_silenceMin" class="text_pole" min="5"></label>
    <label>Quiet hours start (0-23) <input type="number" id="phl_quietStart" class="text_pole" min="0" max="23"></label>
    <label>Quiet hours end (0-23) <input type="number" id="phl_quietEnd" class="text_pole" min="0" max="23"></label>
    <label>Max self-started texts per day <input type="number" id="phl_dailyCap" class="text_pole" min="0"></label>
    <label>Phone messages sent to the model <input type="number" id="phl_historyDepth" class="text_pole" min="2"></label>
    <label>Main-story messages the phone characters can see <input type="number" id="phl_storyDepth" class="text_pole" min="0"></label>
    <label>Max characters kept per main-story message <input type="number" id="phl_storyChars" class="text_pole" min="100"></label>
    <label class="checkbox_label"><input type="checkbox" id="phl_inject"><span>Let the main chat see recent phone texts</span></label>
    <label>Recent phone lines shown to the main chat <input type="number" id="phl_injectCount" class="text_pole" min="1"></label>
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
    bindCheck('inject');
    bindCheck('awayOnly');
    bindCheck('reactInScene');
    for (const k of ['silenceMin', 'quietStart', 'quietEnd', 'dailyCap', 'historyDepth', 'storyDepth', 'storyChars', 'injectCount', 'maxTokens']) {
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
    x.eventSource.on(x.eventTypes?.CHAT_CHANGED || x.event_types.CHAT_CHANGED, () => { render(); updateInjection(); });
    try { x.registerMacro?.('phone_log', () => buildLog()); } catch (e) { /* optional */ }
    updateInjection();
    const evs = x.eventTypes || x.event_types || {};
    for (const n of ['GENERATION_ENDED', 'GENERATION_STOPPED']) if (evs[n]) x.eventSource.on(evs[n], clearReaction);
    if (evs.GENERATION_STARTED) x.eventSource.on(evs.GENERATION_STARTED, () => { clearTimeout(reactTimer); reactTimer = null; });
    setInterval(tick, 60000);
    console.log('[PhoneLite] loaded');
  });
})();
